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
            t.oncomplete = () => resolve();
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

  const api = {
    saveSubtitle: (videoKey, source, items) =>
      saveNewVersion(STORES.subtitles, videoKey, {
        videoKey,
        version: Date.now(),
        source,
        items,
        createdAt: Date.now(),
      }),
    getSubtitle: (videoKey) => getLatest(STORES.subtitles, videoKey),
    saveDocument: (videoKey, segments, meta) =>
      saveNewVersion(STORES.video_documents, videoKey, {
        videoKey,
        version: Date.now(),
        segments,
        meta: meta || {},
        createdAt: Date.now(),
      }),
    getDocument: (videoKey) => getLatest(STORES.video_documents, videoKey),
    saveAnalysis: (videoKey, structure) =>
      saveNewVersion(STORES.video_analysis, videoKey, {
        videoKey,
        version: Date.now(),
        nodes: structure,
        createdAt: Date.now(),
      }),
    getAnalysis: (videoKey) => getLatest(STORES.video_analysis, videoKey),
    markDocumentStale: (videoKey) => markStale(STORES.video_documents, videoKey),
    markAnalysisStale: (videoKey) => markStale(STORES.video_analysis, videoKey),
  };

  window.kebanDB = api;
})();
