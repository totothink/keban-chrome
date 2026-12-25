// 课伴 service worker：side panel 配置 + 消息路由
console.log("keban background v0.5 loaded");
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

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
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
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
