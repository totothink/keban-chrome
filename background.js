// 课伴 service worker：side panel 配置 + 消息路由
console.log("keban background v0.4 loaded");
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// 路由 side panel 与 content script 之间的消息（定向转发到当前 tab）
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    switch (msg?.type) {
      case "GET_PAGE_INFO":
      case "GET_PLAYER_STATE":
      case "SEEK_TO":
      case "GET_SUBTITLES":
      case "GET_DOCUMENT":
      case "GENERATE_DOCUMENT":
      case "GET_OUTLINE":
      case "GENERATE_OUTLINE":
      case "UPLOAD_SUBTITLE":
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
