// 课伴本地数据层（IndexedDB，ADR 0005 MVP 简化：字幕/文稿/纲要三个核心 store + 版本链）
// 运行于 content script（页面 origin），sidepanel 通过消息访问
(() => {
  const DB_NAME = "keban";
  const DB_VERSION = 2; // v2: 新增 video_analysis store（升级触发 onupgradeneeded 创建缺失 store）
  const STORES = {
    subtitles: "subtitles", // { videoKey, version, source, items, createdAt, isLatest }
    video_documents: "video_documents", // { videoKey, version, segments, meta(corrections/unresolved/quality), createdAt, isLatest }
    video_analysis: "video_analysis", // { videoKey, version, nodes(核心纲要结构), createdAt, isLatest }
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
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  // 写入新版本：把同 entityKey 的旧 isLatest 置 0，新行 isLatest=1
  async function saveNewVersion(store, entityKey, data) {
    const db = await open();
    const t = db.transaction(store, "readwrite");
    const st = t.objectStore(store);
    const idx = st.index("latest");
    return new Promise((resolve, reject) => {
      const req = idx.openCursor(IDBKeyRange.only([entityKey, 1]));
      req.onsuccess = () => {
        const cur = req.result;
        if (cur) {
          cur.update({ ...cur.value, isLatest: 0 });
          cur.continue();
        } else {
          st.put({ ...data, entityKey, isLatest: 1 }).onsuccess = () => {
            t.oncomplete = () => {
              resolve();
              // 云端私人拉回的记录不触发自动同步（内容本来就来自云端）
              if (!data.fromCloud) window.dispatchEvent(new CustomEvent("keban:saved", { detail: entityKey }));
            };
            t.onerror = () => reject(t.error);
          };
        }
      };
      req.onerror = () => reject(req.error);
    });
  }

  async function getLatest(store, entityKey) {
    const db = await open();
    const t = db.transaction(store, "readonly");
    const idx = t.objectStore(store).index("latest");
    return new Promise((resolve, reject) => {
      const req = idx.get(IDBKeyRange.only([entityKey, 1]));
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  // 依赖传播（ADR 0005）：某集字幕更新后，依赖它的文稿/纲要置 stale
  async function markStale(store, entityKey) {
    const db = await open();
    const t = db.transaction(store, "readwrite");
    const st = t.objectStore(store);
    const idx = st.index("latest");
    return new Promise((resolve, reject) => {
      const req = idx.openCursor(IDBKeyRange.only([entityKey, 1]));
      req.onsuccess = () => {
        const cur = req.result;
        if (cur) {
          cur.update({ ...cur.value, status: "stale" });
          cur.continue();
        } else {
          t.oncomplete = () => resolve();
          t.onerror = () => reject(t.error);
        }
      };
      req.onerror = () => reject(req.error);
    });
  }

  // 列出全部视频的最新版本内容，按 videoKey 聚合（全量同步用）
  async function listLatest() {
    const db = await open();
    const out = {};
    for (const [store, field] of [
      [STORES.subtitles, "subtitle"],
      [STORES.video_documents, "document"],
      [STORES.video_analysis, "outline"],
    ]) {
      const t = db.transaction(store, "readonly");
      const rows = await new Promise((resolve, reject) => {
        const req = t.objectStore(store).getAll();
        req.onsuccess = () => resolve(req.result.filter((r) => r.isLatest === 1));
        req.onerror = () => reject(req.error);
      });
      for (const r of rows) {
        if (!out[r.videoKey]) out[r.videoKey] = {};
        out[r.videoKey][field] = r;
      }
    }
    return out;
  }

  // 历史记录补标题：三个 store 里最新版本缺 title 时回填
  async function backfillTitle(videoKey, title) {
    if (!title) return;
    const db = await open();
    for (const store of Object.values(STORES)) {
      const rec = await getLatest(store, videoKey);
      if (!rec || rec.title) continue;
      const t = db.transaction(store, "readwrite");
      t.objectStore(store).put({ ...rec, title });
      await new Promise((resolve, reject) => {
        t.oncomplete = resolve;
        t.onerror = () => reject(t.error);
      });
    }
  }

  const api = {
    saveSubtitle: (videoKey, source, items, fromPublic = false, title = null, fromCloud = false) =>
      saveNewVersion(STORES.subtitles, videoKey, {
        videoKey,
        version: Date.now(),
        source,
        items,
        fromPublic,
        title,
        fromCloud,
        createdAt: Date.now(),
      }),
    getSubtitle: (videoKey) => getLatest(STORES.subtitles, videoKey),
    saveDocument: (videoKey, segments, meta, fromPublic = false, title = null, fromCloud = false) =>
      saveNewVersion(STORES.video_documents, videoKey, {
        videoKey,
        version: Date.now(),
        segments,
        meta: meta || {},
        fromPublic,
        title,
        fromCloud,
        createdAt: Date.now(),
      }),
    getDocument: (videoKey) => getLatest(STORES.video_documents, videoKey),
    saveAnalysis: (videoKey, structure, fromPublic = false, title = null, fromCloud = false) =>
      saveNewVersion(STORES.video_analysis, videoKey, {
        videoKey,
        version: Date.now(),
        nodes: structure,
        fromPublic,
        title,
        fromCloud,
        createdAt: Date.now(),
      }),
    getAnalysis: (videoKey) => getLatest(STORES.video_analysis, videoKey),
    listLatest,
    backfillTitle,
    markDocumentStale: (videoKey) => markStale(STORES.video_documents, videoKey),
    markAnalysisStale: (videoKey) => markStale(STORES.video_analysis, videoKey),
  };

  window.kebanDB = api;
})();
