// 课伴本地数据层（IndexedDB，ADR 0011：当前态 + 纠错账本；ADR 0007：owner_user_id 账号归属）
// 运行于 content script（页面 origin），sidepanel 通过消息访问
(() => {
  const DB_NAME = "keban";
  const DB_VERSION = 8; // v8: sync_state 共同基准版本（ADR 0014）
  const STORES = {
    subtitles: "subtitles",
    video_documents: "video_documents",
    video_analysis: "video_analysis",
  };

  // 存储键：登录账号用 "owner|rawKey"，未登录（匿名）用 rawKey
  function contentKey(rawKey, owner) {
    return owner ? `${owner}|${rawKey}` : rawKey;
  }

  async function currentOwner() {
    try {
      const { keban_token, keban_user } = await chrome.storage.local.get(["keban_token", "keban_user"]);
      if (!keban_token) return null;
      return keban_user?.id || keban_user?.email || null;
    } catch {
      return null;
    }
  }

  let dbPromise = null;
  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = (async () => {
      const migrationOwner = await currentOwner();
      return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = (e) => {
          const db = req.result;
          const tx = req.transaction;
          for (const name of Object.values(STORES)) {
            if (!db.objectStoreNames.contains(name)) {
              const st = db.createObjectStore(name, { keyPath: "id", autoIncrement: true });
              st.createIndex("latest", ["entityKey", "isLatest"]);
              st.createIndex("videoKey", "videoKey");
            }
          }
          if (!db.objectStoreNames.contains("corrections")) {
            const st = db.createObjectStore("corrections", { keyPath: "id", autoIncrement: true });
            st.createIndex("videoKey", "videoKey");
          }
          if (!db.objectStoreNames.contains("glossaries")) {
            db.createObjectStore("glossaries", { keyPath: "courseKey" });
          }
          if (!db.objectStoreNames.contains("progress")) {
            db.createObjectStore("progress", { keyPath: "videoKey" });
          }
          if (!db.objectStoreNames.contains("previous")) {
            db.createObjectStore("previous", { keyPath: "videoKey" });
          }
          if (!db.objectStoreNames.contains("sync_state")) {
            db.createObjectStore("sync_state", { keyPath: "key" });
          }
          if (e.oldVersion < 7) migrateOwnership(tx, migrationOwner);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    })();
    return dbPromise;
  }

  // v6 → v7：存量记录归到当前登录账号（未登录则归匿名），内容 store 改按账号槽位存储
  function migrateOwnership(tx, owner) {
    for (const name of Object.values(STORES)) {
      const st = tx.objectStore(name);
      if (!st.indexNames.contains("videoKey")) st.createIndex("videoKey", "videoKey");
      const req = st.getAll();
      req.onsuccess = () => {
        for (const v of req.result || []) {
          const videoKey = v.videoKey || v.entityKey;
          const rowOwner = v.owner_user_id !== undefined ? v.owner_user_id : owner;
          st.put({ ...v, videoKey, owner_user_id: rowOwner, entityKey: contentKey(videoKey, rowOwner) });
        }
      };
    }
    const migrateKeyed = (name, keyField, rawField) => {
      const st = tx.objectStore(name);
      const req = st.getAll();
      req.onsuccess = () => {
        for (const v of req.result || []) {
          const raw = v[rawField] || v[keyField];
          const rowOwner = v.owner_user_id !== undefined ? v.owner_user_id : owner;
          st.delete(v[keyField]);
          st.put({ ...v, [keyField]: contentKey(raw, rowOwner), [rawField]: raw, owner_user_id: rowOwner });
        }
      };
    };
    migrateKeyed("glossaries", "courseKey", "rawCourseKey");
    migrateKeyed("progress", "videoKey", "rawVideoKey");
    migrateKeyed("previous", "videoKey", "rawVideoKey");
    const corr = tx.objectStore("corrections");
    const creq = corr.getAll();
    creq.onsuccess = () => {
      for (const v of creq.result || []) {
        if (v.owner_user_id === undefined) corr.put({ ...v, owner_user_id: owner });
      }
    };
  }

  function txDone(t) {
    return new Promise((resolve, reject) => {
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error("transaction aborted"));
    });
  }

  function reqResult(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function notify(videoKey) {
    window.dispatchEvent(new CustomEvent("keban:saved", { detail: videoKey }));
  }

  function queueLatestPut(st, entityKey, data, videoKey) {
    const idx = st.index("latest");
    const req = idx.get(IDBKeyRange.only([entityKey, 1]));
    req.onsuccess = () => {
      const cur = req.result;
      const base = cur ? { ...cur } : { createdAt: Date.now() };
      const row = { ...base, ...data, entityKey, isLatest: 1, updatedAt: Date.now() };
      if (videoKey) row.videoKey = videoKey;
      if (row.owner_user_id === undefined) row.owner_user_id = cur ? (cur.owner_user_id ?? null) : null;
      if (data.version === undefined) row.version = Date.now();
      if (cur) row.id = cur.id;
      st.put(row);
    };
  }

  function queueDeleteLatest(st, entityKey) {
    const idx = st.index("latest");
    const req = idx.get(IDBKeyRange.only([entityKey, 1]));
    req.onsuccess = () => {
      const cur = req.result;
      if (cur) st.delete(cur.id);
    };
  }

  function queueMarkStale(st, entityKey) {
    const idx = st.index("latest");
    const req = idx.get(IDBKeyRange.only([entityKey, 1]));
    req.onsuccess = () => {
      const cur = req.result;
      if (cur) st.put({ ...cur, status: "stale", updatedAt: Date.now() });
    };
  }

  // 当前上下文中某视频可见的最新记录：登录只看自己账号槽位；未登录先看匿名槽位，再看最近更新的账号槽位
  async function getLatestRow(store, videoKey) {
    const db = await open();
    const owner = await currentOwner();
    const st = db.transaction(store, "readonly").objectStore(store);
    if (owner) {
      const row = await reqResult(st.index("latest").get(IDBKeyRange.only([contentKey(videoKey, owner), 1])));
      return row && (row.owner_user_id ?? null) === owner ? row : null;
    }
    const rows = await reqResult(st.index("videoKey").getAll(IDBKeyRange.only(videoKey)));
    const latest = rows.filter((r) => r.isLatest === 1);
    if (!latest.length) return null;
    const anon = latest.find((r) => (r.owner_user_id ?? null) === null);
    if (anon) return anon;
    return latest.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
  }

  async function getSubtitle(videoKey) {
    return getLatestRow(STORES.subtitles, videoKey);
  }

  async function getDocument(videoKey) {
    return getLatestRow(STORES.video_documents, videoKey);
  }

  async function getAnalysis(videoKey) {
    return getLatestRow(STORES.video_analysis, videoKey);
  }

  async function saveSubtitle(
    videoKey,
    source,
    items,
    fromPublic = false,
    title = null,
    fromCloud = false,
    extra = {},
  ) {
    const owner = await currentOwner();
    const entityKey = contentKey(videoKey, owner);
    const db = await open();
    const t = db.transaction(STORES.subtitles, "readwrite");
    queueLatestPut(
      t.objectStore(STORES.subtitles),
      entityKey,
      {
        version: extra.version || Date.now(),
        source,
        items,
        fromPublic,
        title,
        fromCloud,
        owner_user_id: owner,
        ...extra,
      },
      videoKey,
    );
    await txDone(t);
    if (!fromCloud) notify(videoKey);
  }

  async function saveDocument(videoKey, segments, meta, fromPublic = false, title = null, fromCloud = false, extra = {}) {
    const owner = await currentOwner();
    const entityKey = contentKey(videoKey, owner);
    const db = await open();
    const t = db.transaction(STORES.video_documents, "readwrite");
    queueLatestPut(
      t.objectStore(STORES.video_documents),
      entityKey,
      {
        version: extra.version || Date.now(),
        segments,
        meta: meta || {},
        fromPublic,
        title,
        fromCloud,
        status: "ready",
        locallyEdited: false,
        owner_user_id: owner,
      },
      videoKey,
    );
    await txDone(t);
    if (!fromCloud) notify(videoKey);
  }

  async function saveAnalysis(videoKey, structure, fromPublic = false, title = null, fromCloud = false, meta = null, version = null) {
    const owner = await currentOwner();
    const entityKey = contentKey(videoKey, owner);
    const db = await open();
    const t = db.transaction(STORES.video_analysis, "readwrite");
    queueLatestPut(
      t.objectStore(STORES.video_analysis),
      entityKey,
      {
        version: version || Date.now(),
        nodes: structure,
        meta: meta || {},
        fromPublic,
        title,
        fromCloud,
        status: "ready",
        owner_user_id: owner,
      },
      videoKey,
    );
    await txDone(t);
    if (!fromCloud) notify(videoKey);
  }

  async function updateDocumentMeta(videoKey, meta) {
    const cur = await getLatestRow(STORES.video_documents, videoKey);
    if (!cur) return;
    const db = await open();
    const t = db.transaction(STORES.video_documents, "readwrite");
    queueLatestPut(t.objectStore(STORES.video_documents), cur.entityKey, { meta: meta || {} }, videoKey);
    await txDone(t);
    notify(videoKey);
  }

  // 用户忽略「字幕已改」提示：记下当前字幕 version，仅本地、不上云
  async function ignoreDocumentStale(videoKey, subtitleVersion) {
    const cur = await getLatestRow(STORES.video_documents, videoKey);
    if (!cur) return;
    const db = await open();
    const t = db.transaction(STORES.video_documents, "readwrite");
    t.objectStore(STORES.video_documents).put({ ...cur, staleIgnoredVersion: subtitleVersion });
    await txDone(t);
  }

  async function updateDocument(videoKey, patch) {
    const cur = await getLatestRow(STORES.video_documents, videoKey);
    if (!cur) return;
    const db = await open();
    const t = db.transaction(STORES.video_documents, "readwrite");
    queueLatestPut(t.objectStore(STORES.video_documents), cur.entityKey, patch, videoKey);
    await txDone(t);
    notify(videoKey);
  }

  async function updateSubtitleMeta(videoKey, patch) {
    const cur = await getLatestRow(STORES.subtitles, videoKey);
    if (!cur) return;
    const db = await open();
    const t = db.transaction(STORES.subtitles, "readwrite");
    queueLatestPut(t.objectStore(STORES.subtitles), cur.entityKey, patch, videoKey);
    await txDone(t);
  }

  async function updateOutline(videoKey, patch) {
    const cur = await getLatestRow(STORES.video_analysis, videoKey);
    if (!cur) return;
    const db = await open();
    const t = db.transaction(STORES.video_analysis, "readwrite");
    queueLatestPut(t.objectStore(STORES.video_analysis), cur.entityKey, patch, videoKey);
    await txDone(t);
    notify(videoKey);
  }

  async function saveUserEdit(videoKey, correction, superseded = [], subtitle) {
    const curSub = await getLatestRow(STORES.subtitles, videoKey);
    const curDoc = await getLatestRow(STORES.video_documents, videoKey);
    const owner = curSub ? (curSub.owner_user_id ?? null) : await currentOwner();
    const entityKey = curSub ? curSub.entityKey : contentKey(videoKey, owner);
    const db = await open();
    const names = ["corrections", STORES.subtitles, STORES.video_documents];
    const t = db.transaction(names, "readwrite");
    const corrStore = t.objectStore("corrections");
    for (const r of superseded) corrStore.put(r);
    corrStore.add({ ...correction, videoKey, owner_user_id: owner });
    queueLatestPut(
      t.objectStore(STORES.subtitles),
      entityKey,
      {
        version: Date.now(),
        source: subtitle.source,
        items: subtitle.items,
        fromPublic: !!subtitle.fromPublic,
        title: subtitle.title || null,
        fromCloud: false,
        owner_user_id: owner,
      },
      videoKey,
    );
    if (curDoc && (curDoc.owner_user_id ?? null) === owner) queueMarkStale(t.objectStore(STORES.video_documents), curDoc.entityKey);
    await txDone(t);
    notify(videoKey);
  }

  async function getGlossary(courseKey) {
    const db = await open();
    const owner = await currentOwner();
    const st = db.transaction("glossaries", "readonly").objectStore("glossaries");
    if (owner) {
      const rec = await reqResult(st.get(contentKey(courseKey, owner)));
      return rec && (rec.owner_user_id ?? null) === owner ? rec : null;
    }
    const rows = await reqResult(st.getAll());
    const hits = rows.filter((r) => (r.rawCourseKey || r.courseKey) === courseKey);
    if (!hits.length) return null;
    return (
      hits.find((r) => (r.owner_user_id ?? null) === null) ||
      hits.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0]
    );
  }

  async function saveGlossary(courseKey, entries) {
    const owner = await currentOwner();
    const db = await open();
    const t = db.transaction("glossaries", "readwrite");
    t.objectStore("glossaries").put({
      courseKey: contentKey(courseKey, owner),
      rawCourseKey: courseKey,
      entries,
      updatedAt: Date.now(),
      owner_user_id: owner,
    });
    await txDone(t);
  }

  // D8：文稿先落库，纲要另走 saveOutlineGeneration（两步各自落库）
  async function saveDocumentGeneration(videoKey, { subtitle, document, corrections = [] }) {
    const owner = await currentOwner();
    const entityKey = contentKey(videoKey, owner);
    const outlineRow = await getLatestRow(STORES.video_analysis, videoKey);
    const db = await open();
    const names = [STORES.subtitles, STORES.video_documents, STORES.video_analysis, "corrections"];
    const t = db.transaction(names, "readwrite");
    const now = Date.now();
    queueLatestPut(
      t.objectStore(STORES.subtitles),
      entityKey,
      {
        version: subtitle.version || now,
        source: subtitle.source,
        items: subtitle.items,
        fromPublic: !!subtitle.fromPublic,
        title: subtitle.title || null,
        fromCloud: false,
        owner_user_id: owner,
      },
      videoKey,
    );
    queueLatestPut(
      t.objectStore(STORES.video_documents),
      entityKey,
      {
        version: now,
        segments: document.segments,
        meta: document.meta || {},
        fromPublic: false,
        title: document.title || subtitle.title || null,
        fromCloud: false,
        status: "ready",
        staleIgnoredVersion: null,
        locallyEdited: false,
        owner_user_id: owner,
      },
      videoKey,
    );
    if (outlineRow && (outlineRow.owner_user_id ?? null) === owner) queueMarkStale(t.objectStore(STORES.video_analysis), outlineRow.entityKey);
    const corrStore = t.objectStore("corrections");
    for (const c of corrections) corrStore.add({ ...c, videoKey, owner_user_id: owner, createdAt: c.createdAt || now });
    await txDone(t);
    notify(videoKey);
  }

  async function saveOutlineGeneration(videoKey, { outline }) {
    const owner = await currentOwner();
    const entityKey = contentKey(videoKey, owner);
    const db = await open();
    const t = db.transaction(STORES.video_analysis, "readwrite");
    queueLatestPut(
      t.objectStore(STORES.video_analysis),
      entityKey,
      {
        version: Date.now(),
        nodes: outline.nodes,
        meta: outline.meta || {},
        fromPublic: false,
        title: outline.title || null,
        fromCloud: false,
        status: "ready",
        owner_user_id: owner,
      },
      videoKey,
    );
    await txDone(t);
    notify(videoKey);
  }

  // D9：上一版整组快照（只留一份，新的覆盖旧的）
  async function savePrevious(videoKey) {
    const doc = await getDocument(videoKey);
    const outline = await getAnalysis(videoKey);
    const hasDoc = !!(doc && Array.isArray(doc.segments) && doc.segments.length);
    const hasOutline = !!(outline && outline.nodes && !Array.isArray(outline.nodes));
    if (!hasDoc && !hasOutline) return false;
    const owner = doc?.owner_user_id ?? outline?.owner_user_id ?? (await currentOwner()) ?? null;
    const snap = {
      videoKey: contentKey(videoKey, owner),
      rawVideoKey: videoKey,
      owner_user_id: owner,
      saved_at: Date.now(),
    };
    if (hasDoc) {
      snap.document = { segments: doc.segments, meta: doc.meta || {}, title: doc.title || null, fromPublic: !!doc.fromPublic };
    }
    if (hasOutline) {
      snap.outline = { nodes: outline.nodes, meta: outline.meta || {}, title: outline.title || null, fromPublic: !!outline.fromPublic };
    }
    const db = await open();
    const t = db.transaction("previous", "readwrite");
    t.objectStore("previous").put(snap);
    await txDone(t);
    return true;
  }

  async function getPrevious(videoKey) {
    const db = await open();
    const owner = await currentOwner();
    const st = db.transaction("previous", "readonly").objectStore("previous");
    if (owner) {
      const snap = await reqResult(st.get(contentKey(videoKey, owner)));
      return snap && (snap.owner_user_id ?? null) === owner ? snap : null;
    }
    const rows = await reqResult(st.getAll());
    const hits = rows.filter((r) => (r.rawVideoKey || r.videoKey) === videoKey);
    if (!hits.length) return null;
    return (
      hits.find((r) => (r.owner_user_id ?? null) === null) ||
      hits.sort((a, b) => (b.saved_at || 0) - (a.saved_at || 0))[0]
    );
  }

  async function restorePrevious(videoKey) {
    const snap = await getPrevious(videoKey);
    if (!snap) return null;
    const owner = (await currentOwner()) ?? snap.owner_user_id ?? null;
    const entityKey = contentKey(videoKey, owner);
    const db = await open();
    const names = [STORES.video_documents, STORES.video_analysis, "previous"];
    const t = db.transaction(names, "readwrite");
    const now = Date.now();
    if (snap.document) {
      queueLatestPut(
        t.objectStore(STORES.video_documents),
        entityKey,
        {
          version: now,
          segments: snap.document.segments,
          meta: snap.document.meta || {},
          title: snap.document.title || null,
          fromPublic: !!snap.document.fromPublic,
          fromCloud: false,
          status: "ready",
          locallyEdited: false,
          owner_user_id: owner,
        },
        videoKey,
      );
    } else {
      queueDeleteLatest(t.objectStore(STORES.video_documents), entityKey);
    }
    if (snap.outline) {
      queueLatestPut(
        t.objectStore(STORES.video_analysis),
        entityKey,
        {
          version: now,
          nodes: snap.outline.nodes,
          meta: snap.outline.meta || {},
          title: snap.outline.title || null,
          fromPublic: !!snap.outline.fromPublic,
          fromCloud: false,
          status: "ready",
          owner_user_id: owner,
        },
        videoKey,
      );
    } else {
      queueDeleteLatest(t.objectStore(STORES.video_analysis), entityKey);
    }
    t.objectStore("previous").delete(snap.videoKey);
    await txDone(t);
    notify(videoKey);
    return { document: snap.document || null, outline: snap.outline || null };
  }

  async function listCorrections(videoKey) {
    const db = await open();
    const owner = await currentOwner();
    const t = db.transaction("corrections", "readonly");
    const rows = await reqResult(t.objectStore("corrections").index("videoKey").getAll(IDBKeyRange.only(videoKey)));
    return rows
      .filter((r) => owner == null || (r.owner_user_id ?? null) === owner)
      .sort((a, b) => a.id - b.id);
  }

  async function getCorrection(id) {
    const db = await open();
    const owner = await currentOwner();
    const t = db.transaction("corrections", "readonly");
    const row = (await reqResult(t.objectStore("corrections").get(Number(id)))) || null;
    if (!row) return null;
    if (owner != null && (row.owner_user_id ?? null) !== owner) return null;
    return row;
  }

  async function updateCorrection(id, patch) {
    const db = await open();
    const t = db.transaction("corrections", "readwrite");
    const st = t.objectStore("corrections");
    const req = st.get(Number(id));
    let next = null;
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur) return;
      next = { ...cur, ...patch, updatedAt: Date.now() };
      st.put(next);
    };
    await txDone(t);
    return next;
  }

  async function rejectCorrection(videoKey, correctionId, subtitle) {
    const curSub = await getLatestRow(STORES.subtitles, videoKey);
    const curDoc = await getLatestRow(STORES.video_documents, videoKey);
    const owner = curSub ? (curSub.owner_user_id ?? null) : await currentOwner();
    const entityKey = curSub ? curSub.entityKey : contentKey(videoKey, owner);
    const db = await open();
    const names = ["corrections", STORES.subtitles, STORES.video_documents];
    const t = db.transaction(names, "readwrite");
    const corrStore = t.objectStore("corrections");
    const req = corrStore.get(Number(correctionId));
    let result = null;
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur) return;
      result = { ...cur, status: "rejected", updatedAt: Date.now() };
      corrStore.put(result);
      queueLatestPut(
        t.objectStore(STORES.subtitles),
        entityKey,
        {
          version: Date.now(),
          source: subtitle.source,
          items: subtitle.items,
          fromPublic: !!subtitle.fromPublic,
          title: subtitle.title || null,
          fromCloud: false,
          owner_user_id: owner,
        },
        videoKey,
      );
      if (curDoc && (curDoc.owner_user_id ?? null) === owner) queueMarkStale(t.objectStore(STORES.video_documents), curDoc.entityKey);
    };
    await txDone(t);
    if (result) notify(videoKey);
    return result;
  }

  async function clearCorrections(videoKey) {
    const db = await open();
    const owner = await currentOwner();
    const t = db.transaction("corrections", "readwrite");
    const idx = t.objectStore("corrections").index("videoKey");
    const req = idx.openCursor(IDBKeyRange.only(videoKey));
    req.onsuccess = () => {
      const cur = req.result;
      if (cur) {
        if (owner == null || (cur.value.owner_user_id ?? null) === owner) cur.delete();
        cur.continue();
      }
    };
    await txDone(t);
  }

  async function markStaleStores(videoKey, storeNames) {
    for (const name of storeNames) {
      const cur = await getLatestRow(name, videoKey);
      if (!cur) continue;
      const db = await open();
      const t = db.transaction(name, "readwrite");
      queueMarkStale(t.objectStore(name), cur.entityKey);
      await txDone(t);
    }
  }

  async function getProgress(videoKey) {
    const db = await open();
    const owner = await currentOwner();
    const st = db.transaction("progress", "readonly").objectStore("progress");
    if (owner) {
      const row = await reqResult(st.get(contentKey(videoKey, owner)));
      return row && (row.owner_user_id ?? null) === owner ? row : null;
    }
    const rows = await reqResult(st.getAll());
    const hits = rows.filter((r) => (r.rawVideoKey || r.videoKey) === videoKey);
    if (!hits.length) return null;
    return (
      hits.find((r) => (r.owner_user_id ?? null) === null) || hits.sort((a, b) => (b.at || 0) - (a.at || 0))[0]
    );
  }

  async function saveProgress(videoKey, { paragraph_id, offset_ratio = 0, at = Date.now() }) {
    const owner = await currentOwner();
    const db = await open();
    const t = db.transaction("progress", "readwrite");
    t.objectStore("progress").put({
      videoKey: contentKey(videoKey, owner),
      rawVideoKey: videoKey,
      owner_user_id: owner,
      paragraph_id,
      offset_ratio,
      at,
    });
    await txDone(t);
  }

  // ---------- 同步状态（按资料：videoKey:type） ----------
  async function listSyncStates() {
    const db = await open();
    const owner = await currentOwner();
    const rows = await reqResult(db.transaction("sync_state", "readonly").objectStore("sync_state").getAll());
    const out = {};
    for (const r of rows) {
      if ((r.owner_user_id ?? null) !== owner) continue;
      out[r.rawKey] = r;
    }
    return out;
  }

  async function getVideoSyncStates(videoKey) {
    const prefix = videoKey + ":";
    const all = await listSyncStates();
    const out = {};
    for (const [rawKey, rec] of Object.entries(all)) {
      if (rawKey.startsWith(prefix)) out[rawKey.slice(prefix.length)] = rec;
    }
    return out;
  }

  async function setSyncState(rawKey, patch) {
    const owner = await currentOwner();
    const key = contentKey(rawKey, owner);
    const db = await open();
    const t = db.transaction("sync_state", "readwrite");
    const st = t.objectStore("sync_state");
    const req = st.get(key);
    req.onsuccess = () => {
      const cur = req.result;
      const videoKey = rawKey.slice(0, rawKey.lastIndexOf(":"));
      st.put({ ...(cur || {}), ...patch, key, rawKey, videoKey, owner_user_id: owner, updated_at: Date.now() });
    };
    await txDone(t);
  }

  async function listProgress() {
    const db = await open();
    const owner = await currentOwner();
    const rows = await reqResult(db.transaction("progress", "readonly").objectStore("progress").getAll());
    const out = {};
    for (const r of rows) {
      const rowOwner = r.owner_user_id ?? null;
      if (owner != null && rowOwner !== owner) continue;
      const raw = r.rawVideoKey || r.videoKey;
      if (owner == null && out[raw] && (out[raw]._owner === null || rowOwner !== null)) continue;
      out[raw] = {
        paragraph_id: r.paragraph_id,
        offset_ratio: r.offset_ratio,
        at: r.at,
        _owner: rowOwner,
      };
    }
    for (const k of Object.keys(out)) delete out[k]._owner;
    return out;
  }

  function isValidVideoKey(key) {
    const [bvid, cid] = String(key || "").split(":");
    return !!(bvid && cid && bvid !== "undefined" && cid !== "undefined" && bvid !== "null" && cid !== "null");
  }

  // 列出当前上下文可见的全部视频最新内容，按 videoKey 聚合（全量同步用）
  async function listLatest() {
    const db = await open();
    const owner = await currentOwner();
    const out = {};
    for (const [store, field] of [
      [STORES.subtitles, "subtitle"],
      [STORES.video_documents, "document"],
      [STORES.video_analysis, "outline"],
    ]) {
      const t = db.transaction(store, "readonly");
      const rows = await reqResult(t.objectStore(store).getAll());
      for (const r of rows) {
        if (r.isLatest !== 1) continue;
        if (owner != null && (r.owner_user_id ?? null) !== owner) continue;
        const key = r.videoKey || r.entityKey;
        if (!isValidVideoKey(key)) continue;
        if (!out[key]) out[key] = {};
        if (owner == null && out[key][field] && (out[key][field].updatedAt || 0) >= (r.updatedAt || 0)) continue;
        out[key][field] = r;
      }
    }
    return out;
  }

  // 当前上下文可见的内容集数与标题（同步状态用，不带正文）
  async function listContentTitles() {
    const db = await open();
    const owner = await currentOwner();
    const out = {};
    for (const store of Object.values(STORES)) {
      const rows = await reqResult(db.transaction(store, "readonly").objectStore(store).getAll());
      for (const r of rows) {
        if (r.isLatest !== 1) continue;
        if (owner != null && (r.owner_user_id ?? null) !== owner) continue;
        const key = r.videoKey || r.entityKey;
        if (!isValidVideoKey(key)) continue;
        if (!(key in out)) out[key] = r.title || null;
        else if (!out[key] && r.title) out[key] = r.title;
      }
    }
    return out;
  }

  // 本机匿名（未登录时生成）内容，按 videoKey 聚合
  async function listAnonymous() {
    const db = await open();
    const out = {};
    for (const store of Object.values(STORES)) {
      const rows = await reqResult(db.transaction(store, "readonly").objectStore(store).getAll());
      for (const r of rows) {
        if (r.isLatest !== 1) continue;
        if ((r.owner_user_id ?? null) !== null) continue;
        const key = r.videoKey || r.entityKey;
        if (!isValidVideoKey(key)) continue;
        if (!out[key]) out[key] = { videoKey: key, title: null };
        if (!out[key].title && r.title) out[key].title = r.title;
      }
    }
    return Object.values(out);
  }

  // 把本机匿名内容并入指定账号（打上账号标记，之后登录态可见并上传）
  async function mergeAnonymous(owner) {
    if (!owner) return { keys: [], glossaries: [] };
    const db = await open();
    const keys = new Set();
    for (const store of Object.values(STORES)) {
      const rows = await reqResult(db.transaction(store, "readonly").objectStore(store).getAll());
      const anonRows = rows.filter((r) => (r.owner_user_id ?? null) === null);
      if (!anonRows.length) continue;
      const latestByKey = new Map();
      for (const r of rows) if (r.isLatest === 1) latestByKey.set(r.entityKey, r);
      const writes = [];
      for (const r of anonRows) {
        const videoKey = r.videoKey || r.entityKey;
        if (!isValidVideoKey(videoKey)) continue;
        const targetKey = contentKey(videoKey, owner);
        if (r.isLatest === 1) {
          const existing = latestByKey.get(targetKey);
          if (existing) {
            if ((r.updatedAt || 0) > (existing.updatedAt || 0)) {
              keys.add(videoKey);
              writes.push({ ...existing, isLatest: 0 });
              writes.push({ ...r, entityKey: targetKey, owner_user_id: owner, videoKey });
            } else {
              writes.push({ ...r, isLatest: 0 });
            }
          } else {
            keys.add(videoKey);
            writes.push({ ...r, entityKey: targetKey, owner_user_id: owner, videoKey });
          }
        } else {
          writes.push({ ...r, entityKey: targetKey, owner_user_id: owner, videoKey });
        }
      }
      if (writes.length) {
        const t = db.transaction(store, "readwrite");
        const st = t.objectStore(store);
        for (const w of writes) st.put(w);
        await txDone(t);
      }
    }
    const mergeKeyed = async (name, keyField, rawField, extra = () => ({})) => {
      const rows = await reqResult(db.transaction(name, "readonly").objectStore(name).getAll());
      const anonRows = rows.filter((r) => (r.owner_user_id ?? null) === null);
      if (!anonRows.length) return [];
      const existingKeys = new Set(
        rows.filter((r) => (r.owner_user_id ?? null) === owner).map((r) => contentKey(r[rawField] || r[keyField], owner)),
      );
      const t = db.transaction(name, "readwrite");
      const st = t.objectStore(name);
      const moved = [];
      for (const r of anonRows) {
        const raw = r[rawField] || r[keyField];
        const targetKey = contentKey(raw, owner);
        st.delete(r[keyField]);
        if (!existingKeys.has(targetKey)) {
          st.put({ ...r, [keyField]: targetKey, [rawField]: raw, owner_user_id: owner });
          moved.push({ raw, row: r, ...extra(r) });
        }
      }
      await txDone(t);
      return moved;
    };
    await mergeKeyed("progress", "videoKey", "rawVideoKey");
    const glossaries = (await mergeKeyed("glossaries", "courseKey", "rawCourseKey")).map(({ raw, row }) => ({
      courseKey: raw,
      entries: row.entries || [],
    }));
    await mergeKeyed("previous", "videoKey", "rawVideoKey");
    {
      const rows = await reqResult(db.transaction("sync_state", "readonly").objectStore("sync_state").getAll());
      const anonRows = rows.filter((r) => (r.owner_user_id ?? null) === null);
      if (anonRows.length) {
        const existing = new Set(rows.filter((r) => (r.owner_user_id ?? null) === owner).map((r) => r.rawKey));
        const t = db.transaction("sync_state", "readwrite");
        const st = t.objectStore("sync_state");
        for (const r of anonRows) {
          st.delete(r.key);
          if (!existing.has(r.rawKey)) {
            st.put({ ...r, key: contentKey(r.rawKey, owner), owner_user_id: owner });
          }
        }
        await txDone(t);
      }
    }
    const corrRows = await reqResult(db.transaction("corrections", "readonly").objectStore("corrections").getAll());
    const anonCorr = corrRows.filter((r) => (r.owner_user_id ?? null) === null);
    if (anonCorr.length) {
      const t = db.transaction("corrections", "readwrite");
      const st = t.objectStore("corrections");
      for (const r of anonCorr) st.put({ ...r, owner_user_id: owner });
      await txDone(t);
    }
    return { keys: [...keys], glossaries };
  }

  async function clearAll() {
    const db = await open();
    const names = [...Object.values(STORES), "corrections", "glossaries", "progress", "previous", "sync_state"];
    const t = db.transaction(names, "readwrite");
    for (const name of names) t.objectStore(name).clear();
    await txDone(t);
  }

  // 历史记录补标题：当前上下文可见记录缺 title 时回填
  async function backfillTitle(videoKey, title) {
    if (!title) return;
    for (const store of Object.values(STORES)) {
      const rec = await getLatestRow(store, videoKey);
      if (!rec || rec.title) continue;
      const db = await open();
      const t = db.transaction(store, "readwrite");
      t.objectStore(store).put({ ...rec, title, updatedAt: Date.now() });
      await txDone(t);
    }
  }

  const api = {
    currentOwner,
    saveSubtitle,
    getSubtitle,
    saveDocument,
    getDocument,
    updateDocumentMeta,
    ignoreDocumentStale,
    updateDocument,
    updateSubtitleMeta,
    updateOutline,
    saveUserEdit,
    getGlossary,
    saveGlossary,
    saveAnalysis,
    getAnalysis,
    saveDocumentGeneration,
    saveOutlineGeneration,
    savePrevious,
    getPrevious,
    restorePrevious,
    listCorrections,
    getCorrection,
    updateCorrection,
    rejectCorrection,
    clearCorrections,
    listLatest,
    listContentTitles,
    listAnonymous,
    mergeAnonymous,
    clearAll,
    backfillTitle,
    getProgress,
    saveProgress,
    listProgress,
    listSyncStates,
    getVideoSyncStates,
    setSyncState,
    markDocumentStale: (videoKey) => markStaleStores(videoKey, [STORES.video_documents]),
  };

  window.kebanDB = api;
})();
