/* global importScripts */
// 课伴 service worker：side panel 配置 + 消息路由 + 扩展 origin 本地库（ADR 0015）
importScripts("db-core.js");
console.log("keban background v0.5 loaded");
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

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
// 老库迁移的临时缓冲：按发送方 tab 隔离（多个 B 站页同时迁移时不互相污染），commit 时一次事务导入
const importBuffers = new Map();
function senderKey(sender) {
  return sender?.tab?.id ?? "ext";
}

// ---------- 云端 API 代理（ADR 0007：JWT 存 chrome.storage.local，background 统一转发） ----------
const KEBAN_API_BASE_DEFAULT = "https://keban.51rumen.com"; // 生产；本地联调可在 storage.local 设 kebanApiBase=http://localhost:8001

// 首次安装：生成匿名标识并上报 install 事件（72 小时激活率的分母）
chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason !== "install") return;
  try {
    const cfg = await chrome.storage.local.get(["kebanApiBase", "keban_anon_id"]);
    let anonId = cfg.keban_anon_id;
    if (!anonId) {
      anonId = crypto.randomUUID();
      await chrome.storage.local.set({ keban_anon_id: anonId });
    }
    const base = (cfg.kebanApiBase || KEBAN_API_BASE_DEFAULT).replace(/\/$/, "");
    await fetch(base + "/api/v1/keban/events", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        anonymous_id: anonId,
        events: [
          {
            event_type: "install",
            payload: { version: chrome.runtime.getManifest().version },
          },
        ],
      }),
    });
  } catch {
    /* 埋点失败不影响安装 */
  }
});
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "KEBAN_API") {
    (async () => {
      const cfg = await chrome.storage.local.get(["kebanApiBase", "keban_token"]);
      const base = (cfg.kebanApiBase || KEBAN_API_BASE_DEFAULT).replace(/\/$/, "");
      const headers = { "Content-Type": "application/json" };
      if (msg.auth !== false && cfg.keban_token) {
        headers.Authorization = "Bearer " + cfg.keban_token;
      }
      try {
        const resp = await fetch(base + "/api/v1" + msg.path, {
          method: msg.method || "GET",
          headers,
          body: msg.body ? JSON.stringify(msg.body) : undefined,
        });
        let data = null;
        try {
          data = await resp.json();
        } catch {
          /* 非 JSON 响应 */
        }
        return sendResponse({ ok: true, status: resp.status, data });
      } catch (e) {
        return sendResponse({ ok: false, error: "云端请求失败: " + e.message });
      }
    })();
    return true;
  }

  if (msg?.type === "KEBAN_DB") {
    (async () => {
      const fn = self.kebanDBCore?.[msg.method];
      if (typeof fn !== "function") throw new Error("unknown db method: " + msg.method);
      return sendResponse({ ok: true, result: await fn(...(msg.args || [])) });
    })().catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  }

  if (msg?.type === "KEBAN_DB_IMPORT_CHUNK") {
    if (!LEGACY_STORES.includes(msg.store) || !Array.isArray(msg.rows)) {
      sendResponse({ ok: false, error: "bad chunk" });
      return true;
    }
    const key = senderKey(sender);
    const buffer = importBuffers.get(key) || new Map();
    const rows = buffer.get(msg.store) || [];
    rows.push(...msg.rows);
    buffer.set(msg.store, rows);
    importBuffers.set(key, buffer);
    sendResponse({ ok: true });
    return true;
  }

  if (msg?.type === "KEBAN_DB_IMPORT_COMMIT") {
    (async () => {
      const key = senderKey(sender);
      const buffer = importBuffers.get(key) || new Map();
      importBuffers.delete(key);
      const counts = msg.counts || {};
      const names = new Set([...Object.keys(counts), ...buffer.keys()]);
      for (const name of names) {
        if ((counts[name] || 0) !== (buffer.get(name) || []).length) throw new Error("迁移数据不完整，请重试");
      }
      const dump = Object.fromEntries(buffer);
      const result = await self.kebanDBCore.importLegacy(dump, msg.origin);
      return sendResponse({ ok: true, ...result });
    })().catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  }

  // 路由 side panel 与 content script 之间的消息（定向转发到当前 tab）
  (async () => {
    switch (msg?.type) {
      case "GET_PAGE_INFO":
      case "GET_LOCAL_CONTENTS":
      case "GET_SYNC_STATUS":
      case "GET_ANON_CONTENT":
      case "MERGE_ANON_CONTENT":
      case "CLEAR_LOCAL_CONTENT":
      case "SYNC_KEYS":
      case "GET_PLAYER_STATE":
      case "SEEK_TO":
      case "GET_SUBTITLES":
      case "GET_DOCUMENT":
      case "GENERATE_DOCUMENT":
      case "GENERATE_OUTLINE":
      case "RESTORE_PREVIOUS":
      case "CHECK_CLOUD_UPDATE":
      case "APPLY_CLOUD_UPDATE":
      case "RESOLVE_CONFLICT":
      case "GET_OUTLINE":
      case "UPLOAD_SUBTITLE":
      case "CONFIRM_CORRECTION":
      case "REJECT_CORRECTION":
      case "RESOLVE_UNRESOLVED":
      case "IGNORE_DOC_STALE":
      case "EDIT_SUBTITLE_LINE":
      case "FIND_SUBTITLE_LINES":
      case "EDIT_DOC_TITLE":
      case "EDIT_DOC_BODY":
      case "EDIT_DOC":
      case "SAVE_OUTLINE":
      case "GET_GLOSSARY":
      case "CONFIRM_GLOSSARY_TERM":
      case "DELETE_GLOSSARY_TERM":
      case "SAVE_GLOSSARY_TERM":
      case "REFRESH_GLOSSARY":
      case "UPDATE_SUBTITLE_SUSPECT":
      case "DOWNLOAD_VIDEO": {
        const tab = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab[0]?.id) return sendResponse({ ok: false, error: "没有可用的标签页" });
        if (!tab[0].url?.includes("bilibili.com")) return sendResponse({ ok: false, error: "请打开 B 站视频页面" });
        try {
          const resp = await chrome.tabs.sendMessage(tab[0].id, { ...msg, _fromBg: true });
          return sendResponse(resp);
        } catch {
          return sendResponse({ ok: false, error: "内容脚本未注入，请刷新 B 站页面" });
        }
      }
      default:
        return sendResponse({ ok: false, error: "unknown message: " + msg?.type });
    }
  })().catch((e) => sendResponse({ ok: false, error: e.message }));
  return true;
});
