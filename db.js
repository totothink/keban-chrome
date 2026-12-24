// 课伴本地数据层（IndexedDB，ADR 0011：当前态 + 纠错账本）
// 运行于 content script（页面 origin），sidepanel 通过消息访问
(() => {
  const DB_NAME = "keban";
  const DB_VERSION = 6; // v6: previous 上一版 store
  const STORES = {
    subtitles: "subtitles",
    video_documents: "video_documents",
    video_analysis: "video_analysis",
  };

  let dbPromise = null;
  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const name of Object.values(STORES)) {
          if (!db.objectStoreNames.contains(name)) {
            const st = db.createObjectStore(name, { keyPath: "id", autoIncrement: true });
            st.createIndex("latest", ["entityKey", "isLatest"]);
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
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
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

  function queueLatestPut(st, entityKey, data) {
    const idx = st.index("latest");
    const req = idx.get(IDBKeyRange.only([entityKey, 1]));
    req.onsuccess = () => {
      const cur = req.result;
      const base = cur ? { ...cur } : { createdAt: Date.now() };
      const row = { ...base, ...data, entityKey, isLatest: 1, updatedAt: Date.now() };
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

  async function getSubtitle(videoKey) {
    const db = await open();
    const t = db.transaction(STORES.subtitles, "readonly");
    return (
      (await reqResult(
        t
          .objectStore(STORES.subtitles)
          .index("latest")
          .get(IDBKeyRange.only([videoKey, 1])),
      )) || null
    );
  }

  async function getDocument(videoKey) {
    const db = await open();
    const t = db.transaction(STORES.video_documents, "readonly");
    return (
      (await reqResult(
        t
          .objectStore(STORES.video_documents)
          .index("latest")
          .get(IDBKeyRange.only([videoKey, 1])),
      )) || null
    );
  }

  async function getAnalysis(videoKey) {
    const db = await open();
    const t = db.transaction(STORES.video_analysis, "readonly");
    return (
      (await reqResult(
        t
          .objectStore(STORES.video_analysis)
          .index("latest")
          .get(IDBKeyRange.only([videoKey, 1])),
      )) || null
    );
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
    const db = await open();
    const t = db.transaction(STORES.subtitles, "readwrite");
    queueLatestPut(t.objectStore(STORES.subtitles), videoKey, {
      version: extra.version || Date.now(),
      source,
      items,
      fromPublic,
      title,
      fromCloud,
      ...extra,
    });
    await txDone(t);
    if (!fromCloud) notify(videoKey);
  }

  async function saveDocument(videoKey, segments, meta, fromPublic = false, title = null, fromCloud = false, extra = {}) {
    const db = await open();
    const t = db.transaction(STORES.video_documents, "readwrite");
    queueLatestPut(t.objectStore(STORES.video_documents), videoKey, {
      version: extra.version || Date.now(),
      segments,
      meta: meta || {},
      fromPublic,
      title,
      fromCloud,
      status: "ready",
    });
    await txDone(t);
    if (!fromCloud) notify(videoKey);
  }

  async function saveAnalysis(videoKey, structure, fromPublic = false, title = null, fromCloud = false, meta = null, version = null) {
    const db = await open();
    const t = db.transaction(STORES.video_analysis, "readwrite");
    queueLatestPut(t.objectStore(STORES.video_analysis), videoKey, {
      version: version || Date.now(),
      nodes: structure,
      meta: meta || {},
      fromPublic,
      title,
      fromCloud,
      status: "ready",
    });
    await txDone(t);
    if (!fromCloud) notify(videoKey);
  }

  async function updateDocumentMeta(videoKey, meta) {
    const db = await open();
    const t = db.transaction(STORES.video_documents, "readwrite");
    queueLatestPut(t.objectStore(STORES.video_documents), videoKey, { meta: meta || {} });
    await txDone(t);
    notify(videoKey);
  }

  // 用户忽略「字幕已改」提示：记下当前字幕 version，仅本地、不上云
  async function ignoreDocumentStale(videoKey, subtitleVersion) {
    const db = await open();
    const t = db.transaction(STORES.video_documents, "readwrite");
    const st = t.objectStore(STORES.video_documents);
    const req = st.index("latest").get(IDBKeyRange.only([videoKey, 1]));
    req.onsuccess = () => {
      const cur = req.result;
      if (cur) st.put({ ...cur, staleIgnoredVersion: subtitleVersion });
    };
    await txDone(t);
  }

  async function updateDocument(videoKey, patch) {
    const db = await open();
    const t = db.transaction(STORES.video_documents, "readwrite");
    queueLatestPut(t.objectStore(STORES.video_documents), videoKey, patch);
    await txDone(t);
    notify(videoKey);
  }

  async function updateSubtitleMeta(videoKey, patch) {
    const db = await open();
    const t = db.transaction(STORES.subtitles, "readwrite");
    queueLatestPut(t.objectStore(STORES.subtitles), videoKey, patch);
    await txDone(t);
  }

  async function updateOutline(videoKey, patch) {
    const db = await open();
    const t = db.transaction(STORES.video_analysis, "readwrite");
    queueLatestPut(t.objectStore(STORES.video_analysis), videoKey, patch);
    await txDone(t);
    notify(videoKey);
  }

  async function saveUserEdit(videoKey, correction, superseded = [], subtitle) {
    const db = await open();
    const names = ["corrections", STORES.subtitles, STORES.video_documents];
    const t = db.transaction(names, "readwrite");
    const corrStore = t.objectStore("corrections");
    for (const r of superseded) corrStore.put(r);
    corrStore.add({ ...correction, videoKey });
    queueLatestPut(t.objectStore(STORES.subtitles), videoKey, {
      version: Date.now(),
      source: subtitle.source,
      items: subtitle.items,
      fromPublic: !!subtitle.fromPublic,
      title: subtitle.title || null,
      fromCloud: false,
    });
    queueMarkStale(t.objectStore(STORES.video_documents), videoKey);
    await txDone(t);
    notify(videoKey);
  }

  async function getGlossary(courseKey) {
    const db = await open();
    const t = db.transaction("glossaries", "readonly");
    return (await reqResult(t.objectStore("glossaries").get(courseKey))) || null;
  }

  async function saveGlossary(courseKey, entries) {
    const db = await open();
    const t = db.transaction("glossaries", "readwrite");
    t.objectStore("glossaries").put({ courseKey, entries, updatedAt: Date.now() });
    await txDone(t);
  }

  // D8：文稿先落库，纲要另走 saveOutlineGeneration（两步各自落库）
  async function saveDocumentGeneration(videoKey, { subtitle, document, corrections = [] }) {
    const db = await open();
    const names = [STORES.subtitles, STORES.video_documents, STORES.video_analysis, "corrections"];
    const t = db.transaction(names, "readwrite");
    const now = Date.now();
    queueLatestPut(t.objectStore(STORES.subtitles), videoKey, {
      version: subtitle.version || now,
      source: subtitle.source,
      items: subtitle.items,
      fromPublic: !!subtitle.fromPublic,
      title: subtitle.title || null,
      fromCloud: false,
    });
    queueLatestPut(t.objectStore(STORES.video_documents), videoKey, {
      version: now,
      segments: document.segments,
      meta: document.meta || {},
      fromPublic: false,
      title: document.title || subtitle.title || null,
      fromCloud: false,
      status: "ready",
      staleIgnoredVersion: null,
    });
    queueMarkStale(t.objectStore(STORES.video_analysis), videoKey);
    const corrStore = t.objectStore("corrections");
    for (const c of corrections) corrStore.add({ ...c, videoKey, createdAt: c.createdAt || now });
    await txDone(t);
    notify(videoKey);
  }

  async function saveOutlineGeneration(videoKey, { outline }) {
    const db = await open();
    const t = db.transaction(STORES.video_analysis, "readwrite");
    queueLatestPut(t.objectStore(STORES.video_analysis), videoKey, {
      version: Date.now(),
      nodes: outline.nodes,
      meta: outline.meta || {},
      fromPublic: false,
      title: outline.title || null,
      fromCloud: false,
      status: "ready",
    });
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
    const snap = { videoKey, saved_at: Date.now() };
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
    const t = db.transaction("previous", "readonly");
    return (await reqResult(t.objectStore("previous").get(videoKey))) || null;
  }

  async function restorePrevious(videoKey) {
    const snap = await getPrevious(videoKey);
    if (!snap) return null;
    const db = await open();
    const names = [STORES.video_documents, STORES.video_analysis, "previous"];
    const t = db.transaction(names, "readwrite");
    const now = Date.now();
    if (snap.document) {
      queueLatestPut(t.objectStore(STORES.video_documents), videoKey, {
        version: now,
        segments: snap.document.segments,
        meta: snap.document.meta || {},
        title: snap.document.title || null,
        fromPublic: !!snap.document.fromPublic,
        fromCloud: false,
        status: "ready",
      });
    } else {
      queueDeleteLatest(t.objectStore(STORES.video_documents), videoKey);
    }
    if (snap.outline) {
      queueLatestPut(t.objectStore(STORES.video_analysis), videoKey, {
        version: now,
        nodes: snap.outline.nodes,
        meta: snap.outline.meta || {},
        title: snap.outline.title || null,
        fromPublic: !!snap.outline.fromPublic,
        fromCloud: false,
        status: "ready",
      });
    } else {
      queueDeleteLatest(t.objectStore(STORES.video_analysis), videoKey);
    }
    t.objectStore("previous").delete(videoKey);
    await txDone(t);
    notify(videoKey);
    return { document: snap.document || null, outline: snap.outline || null };
  }

  async function listCorrections(videoKey) {
    const db = await open();
    const t = db.transaction("corrections", "readonly");
    const rows = await reqResult(t.objectStore("corrections").index("videoKey").getAll(IDBKeyRange.only(videoKey)));
    return rows.sort((a, b) => a.id - b.id);
  }

  async function getCorrection(id) {
    const db = await open();
    const t = db.transaction("corrections", "readonly");
    return (await reqResult(t.objectStore("corrections").get(Number(id)))) || null;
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
      queueLatestPut(t.objectStore(STORES.subtitles), videoKey, {
        version: Date.now(),
        source: subtitle.source,
        items: subtitle.items,
        fromPublic: !!subtitle.fromPublic,
        title: subtitle.title || null,
        fromCloud: false,
      });
      queueMarkStale(t.objectStore(STORES.video_documents), videoKey);
    };
    await txDone(t);
    if (result) notify(videoKey);
    return result;
  }

  async function clearCorrections(videoKey) {
    const db = await open();
    const t = db.transaction("corrections", "readwrite");
    const idx = t.objectStore("corrections").index("videoKey");
    const req = idx.openCursor(IDBKeyRange.only(videoKey));
    req.onsuccess = () => {
      const cur = req.result;
      if (cur) {
        cur.delete();
        cur.continue();
      }
    };
    await txDone(t);
  }

  async function markStaleStores(videoKey, storeNames) {
    const db = await open();
    const t = db.transaction(storeNames, "readwrite");
    for (const name of storeNames) queueMarkStale(t.objectStore(name), videoKey);
    await txDone(t);
  }

  async function getProgress(videoKey) {
    const db = await open();
    const t = db.transaction("progress", "readonly");
    return (await reqResult(t.objectStore("progress").get(videoKey))) || null;
  }

  async function saveProgress(videoKey, { paragraph_id, offset_ratio = 0, at = Date.now() }) {
    const db = await open();
    const t = db.transaction("progress", "readwrite");
    t.objectStore("progress").put({ videoKey, paragraph_id, offset_ratio, at });
    await txDone(t);
  }

  async function listProgress() {
    const db = await open();
    const t = db.transaction("progress", "readonly");
    const rows = await reqResult(t.objectStore("progress").getAll());
    const out = {};
    for (const r of rows) out[r.videoKey] = { paragraph_id: r.paragraph_id, offset_ratio: r.offset_ratio, at: r.at };
    return out;
  }

  function isValidVideoKey(key) {
    const [bvid, cid] = String(key || "").split(":");
    return !!(bvid && cid && bvid !== "undefined" && cid !== "undefined" && bvid !== "null" && cid !== "null");
  }

  // 列出全部视频的最新内容，按 videoKey 聚合（全量同步用）
  async function listLatest() {
    const db = await open();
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
        if (!isValidVideoKey(r.videoKey)) continue;
        if (!out[r.videoKey]) out[r.videoKey] = {};
        out[r.videoKey][field] = r;
      }
    }
    return out;
  }

  // 历史记录补标题：三个 store 里当前记录缺 title 时回填
  async function backfillTitle(videoKey, title) {
    if (!title) return;
    const db = await open();
    for (const store of Object.values(STORES)) {
      const r = db.transaction(store, "readonly");
      const rec = await reqResult(
        r
          .objectStore(store)
          .index("latest")
          .get(IDBKeyRange.only([videoKey, 1])),
      );
      if (!rec || rec.title) continue;
      const t = db.transaction(store, "readwrite");
      t.objectStore(store).put({ ...rec, title, updatedAt: Date.now() });
      await txDone(t);
    }
  }

  const api = {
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
    backfillTitle,
    getProgress,
    saveProgress,
    listProgress,
    markDocumentStale: (videoKey) => markStaleStores(videoKey, [STORES.video_documents]),
  };

  window.kebanDB = api;
})();
