// 课伴本地数据核心（ADR 0015：扩展 origin，运行于 background service worker）
// ADR 0016：单库（无 owner 槽位）+ courses / episodes 课程归属 + 备份导入；content script 经 db.js 代理访问
(() => {
  const DB_NAME = "keban";
  const DB_VERSION = 6; // v6: 字幕 item 持久 id（ADR 0021），无需新建 store
  const SCHEMA_VERSION = 4; // v4: 字幕 item 持久 id；v3: 听课 studiedAt 提升到课程级
  const FILLER_RE = /^(?:那么|当然|就是说|嗯|啊|呃|对吧|所以说|然后)+/;
  const STORES = {
    subtitles: "subtitles",
    video_documents: "video_documents",
    video_analysis: "video_analysis",
  };
  const CONTENT_ENTRIES = [
    [STORES.subtitles, "subtitle"],
    [STORES.video_documents, "document"],
    [STORES.video_analysis, "outline"],
  ];
  const SYNC_TYPES = ["subtitle", "document", "outline"];
  const DATA_STORES = [
    ...Object.values(STORES),
    "corrections",
    "glossaries",
    "progress",
    "previous",
    "sync_state",
    "courses",
    "episodes",
    "notes",
    "shots",
  ];

  async function currentOwner() {
    try {
      const { keban_token, keban_user } = await chrome.storage.local.get(["keban_token", "keban_user"]);
      if (!keban_token) return null;
      return keban_user?.id || keban_user?.email || null;
    } catch {
      return null;
    }
  }

  let initPromise = null;
  function open() {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const d = req.result;
          for (const name of Object.values(STORES)) {
            if (!d.objectStoreNames.contains(name)) {
              const st = d.createObjectStore(name, { keyPath: "id", autoIncrement: true });
              st.createIndex("latest", ["entityKey", "isLatest"]);
              st.createIndex("videoKey", "videoKey");
            }
          }
          if (!d.objectStoreNames.contains("corrections")) {
            const st = d.createObjectStore("corrections", { keyPath: "id", autoIncrement: true });
            st.createIndex("videoKey", "videoKey");
          }
          if (!d.objectStoreNames.contains("glossaries")) {
            d.createObjectStore("glossaries", { keyPath: "courseKey" });
          }
          if (!d.objectStoreNames.contains("progress")) {
            d.createObjectStore("progress", { keyPath: "videoKey" });
          }
          if (!d.objectStoreNames.contains("previous")) {
            d.createObjectStore("previous", { keyPath: "videoKey" });
          }
          if (!d.objectStoreNames.contains("sync_state")) {
            d.createObjectStore("sync_state", { keyPath: "key" });
          }
          if (!d.objectStoreNames.contains("courses")) {
            d.createObjectStore("courses", { keyPath: "courseKey" });
          }
          if (!d.objectStoreNames.contains("episodes")) {
            const st = d.createObjectStore("episodes", { keyPath: "videoKey" });
            st.createIndex("courseKey", "courseKey");
          }
          if (!d.objectStoreNames.contains("notes")) {
            const st = d.createObjectStore("notes", { keyPath: "id", autoIncrement: true });
            st.createIndex("videoKey", "videoKey");
          }
          if (!d.objectStoreNames.contains("shots")) {
            const st = d.createObjectStore("shots", { keyPath: "id", autoIncrement: true });
            st.createIndex("videoKey", "videoKey");
          }
          if (!d.objectStoreNames.contains("jobs")) {
            d.createObjectStore("jobs", { keyPath: "videoKey" });
          }
          if (!d.objectStoreNames.contains("meta")) {
            d.createObjectStore("meta", { keyPath: "key" });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await ensureSchema(db);
      return db;
    })();
    return initPromise;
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

  function omit(row, keys) {
    const out = { ...row };
    for (const k of keys) delete out[k];
    return out;
  }

  async function readMeta(db) {
    const rows = await reqResult(db.transaction("meta", "readonly").objectStore("meta").getAll());
    const out = {};
    for (const r of rows) out[r.key] = r.value !== undefined ? r.value : r;
    return out;
  }

  // ---------- v1（带 owner 槽位）→ v2 单库：多槽位合并折叠 ----------
  function ownerRank(owner, current) {
    if (current != null && owner === current) return 3;
    if (owner == null) return 2;
    return 1;
  }

  function isValidVideoKey(key) {
    const [bvid, cid] = String(key || "").split(":");
    return !!(bvid && cid && bvid !== "undefined" && cid !== "undefined" && bvid !== "null" && cid !== "null");
  }

  function collapseLegacy(dump, current) {
    const out = {};
    for (const name of DATA_STORES) out[name] = [];

    for (const [store] of CONTENT_ENTRIES) {
      const best = new Map();
      for (const r of dump[store] || []) {
        if (!r || r.isLatest !== 1) continue;
        const videoKey = r.videoKey || r.entityKey;
        if (!isValidVideoKey(videoKey)) continue;
        const score = ownerRank(r.owner_user_id ?? null, current);
        const cur = best.get(videoKey);
        if (!cur || score > cur.score || (score === cur.score && (r.updatedAt || 0) > (cur.row.updatedAt || 0))) {
          best.set(videoKey, { score, row: r });
        }
      }
      for (const [videoKey, { row }] of best) {
        out[store].push({
          ...omit(row, ["id", "owner_user_id", "entityKey"]),
          videoKey,
          entityKey: videoKey,
          isLatest: 1,
        });
      }
    }

    {
      const groups = new Map();
      for (const r of dump.corrections || []) {
        if (!r?.videoKey) continue;
        const score = ownerRank(r.owner_user_id ?? null, current);
        const g = groups.get(r.videoKey);
        if (!g || score > g.score) groups.set(r.videoKey, { score, rows: [r] });
        else if (score === g.score) g.rows.push(r);
      }
      for (const { rows } of groups.values()) {
        for (const r of rows) out.corrections.push(omit(r, ["id", "owner_user_id"]));
      }
    }

    {
      const best = new Map();
      for (const r of dump.glossaries || []) {
        const raw = r.rawCourseKey || r.courseKey;
        if (!raw) continue;
        const score = ownerRank(r.owner_user_id ?? null, current);
        const cur = best.get(raw);
        if (
          !cur ||
          score > cur.score ||
          (score === cur.score && (r.updatedAt || 0) > ((cur.row && cur.row.updatedAt) || 0))
        ) {
          best.set(raw, { score, row: { courseKey: raw, entries: r.entries || [], updatedAt: r.updatedAt || 0 } });
        }
      }
      for (const { row } of best.values()) out.glossaries.push(row);
    }

    {
      const best = new Map();
      for (const r of dump.progress || []) {
        const raw = r.rawVideoKey || r.videoKey;
        if (!raw) continue;
        const score = ownerRank(r.owner_user_id ?? null, current);
        const cur = best.get(raw);
        if (!cur || score > cur.score || (score === cur.score && (r.at || 0) > ((cur.row && cur.row.at) || 0))) {
          best.set(raw, {
            score,
            row: { videoKey: raw, paragraph_id: r.paragraph_id, offset_ratio: r.offset_ratio, at: r.at },
          });
        }
      }
      for (const { row } of best.values()) out.progress.push(row);
    }

    {
      const best = new Map();
      for (const r of dump.previous || []) {
        const raw = r.rawVideoKey || r.videoKey;
        if (!raw) continue;
        const score = ownerRank(r.owner_user_id ?? null, current);
        const cur = best.get(raw);
        if (
          !cur ||
          score > cur.score ||
          (score === cur.score && (r.saved_at || 0) > ((cur.row && cur.row.saved_at) || 0))
        ) {
          best.set(raw, { score, row: { ...omit(r, ["rawVideoKey", "owner_user_id"]), videoKey: raw } });
        }
      }
      for (const { row } of best.values()) out.previous.push(row);
    }

    {
      const best = new Map();
      for (const r of dump.sync_state || []) {
        const raw = r.rawKey || r.key;
        if (!raw) continue;
        const score = ownerRank(r.owner_user_id ?? null, current);
        const cur = best.get(raw);
        if (
          !cur ||
          score > cur.score ||
          (score === cur.score && (r.updated_at || 0) > ((cur.row && cur.row.updated_at) || 0))
        ) {
          best.set(raw, {
            score,
            row: {
              ...omit(r, ["owner_user_id"]),
              key: raw,
              rawKey: raw,
              videoKey: r.videoKey || raw.slice(0, raw.lastIndexOf(":")),
            },
          });
        }
      }
      for (const { row } of best.values()) out.sync_state.push(row);
    }

    for (const r of dump.courses || []) {
      if (r?.courseKey) out.courses.push(r);
    }
    for (const r of dump.episodes || []) {
      if (r?.videoKey) out.episodes.push(r);
    }
    for (const r of dump.notes || []) {
      if (r?.videoKey) out.notes.push(omit(r, ["id"]));
    }
    for (const r of dump.shots || []) {
      if (r?.videoKey) out.shots.push(omit(r, ["id"]));
    }
    return out;
  }

  async function ensureSchema(db) {
    const meta = await readMeta(db);
    if (meta.schemaVersion === SCHEMA_VERSION) return;
    if (meta.schemaVersion == null) {
      // 首次创建（空库）或从 v1（带槽位）升级
      const owner = await currentOwner();
      const dump = {};
      for (const name of DATA_STORES) {
        dump[name] = await reqResult(db.transaction(name, "readonly").objectStore(name).getAll());
      }
      const anyRows = Object.values(dump).some((rows) => rows.length > 0);
      if (anyRows) {
        const collapsed = collapseLegacy(dump, owner);
        const t = db.transaction(DATA_STORES, "readwrite");
        for (const name of DATA_STORES) {
          const st = t.objectStore(name);
          st.clear();
          for (const row of collapsed[name]) st.put(row);
        }
        await txDone(t);
      }
      const t2 = db.transaction("meta", "readwrite");
      const ms = t2.objectStore("meta");
      ms.put({ key: "schemaVersion", value: SCHEMA_VERSION });
      if (!("synced_owner" in meta)) ms.put({ key: "synced_owner", value: owner });
      await txDone(t2);
      return;
    }
    if (meta.schemaVersion === 2) await migrateStudyToCourse(db);
    if (meta.schemaVersion < 4) await migrateSubtitleIds(db);
    const t = db.transaction("meta", "readwrite");
    t.objectStore("meta").put({ key: "schemaVersion", value: SCHEMA_VERSION });
    await txDone(t);
  }

  // v2→v3：听课从分集级（episodes.studiedAt）升到课程级（courses.studiedAt）
  async function migrateStudyToCourse(db) {
    const eps = await reqResult(db.transaction("episodes", "readonly").objectStore("episodes").getAll());
    const withStudy = eps.filter((e) => e.studiedAt);
    const t = db.transaction(["courses", "episodes"], "readwrite");
    const es = t.objectStore("episodes");
    for (const e of eps) {
      if ("studiedAt" in e) {
        const next = { ...e };
        delete next.studiedAt;
        es.put(next);
      }
    }
    const byCourse = new Map();
    for (const e of withStudy) {
      if (!e.courseKey) continue;
      byCourse.set(e.courseKey, Math.max(byCourse.get(e.courseKey) || 0, e.studiedAt));
    }
    const cs = t.objectStore("courses");
    for (const [courseKey, at] of byCourse) {
      const req = cs.get(courseKey);
      req.onsuccess = () => {
        const cur = req.result || { courseKey };
        cs.put({ ...cur, studiedAt: Math.max(cur.studiedAt || 0, at) });
      };
    }
    await txDone(t);
  }

  function queueLatestPut(st, entityKey, data, videoKey) {
    const idx = st.index("latest");
    const req = idx.get(IDBKeyRange.only([entityKey, 1]));
    req.onsuccess = () => {
      const cur = req.result;
      const base = cur ? { ...cur } : { createdAt: Date.now() };
      const row = { ...base, ...data, entityKey, isLatest: 1, updatedAt: Date.now() };
      if (videoKey) row.videoKey = videoKey;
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

  async function getLatestRow(store, videoKey) {
    const db = await open();
    const st = db.transaction(store, "readonly").objectStore(store);
    return (await reqResult(st.index("latest").get(IDBKeyRange.only([videoKey, 1])))) || null;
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

  function cleanSubtitleText(text) {
    return String(text || "").replace(FILLER_RE, "");
  }

  function maxSubtitleId(items) {
    let max = 0;
    for (const x of items || []) {
      const m = /^s(\d+)$/.exec((x && x.id) || "");
      if (m) max = Math.max(max, Number(m[1]));
    }
    return max;
  }

  // 缺 id 的条目按 max+1 补齐；已有 id 保留（删行留下缺口也不复用）
  function normalizeSubtitleItems(items) {
    if (!Array.isArray(items)) return items;
    let max = maxSubtitleId(items);
    return items.map((x) => {
      if (!x || x.id) return x;
      max += 1;
      return { ...x, id: "s" + String(max).padStart(4, "0") };
    });
  }

  // 旧数据补 id：非空行按原顺序 s0001…，与旧文稿/纠错引用保持一致
  function assignLegacySubtitleIds(items) {
    if (!Array.isArray(items)) return items;
    let n = maxSubtitleId(items);
    const next = items.map((x) => (x ? { ...x } : x));
    for (const x of next) {
      if (x && !x.id && cleanSubtitleText(x.text)) {
        n += 1;
        x.id = "s" + String(n).padStart(4, "0");
      }
    }
    for (const x of next) {
      if (x && !x.id) {
        n += 1;
        x.id = "s" + String(n).padStart(4, "0");
      }
    }
    return next;
  }

  async function migrateSubtitleIds(db) {
    const t = db.transaction(STORES.subtitles, "readwrite");
    const st = t.objectStore(STORES.subtitles);
    const req = st.getAll();
    req.onsuccess = () => {
      for (const row of req.result || []) {
        if (!Array.isArray(row.items) || row.items.every((x) => x && x.id)) continue;
        st.put({ ...row, items: assignLegacySubtitleIds(row.items) });
      }
    };
    await txDone(t);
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
    const nextItems = normalizeSubtitleItems(items);
    const db = await open();
    const t = db.transaction(STORES.subtitles, "readwrite");
    queueLatestPut(
      t.objectStore(STORES.subtitles),
      videoKey,
      {
        version: extra.version || Date.now(),
        source,
        items: nextItems,
        fromPublic,
        title,
        fromCloud,
        ...extra,
      },
      videoKey,
    );
    await txDone(t);
    return nextItems;
  }

  async function saveDocument(
    videoKey,
    segments,
    meta,
    fromPublic = false,
    title = null,
    fromCloud = false,
    extra = {},
  ) {
    const db = await open();
    const t = db.transaction(STORES.video_documents, "readwrite");
    queueLatestPut(
      t.objectStore(STORES.video_documents),
      videoKey,
      {
        version: extra.version || Date.now(),
        segments,
        meta: meta || {},
        fromPublic,
        title,
        fromCloud,
        status: "ready",
        locallyEdited: false,
      },
      videoKey,
    );
    await txDone(t);
  }

  async function saveAnalysis(
    videoKey,
    structure,
    fromPublic = false,
    title = null,
    fromCloud = false,
    meta = null,
    version = null,
  ) {
    const db = await open();
    const t = db.transaction(STORES.video_analysis, "readwrite");
    queueLatestPut(
      t.objectStore(STORES.video_analysis),
      videoKey,
      {
        version: version || Date.now(),
        nodes: structure,
        meta: meta || {},
        fromPublic,
        title,
        fromCloud,
        status: "ready",
      },
      videoKey,
    );
    await txDone(t);
  }

  async function updateDocumentMeta(videoKey, meta) {
    const cur = await getLatestRow(STORES.video_documents, videoKey);
    if (!cur) return;
    const db = await open();
    const t = db.transaction(STORES.video_documents, "readwrite");
    queueLatestPut(t.objectStore(STORES.video_documents), cur.entityKey, { meta: meta || {} }, videoKey);
    await txDone(t);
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
  }

  async function saveUserEdit(videoKey, correction, superseded = [], subtitle) {
    const items = normalizeSubtitleItems(subtitle.items);
    const curDoc = await getLatestRow(STORES.video_documents, videoKey);
    const db = await open();
    const names = ["corrections", STORES.subtitles, STORES.video_documents];
    const t = db.transaction(names, "readwrite");
    const corrStore = t.objectStore("corrections");
    for (const r of superseded) corrStore.put(r);
    corrStore.add({ ...correction, videoKey });
    queueLatestPut(
      t.objectStore(STORES.subtitles),
      videoKey,
      {
        version: Date.now(),
        source: subtitle.source,
        items,
        fromPublic: !!subtitle.fromPublic,
        title: subtitle.title || null,
        fromCloud: false,
      },
      videoKey,
    );
    if (curDoc) queueMarkStale(t.objectStore(STORES.video_documents), videoKey);
    await txDone(t);
    return items;
  }

  async function getGlossary(courseKey) {
    const db = await open();
    const rec = await reqResult(db.transaction("glossaries", "readonly").objectStore("glossaries").get(courseKey));
    return rec || null;
  }

  async function saveGlossary(courseKey, entries) {
    const db = await open();
    const t = db.transaction("glossaries", "readwrite");
    t.objectStore("glossaries").put({ courseKey, entries, updatedAt: Date.now() });
    await txDone(t);
  }

  // D8：文稿先落库，纲要另走 saveOutlineGeneration（两步各自落库）
  async function saveDocumentGeneration(videoKey, { subtitle, document, corrections = [] }) {
    const items = normalizeSubtitleItems(subtitle.items);
    const outlineRow = await getLatestRow(STORES.video_analysis, videoKey);
    const db = await open();
    const names = [STORES.subtitles, STORES.video_documents, STORES.video_analysis, "corrections"];
    const t = db.transaction(names, "readwrite");
    const now = Date.now();
    queueLatestPut(
      t.objectStore(STORES.subtitles),
      videoKey,
      {
        version: subtitle.version || now,
        source: subtitle.source,
        items,
        fromPublic: !!subtitle.fromPublic,
        title: subtitle.title || null,
        fromCloud: false,
      },
      videoKey,
    );
    queueLatestPut(
      t.objectStore(STORES.video_documents),
      videoKey,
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
      },
      videoKey,
    );
    if (outlineRow) queueMarkStale(t.objectStore(STORES.video_analysis), videoKey);
    const corrStore = t.objectStore("corrections");
    for (const c of corrections) corrStore.add({ ...c, videoKey, createdAt: c.createdAt || now });
    await txDone(t);
  }

  async function saveOutlineGeneration(videoKey, { outline }) {
    const db = await open();
    const t = db.transaction(STORES.video_analysis, "readwrite");
    queueLatestPut(
      t.objectStore(STORES.video_analysis),
      videoKey,
      {
        version: Date.now(),
        nodes: outline.nodes,
        meta: outline.meta || {},
        fromPublic: false,
        title: outline.title || null,
        fromCloud: false,
        status: "ready",
      },
      videoKey,
    );
    await txDone(t);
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
      snap.document = {
        segments: doc.segments,
        meta: doc.meta || {},
        title: doc.title || null,
        fromPublic: !!doc.fromPublic,
      };
    }
    if (hasOutline) {
      snap.outline = {
        nodes: outline.nodes,
        meta: outline.meta || {},
        title: outline.title || null,
        fromPublic: !!outline.fromPublic,
      };
    }
    const db = await open();
    const t = db.transaction("previous", "readwrite");
    t.objectStore("previous").put(snap);
    await txDone(t);
    return true;
  }

  async function getPrevious(videoKey) {
    const db = await open();
    const snap = await reqResult(db.transaction("previous", "readonly").objectStore("previous").get(videoKey));
    return snap || null;
  }

  async function restorePrevious(videoKey) {
    const snap = await getPrevious(videoKey);
    if (!snap) return null;
    const db = await open();
    const names = [STORES.video_documents, STORES.video_analysis, "previous"];
    const t = db.transaction(names, "readwrite");
    const now = Date.now();
    if (snap.document) {
      queueLatestPut(
        t.objectStore(STORES.video_documents),
        videoKey,
        {
          version: now,
          segments: snap.document.segments,
          meta: snap.document.meta || {},
          title: snap.document.title || null,
          fromPublic: !!snap.document.fromPublic,
          fromCloud: false,
          status: "ready",
          locallyEdited: false,
        },
        videoKey,
      );
    } else {
      queueDeleteLatest(t.objectStore(STORES.video_documents), videoKey);
    }
    if (snap.outline) {
      queueLatestPut(
        t.objectStore(STORES.video_analysis),
        videoKey,
        {
          version: now,
          nodes: snap.outline.nodes,
          meta: snap.outline.meta || {},
          title: snap.outline.title || null,
          fromPublic: !!snap.outline.fromPublic,
          fromCloud: false,
          status: "ready",
        },
        videoKey,
      );
    } else {
      queueDeleteLatest(t.objectStore(STORES.video_analysis), videoKey);
    }
    t.objectStore("previous").delete(videoKey);
    await txDone(t);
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
    return (
      (await reqResult(db.transaction("corrections", "readonly").objectStore("corrections").get(Number(id)))) || null
    );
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
    const curDoc = await getLatestRow(STORES.video_documents, videoKey);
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
        videoKey,
        {
          version: Date.now(),
          source: subtitle.source,
          items: normalizeSubtitleItems(subtitle.items),
          fromPublic: !!subtitle.fromPublic,
          title: subtitle.title || null,
          fromCloud: false,
        },
        videoKey,
      );
      if (curDoc) queueMarkStale(t.objectStore(STORES.video_documents), videoKey);
    };
    await txDone(t);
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

  async function removeCorrectionsBySegment(videoKey, segmentId) {
    if (!segmentId) return 0;
    const db = await open();
    const t = db.transaction("corrections", "readwrite");
    const idx = t.objectStore("corrections").index("videoKey");
    let removed = 0;
    const req = idx.openCursor(IDBKeyRange.only(videoKey));
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur) return;
      if (cur.value && cur.value.segmentId === segmentId) {
        cur.delete();
        removed += 1;
      }
      cur.continue();
    };
    await txDone(t);
    return removed;
  }

  async function markStaleStores(videoKey, storeNames) {
    for (const name of storeNames) {
      const cur = await getLatestRow(name, videoKey);
      if (!cur) continue;
      const db = await open();
      const t = db.transaction(name, "readwrite");
      queueMarkStale(t.objectStore(name), videoKey);
      await txDone(t);
    }
  }

  async function getProgress(videoKey) {
    const db = await open();
    const row = await reqResult(db.transaction("progress", "readonly").objectStore("progress").get(videoKey));
    return row || null;
  }

  async function saveProgress(videoKey, { paragraph_id, offset_ratio = 0, at = Date.now() }) {
    const db = await open();
    const t = db.transaction("progress", "readwrite");
    t.objectStore("progress").put({ videoKey, paragraph_id, offset_ratio, at });
    await txDone(t);
  }

  // ---------- 同步状态（按资料：videoKey:type） ----------
  async function listSyncStates() {
    const db = await open();
    const rows = await reqResult(db.transaction("sync_state", "readonly").objectStore("sync_state").getAll());
    const out = {};
    for (const r of rows) out[r.rawKey] = r;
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
    const db = await open();
    const t = db.transaction("sync_state", "readwrite");
    const st = t.objectStore("sync_state");
    const req = st.get(rawKey);
    req.onsuccess = () => {
      const cur = req.result;
      const videoKey = rawKey.slice(0, rawKey.lastIndexOf(":"));
      st.put({ ...(cur || {}), ...patch, key: rawKey, rawKey, videoKey, updated_at: Date.now() });
    };
    await txDone(t);
  }

  async function listProgress() {
    const db = await open();
    const rows = await reqResult(db.transaction("progress", "readonly").objectStore("progress").getAll());
    const out = {};
    for (const r of rows) out[r.videoKey] = { paragraph_id: r.paragraph_id, offset_ratio: r.offset_ratio, at: r.at };
    return out;
  }

  // 列出全部视频最新内容，按 videoKey 聚合（全量同步 / 管理页用）
  async function listLatest() {
    const db = await open();
    const out = {};
    for (const [store, field] of CONTENT_ENTRIES) {
      const rows = await reqResult(db.transaction(store, "readonly").objectStore(store).getAll());
      for (const r of rows) {
        if (r.isLatest !== 1) continue;
        const key = r.videoKey || r.entityKey;
        if (!isValidVideoKey(key)) continue;
        if (!out[key]) out[key] = {};
        out[key][field] = r;
      }
    }
    return out;
  }

  async function listContentTitles() {
    const db = await open();
    const out = {};
    for (const store of Object.values(STORES)) {
      const rows = await reqResult(db.transaction(store, "readonly").objectStore(store).getAll());
      for (const r of rows) {
        if (r.isLatest !== 1) continue;
        const key = r.videoKey || r.entityKey;
        if (!isValidVideoKey(key)) continue;
        if (!(key in out)) out[key] = r.title || null;
        else if (!out[key] && r.title) out[key] = r.title;
      }
    }
    return out;
  }

  async function clearAll() {
    const db = await open();
    const t = db.transaction(DATA_STORES, "readwrite");
    for (const name of DATA_STORES) t.objectStore(name).clear();
    await txDone(t);
  }

  // 历史记录补标题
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

  // ---------- 课程归属与听课（ADR 0016：听课是课程级的） ----------
  async function getCourse(courseKey) {
    const db = await open();
    return (await reqResult(db.transaction("courses", "readonly").objectStore("courses").get(courseKey))) || null;
  }

  async function getEpisode(videoKey) {
    const db = await open();
    return (await reqResult(db.transaction("episodes", "readonly").objectStore("episodes").get(videoKey))) || null;
  }

  // 保存课程 / 目录 / 集归属；study=true 时把整门课记为已听课（studiedAt 保留首次时间）
  async function saveCourse({ course, episodes = [], study = false } = {}) {
    if (!course?.courseKey) return;
    const db = await open();
    const existing = {};
    for (const ep of episodes) {
      if (!ep?.videoKey) continue;
      const row = await reqResult(db.transaction("episodes", "readonly").objectStore("episodes").get(ep.videoKey));
      if (row) existing[ep.videoKey] = row;
    }
    const prevCourse =
      (await reqResult(db.transaction("courses", "readonly").objectStore("courses").get(course.courseKey))) || null;
    const now = Date.now();
    const studiedAt = prevCourse?.studiedAt || (study ? now : null);
    const t = db.transaction(["courses", "episodes"], "readwrite");
    t.objectStore("courses").put({
      platform: "bilibili",
      seriesId: null,
      title: null,
      author: null,
      cover: null,
      ...course,
      courseKey: course.courseKey,
      studiedAt,
      updatedAt: now,
    });
    const st = t.objectStore("episodes");
    for (const ep of episodes) {
      if (!ep?.videoKey) continue;
      const prev = existing[ep.videoKey] || {};
      st.put({ ...prev, ...ep, courseKey: course.courseKey });
    }
    await txDone(t);
  }

  // 这一集能否直接学习：所属课程已听课，或本集已有学习内容
  async function getEpisodeStatus(videoKey) {
    const [sub, doc, ana, corr, ep] = await Promise.all([
      getSubtitle(videoKey),
      getDocument(videoKey),
      getAnalysis(videoKey),
      listCorrections(videoKey),
      getEpisode(videoKey),
    ]);
    const course = ep?.courseKey ? await getCourse(ep.courseKey) : null;
    const hasContent = !!(doc || ana || sub?.source === "user_upload" || corr.length);
    const studiedAt = course?.studiedAt || null;
    return { studiedAt, hasContent, confirmed: !!studiedAt || hasContent };
  }

  // 管理页一次拿全：课程、目录/归属、内容、同步状态、纠错计数
  async function listLibrary() {
    const db = await open();
    const courses = await reqResult(db.transaction("courses", "readonly").objectStore("courses").getAll());
    const episodes = await reqResult(db.transaction("episodes", "readonly").objectStore("episodes").getAll());
    const videos = await listLatest();
    const syncRows = await reqResult(db.transaction("sync_state", "readonly").objectStore("sync_state").getAll());
    const corrRows = await reqResult(db.transaction("corrections", "readonly").objectStore("corrections").getAll());
    const syncStates = {};
    for (const r of syncRows) syncStates[r.rawKey] = r;
    const corrections = {};
    for (const r of corrRows) corrections[r.videoKey] = (corrections[r.videoKey] || 0) + 1;
    return { courses, episodes, videos, syncStates, corrections };
  }

  // ---------- 本集笔记（疑问 / 重点 / 想法，ADR 0018） ----------
  const NOTE_KINDS = ["question", "keypoint", "thought"];

  async function listNotes(videoKey) {
    const db = await open();
    const rows = await reqResult(
      db.transaction("notes", "readonly").objectStore("notes").index("videoKey").getAll(IDBKeyRange.only(videoKey)),
    );
    return rows.sort((a, b) => (a.time || 0) - (b.time || 0) || (a.createdAt || 0) - (b.createdAt || 0));
  }

  async function saveNote(note) {
    if (!note?.videoKey || !NOTE_KINDS.includes(note.kind)) return null;
    const now = Date.now();
    const row = {
      videoKey: note.videoKey,
      kind: note.kind,
      quote: note.quote || "",
      text: note.text || "",
      paragraphId: note.paragraphId || null,
      paragraphTitle: note.paragraphTitle || null,
      quoteStart: Number.isInteger(note.quoteStart) ? note.quoteStart : null,
      quoteEnd: Number.isInteger(note.quoteEnd) ? note.quoteEnd : null,
      time: Number(note.time) || 0,
      status: note.kind === "question" ? "open" : null,
      createdAt: now,
      updatedAt: now,
    };
    const db = await open();
    const t = db.transaction("notes", "readwrite");
    const req = t.objectStore("notes").add(row);
    await txDone(t);
    return { ...row, id: req.result };
  }

  async function updateNote(id, patch) {
    const db = await open();
    const t = db.transaction("notes", "readwrite");
    const st = t.objectStore("notes");
    const req = st.get(Number(id));
    let next = null;
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur) return;
      const allowed = {};
      for (const k of ["text", "quote", "time", "status"]) if (patch && k in patch) allowed[k] = patch[k];
      next = { ...cur, ...allowed, updatedAt: Date.now() };
      st.put(next);
    };
    await txDone(t);
    return next;
  }

  async function deleteNote(id) {
    const db = await open();
    const t = db.transaction("notes", "readwrite");
    t.objectStore("notes").delete(Number(id));
    await txDone(t);
  }

  // ---------- 后台生成任务（ADR 0020；瞬态状态，不入备份） ----------
  async function getJob(videoKey) {
    const db = await open();
    return (await reqResult(db.transaction("jobs", "readonly").objectStore("jobs").get(videoKey))) || null;
  }

  async function listJobs() {
    const db = await open();
    return reqResult(db.transaction("jobs", "readonly").objectStore("jobs").getAll());
  }

  async function setJob(job) {
    if (!job?.videoKey) return null;
    const next = { ...job, updatedAt: Date.now() };
    const db = await open();
    const t = db.transaction("jobs", "readwrite");
    t.objectStore("jobs").put(next);
    await txDone(t);
    return next;
  }

  async function deleteJob(videoKey) {
    const db = await open();
    const t = db.transaction("jobs", "readwrite");
    t.objectStore("jobs").delete(videoKey);
    await txDone(t);
  }

  // ---------- 本集画面（听课截屏，ADR 0019） ----------
  async function listShots(videoKey) {
    const db = await open();
    const rows = await reqResult(
      db.transaction("shots", "readonly").objectStore("shots").index("videoKey").getAll(IDBKeyRange.only(videoKey)),
    );
    return rows.sort((a, b) => (a.time || 0) - (b.time || 0) || (a.createdAt || 0) - (b.createdAt || 0));
  }

  async function saveShot(shot) {
    if (!shot?.videoKey || !shot.image) return null;
    const row = {
      videoKey: shot.videoKey,
      time: Number(shot.time) || 0,
      paragraphId: shot.paragraphId || null,
      paragraphTitle: shot.paragraphTitle || null,
      image: shot.image,
      width: Number(shot.width) || 0,
      height: Number(shot.height) || 0,
      createdAt: Date.now(),
    };
    const db = await open();
    const t = db.transaction("shots", "readwrite");
    const req = t.objectStore("shots").add(row);
    await txDone(t);
    return { ...row, id: req.result };
  }

  async function deleteShot(id) {
    const db = await open();
    const t = db.transaction("shots", "readwrite");
    t.objectStore("shots").delete(Number(id));
    await txDone(t);
  }

  async function preReadVideoKeys(db, videoKeys) {
    const contentIds = [];
    const corrIds = [];
    const noteIds = [];
    const shotIds = [];
    for (const vk of videoKeys) {
      for (const [store] of CONTENT_ENTRIES) {
        const ks = await reqResult(
          db.transaction(store, "readonly").objectStore(store).index("videoKey").getAllKeys(IDBKeyRange.only(vk)),
        );
        for (const id of ks) contentIds.push([store, id]);
      }
      const cs = await reqResult(
        db
          .transaction("corrections", "readonly")
          .objectStore("corrections")
          .index("videoKey")
          .getAllKeys(IDBKeyRange.only(vk)),
      );
      for (const id of cs) corrIds.push(id);
      const ns = await reqResult(
        db.transaction("notes", "readonly").objectStore("notes").index("videoKey").getAllKeys(IDBKeyRange.only(vk)),
      );
      for (const id of ns) noteIds.push(id);
      const ss = await reqResult(
        db.transaction("shots", "readonly").objectStore("shots").index("videoKey").getAllKeys(IDBKeyRange.only(vk)),
      );
      for (const id of ss) shotIds.push(id);
    }
    return { contentIds, corrIds, noteIds, shotIds };
  }

  async function deleteVideos(videoKeys) {
    const keys = [...new Set((videoKeys || []).filter(isValidVideoKey))];
    if (!keys.length) return 0;
    const db = await open();
    const { contentIds, corrIds, noteIds, shotIds } = await preReadVideoKeys(db, keys);
    const t = db.transaction(DATA_STORES, "readwrite");
    for (const [store, id] of contentIds) t.objectStore(store).delete(id);
    for (const id of corrIds) t.objectStore("corrections").delete(id);
    for (const id of noteIds) t.objectStore("notes").delete(id);
    for (const id of shotIds) t.objectStore("shots").delete(id);
    for (const vk of keys) {
      t.objectStore("previous").delete(vk);
      t.objectStore("progress").delete(vk);
      for (const type of SYNC_TYPES) t.objectStore("sync_state").delete(`${vk}:${type}`);
    }
    await txDone(t);
    return keys.length;
  }

  async function deleteCourse(courseKey) {
    if (!courseKey) return 0;
    const db = await open();
    const eps = await reqResult(
      db
        .transaction("episodes", "readonly")
        .objectStore("episodes")
        .index("courseKey")
        .getAll(IDBKeyRange.only(courseKey)),
    );
    const videoKeys = [...new Set(eps.map((e) => e.videoKey).filter(isValidVideoKey))];
    const { contentIds, corrIds, noteIds, shotIds } = await preReadVideoKeys(db, videoKeys);
    const epKeys = await reqResult(
      db
        .transaction("episodes", "readonly")
        .objectStore("episodes")
        .index("courseKey")
        .getAllKeys(IDBKeyRange.only(courseKey)),
    );
    const t = db.transaction(DATA_STORES, "readwrite");
    for (const [store, id] of contentIds) t.objectStore(store).delete(id);
    for (const id of corrIds) t.objectStore("corrections").delete(id);
    for (const id of noteIds) t.objectStore("notes").delete(id);
    for (const id of shotIds) t.objectStore("shots").delete(id);
    for (const vk of videoKeys) {
      t.objectStore("previous").delete(vk);
      t.objectStore("progress").delete(vk);
      for (const type of SYNC_TYPES) t.objectStore("sync_state").delete(`${vk}:${type}`);
    }
    for (const k of epKeys) t.objectStore("episodes").delete(k);
    t.objectStore("courses").delete(courseKey);
    t.objectStore("glossaries").delete(courseKey);
    await txDone(t);
    return videoKeys.length;
  }

  // 换账号：上次同步的账号不是当前登录账号时清空 sync_state（避免拿旧账号基准判断新账号云端）
  async function noteSyncOwner(owner) {
    if (!owner) return { cleared: false };
    const db = await open();
    const meta = await readMeta(db);
    const prev = meta.synced_owner ?? null;
    const t = db.transaction(["sync_state", "meta"], "readwrite");
    const cleared = prev != null && prev !== owner;
    if (cleared) t.objectStore("sync_state").clear();
    t.objectStore("meta").put({ key: "synced_owner", value: owner });
    await txDone(t);
    return { cleared };
  }

  // ---------- 备份 / 导入（ADR 0016） ----------
  async function dumpBackup() {
    const db = await open();
    const out = {};
    for (const name of DATA_STORES) {
      out[name] = await reqResult(db.transaction(name, "readonly").objectStore(name).getAll());
    }
    return out;
  }

  function prepareBackupRows(data, keepSync) {
    const out = {};
    for (const name of DATA_STORES) out[name] = [];
    for (const [store] of CONTENT_ENTRIES) {
      for (const row of data[store] || []) {
        if (!row || row.isLatest === 0) continue;
        const vk = row.videoKey || row.entityKey;
        if (!isValidVideoKey(vk)) continue;
        const next = {
          ...omit(row, ["id", "owner_user_id", "entityKey"]),
          videoKey: vk,
          entityKey: vk,
          isLatest: 1,
        };
        if (store === STORES.subtitles && Array.isArray(next.items) && !next.items.every((x) => x && x.id)) {
          next.items = assignLegacySubtitleIds(next.items);
        }
        out[store].push(next);
      }
    }
    for (const row of data.corrections || []) {
      if (!row?.videoKey) continue;
      out.corrections.push(omit(row, ["id", "owner_user_id"]));
    }
    for (const row of data.glossaries || []) {
      const raw = row?.rawCourseKey || row?.courseKey;
      if (!raw) continue;
      out.glossaries.push({ courseKey: raw, entries: row.entries || [], updatedAt: row.updatedAt || 0 });
    }
    for (const row of data.progress || []) {
      const raw = row?.rawVideoKey || row?.videoKey;
      if (!raw) continue;
      out.progress.push({ videoKey: raw, paragraph_id: row.paragraph_id, offset_ratio: row.offset_ratio, at: row.at });
    }
    for (const row of data.previous || []) {
      const raw = row?.rawVideoKey || row?.videoKey;
      if (!raw) continue;
      out.previous.push({ ...omit(row, ["rawVideoKey", "owner_user_id"]), videoKey: raw });
    }
    if (keepSync) {
      for (const row of data.sync_state || []) {
        const raw = row?.rawKey || row?.key;
        if (!raw) continue;
        out.sync_state.push({
          ...omit(row, ["owner_user_id"]),
          key: raw,
          rawKey: raw,
          videoKey: row.videoKey || raw.slice(0, raw.lastIndexOf(":")),
        });
      }
    }
    for (const row of data.courses || []) {
      if (row?.courseKey) out.courses.push(row);
    }
    for (const row of data.episodes || []) {
      if (row?.videoKey) out.episodes.push(row);
    }
    for (const row of data.notes || []) {
      if (!row?.videoKey) continue;
      out.notes.push(omit(row, ["id", "owner_user_id"]));
    }
    for (const row of data.shots || []) {
      if (!row?.videoKey || !row.image) continue;
      out.shots.push(omit(row, ["id", "owner_user_id"]));
    }
    return out;
  }

  function shotLogicalKey(s) {
    return [s.videoKey, s.time || 0, s.createdAt || 0].join("|");
  }

  function noteLogicalKey(n) {
    return [
      n.videoKey,
      n.kind || "",
      n.paragraphId || "",
      n.quote || "",
      n.quoteStart ?? "",
      n.quoteEnd ?? "",
      n.text || "",
      n.time || 0,
    ].join("|");
  }

  function correctionLogicalKey(r) {
    return [
      r.videoKey,
      r.segmentId || "",
      r.originalText || "",
      r.correctedText || "",
      r.status || "",
      r.origin || "",
    ].join("|");
  }

  async function applyBackup(data, { mode = "merge", sourceOwner = null } = {}) {
    const db = await open();
    const owner = await currentOwner();
    const keepSync = sourceOwner != null && owner != null && sourceOwner === owner;
    const prep = prepareBackupRows(data || {}, keepSync);

    if (mode === "replace") {
      const t = db.transaction([...DATA_STORES, "meta"], "readwrite");
      for (const name of DATA_STORES) {
        const st = t.objectStore(name);
        st.clear();
        for (const row of prep[name]) st.put(row);
      }
      t.objectStore("meta").put({ key: "synced_owner", value: owner });
      await txDone(t);
      return { imported: Object.values(prep).reduce((n, rows) => n + rows.length, 0), keepSync };
    }

    // 合并：本机已有的逻辑键不动，缺的补入
    const existing = {};
    for (const name of DATA_STORES) existing[name] = new Set();
    {
      for (const [store] of CONTENT_ENTRIES) {
        const rows = await reqResult(db.transaction(store, "readonly").objectStore(store).getAll());
        for (const r of rows) if (r.isLatest === 1) existing[store].add(r.videoKey || r.entityKey);
      }
      for (const r of await reqResult(db.transaction("glossaries", "readonly").objectStore("glossaries").getAll()))
        existing.glossaries.add(r.courseKey);
      for (const r of await reqResult(db.transaction("progress", "readonly").objectStore("progress").getAll()))
        existing.progress.add(r.videoKey);
      for (const r of await reqResult(db.transaction("previous", "readonly").objectStore("previous").getAll()))
        existing.previous.add(r.videoKey || r.rawVideoKey);
      for (const r of await reqResult(db.transaction("sync_state", "readonly").objectStore("sync_state").getAll()))
        existing.sync_state.add(r.rawKey || r.key);
      for (const r of await reqResult(db.transaction("courses", "readonly").objectStore("courses").getAll()))
        existing.courses.add(r.courseKey);
      for (const r of await reqResult(db.transaction("episodes", "readonly").objectStore("episodes").getAll()))
        existing.episodes.add(r.videoKey);
      for (const r of await reqResult(db.transaction("corrections", "readonly").objectStore("corrections").getAll()))
        existing.corrections.add(correctionLogicalKey(r));
      for (const r of await reqResult(db.transaction("notes", "readonly").objectStore("notes").getAll()))
        existing.notes.add(noteLogicalKey(r));
      for (const r of await reqResult(db.transaction("shots", "readonly").objectStore("shots").getAll()))
        existing.shots.add(shotLogicalKey(r));
    }
    const adds = {};
    for (const name of DATA_STORES) adds[name] = [];
    const take = (store, row, logicalKey) => {
      if (existing[store].has(logicalKey)) return;
      existing[store].add(logicalKey);
      adds[store].push(row);
    };
    for (const [store] of CONTENT_ENTRIES) for (const row of prep[store]) take(store, row, row.videoKey);
    for (const row of prep.corrections) take("corrections", row, correctionLogicalKey(row));
    for (const row of prep.glossaries) take("glossaries", row, row.courseKey);
    for (const row of prep.progress) take("progress", row, row.videoKey);
    for (const row of prep.previous) take("previous", row, row.videoKey);
    for (const row of prep.sync_state) take("sync_state", row, row.rawKey);
    for (const row of prep.courses) take("courses", row, row.courseKey);
    for (const row of prep.episodes) take("episodes", row, row.videoKey);
    for (const row of prep.notes) take("notes", row, noteLogicalKey(row));
    for (const row of prep.shots) take("shots", row, shotLogicalKey(row));

    const t = db.transaction(DATA_STORES, "readwrite");
    let imported = 0;
    for (const name of DATA_STORES) {
      const st = t.objectStore(name);
      for (const row of adds[name]) {
        st.put(row);
        imported++;
      }
    }
    await txDone(t);
    return { imported, keepSync };
  }

  // ---------- 老库（bilibili.com 页面 origin）一次性迁移 ----------
  async function isLegacyMigrated() {
    const db = await open();
    const row = await reqResult(db.transaction("meta", "readonly").objectStore("meta").get("legacyMigrated"));
    return !!row;
  }

  async function markLegacyMigrated(origin) {
    const db = await open();
    const t = db.transaction("meta", "readwrite");
    t.objectStore("meta").put({ key: "legacyMigrated", at: Date.now(), origin: origin || null });
    await txDone(t);
  }

  // 老库按槽位存的行折叠成单库后整批导入，并写迁移标记（同一事务）
  async function importLegacy(dump, origin) {
    const db = await open();
    const owner = await currentOwner();
    const collapsed = collapseLegacy(dump || {}, owner);
    const t = db.transaction([...DATA_STORES, "meta"], "readwrite");
    const meta = t.objectStore("meta");
    let imported = 0;
    let skipped = false;
    const marker = meta.get("legacyMigrated");
    marker.onsuccess = () => {
      if (marker.result) {
        skipped = true;
        return;
      }
      for (const name of DATA_STORES) {
        const st = t.objectStore(name);
        for (const row of collapsed[name]) {
          if (name === STORES.subtitles && Array.isArray(row.items)) {
            const items = row.items.every((x) => x && x.id)
              ? row.items
              : assignLegacySubtitleIds(row.items);
            st.put({ ...row, items });
          } else {
            st.put(row);
          }
          imported++;
        }
      }
      meta.put({ key: "legacyMigrated", at: Date.now(), origin: origin || null });
    };
    await txDone(t);
    return { imported, skipped };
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
    removeCorrectionsBySegment,
    clearCorrections,
    listLatest,
    listContentTitles,
    clearAll,
    backfillTitle,
    getProgress,
    saveProgress,
    listProgress,
    listSyncStates,
    getVideoSyncStates,
    setSyncState,
    markDocumentStale: (videoKey) => markStaleStores(videoKey, [STORES.video_documents]),
    markOutlineStale: (videoKey) => markStaleStores(videoKey, [STORES.video_analysis]),
    saveCourse,
    getEpisodeStatus,
    listLibrary,
    listNotes,
    saveNote,
    updateNote,
    deleteNote,
    listShots,
    saveShot,
    deleteShot,
    getJob,
    listJobs,
    setJob,
    deleteJob,
    deleteVideos,
    deleteCourse,
    noteSyncOwner,
    dumpBackup,
    applyBackup,
    isLegacyMigrated,
    markLegacyMigrated,
    importLegacy,
  };

  self.kebanDBCore = api;
})();
