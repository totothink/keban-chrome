// 课伴本地数据代理（ADR 0015）：数据在扩展 origin IndexedDB，由 background service worker 持有
// content script 经消息读写，并负责把老的 bilibili.com 页面 origin 数据一次性搬过来
(() => {
  const DB_NAME = "keban";
  const LEGACY_STORES = [
    "subtitles",
    "video_documents",
    "video_analysis",
    "corrections",
    "glossaries",
    "progress",
    "previous",
    "sync_state",
  ];
  const CHUNK_ROWS = 200;

  const METHODS = [
    "saveSubtitle",
    "getSubtitle",
    "saveDocument",
    "getDocument",
    "updateDocumentMeta",
    "ignoreDocumentStale",
    "updateDocument",
    "updateSubtitleMeta",
    "updateOutline",
    "saveUserEdit",
    "getGlossary",
    "saveGlossary",
    "saveAnalysis",
    "getAnalysis",
    "saveDocumentGeneration",
    "saveOutlineGeneration",
    "savePrevious",
    "getPrevious",
    "restorePrevious",
    "listCorrections",
    "getCorrection",
    "updateCorrection",
    "rejectCorrection",
    "removeCorrectionsBySegment",
    "clearCorrections",
    "listLatest",
    "listContentTitles",
    "clearAll",
    "backfillTitle",
    "getProgress",
    "saveProgress",
    "listProgress",
    "listSyncStates",
    "getVideoSyncStates",
    "setSyncState",
    "markDocumentStale",
    "markOutlineStale",
    "saveCourse",
    "getEpisodeStatus",
    "noteSyncOwner",
    "listNotes",
    "saveNote",
    "updateNote",
    "deleteNote",
    "listShots",
    "saveShot",
    "deleteShot",
    "getJob",
  ];
  const NOTIFY_ALWAYS = new Set([
    "updateDocumentMeta",
    "updateDocument",
    "updateOutline",
    "saveUserEdit",
    "saveDocumentGeneration",
    "saveOutlineGeneration",
    "restorePrevious",
  ]);
  // 参数下标：fromCloud 为 true 时不触发 keban:saved（云端拉下来的不算本地改动）
  const FROM_CLOUD_ARG = { saveSubtitle: 5, saveDocument: 5, saveAnalysis: 4 };

  function notify(videoKey) {
    window.dispatchEvent(new CustomEvent("keban:saved", { detail: videoKey }));
  }

  async function call(method, args) {
    const res = await chrome.runtime.sendMessage({ type: "KEBAN_DB", method, args });
    if (!res?.ok) throw new Error(res?.error || "本地数据不可用");
    return res.result;
  }

  // ---------- 老库迁移（页面 origin → 扩展 origin） ----------
  async function readLegacyDump() {
    const dbs = await indexedDB.databases();
    if (!dbs.some((d) => d.name === DB_NAME)) return null;
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      const dump = {};
      for (const name of LEGACY_STORES) {
        if (!db.objectStoreNames.contains(name)) continue;
        dump[name] = await new Promise((resolve, reject) => {
          const req = db.transaction(name, "readonly").objectStore(name).getAll();
          req.onsuccess = () => resolve(req.result || []);
          req.onerror = () => reject(req.error);
        });
      }
      return dump;
    } finally {
      db.close();
    }
  }

  function deleteLegacyDB() {
    return new Promise((resolve) => {
      const req = indexedDB.deleteDatabase(DB_NAME);
      req.onsuccess = req.onerror = req.onblocked = () => resolve();
    });
  }

  async function cleanupLegacy() {
    try {
      const dbs = await indexedDB.databases();
      if (dbs.some((d) => d.name === DB_NAME)) await deleteLegacyDB();
    } catch {
      /* 旧库清理失败不影响使用 */
    }
  }

  async function migrateLegacy() {
    if (await call("isLegacyMigrated", [])) {
      await cleanupLegacy();
      return;
    }
    const dump = await readLegacyDump();
    if (!dump) {
      await call("markLegacyMigrated", [location.origin]);
      return;
    }
    const counts = {};
    let total = 0;
    for (const [name, rows] of Object.entries(dump)) {
      counts[name] = rows.length;
      total += rows.length;
      for (let i = 0; i < rows.length; i += CHUNK_ROWS) {
        const res = await chrome.runtime.sendMessage({
          type: "KEBAN_DB_IMPORT_CHUNK",
          store: name,
          rows: rows.slice(i, i + CHUNK_ROWS),
        });
        if (!res?.ok) throw new Error(res?.error || "迁移发送失败");
      }
    }
    if (!total) {
      await call("markLegacyMigrated", [location.origin]);
      await cleanupLegacy();
      return;
    }
    const res = await chrome.runtime.sendMessage({
      type: "KEBAN_DB_IMPORT_COMMIT",
      counts,
      origin: location.origin,
    });
    if (!res?.ok) throw new Error(res?.error || "迁移失败");
    await cleanupLegacy();
  }

  const ready = migrateLegacy().catch(() => {});

  const api = {};
  for (const method of METHODS) {
    api[method] = async (...args) => {
      await ready;
      const result = await call(method, args);
      if (method in FROM_CLOUD_ARG) {
        if (!args[FROM_CLOUD_ARG[method]]) notify(args[0]);
      } else if (NOTIFY_ALWAYS.has(method)) {
        notify(args[0]);
      } else if (method === "rejectCorrection" && result) {
        notify(args[0]);
      }
      return result;
    };
  }

  window.kebanDB = api;
})();
