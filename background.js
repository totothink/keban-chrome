/* global importScripts */
// 课伴 service worker：工具栏图标 / 内容脚本按需注入 / 云端 API 代理 / 扩展 origin 本地库 / 后台生成任务（ADR 0015/0016/0017/0020）
importScripts("db-core.js", "prompts.js", "llm.js", "pipeline.js", "generation-core.js");
console.log("keban background v0.5 loaded");
// 旧版本曾把 openPanelOnActionClick 设为 true（会吞掉 action.onClicked）；显式关掉，保证图标点击走下面的监听
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
// 内容脚本自动检测 / 注入：扩展重载、新装后已打开的 B 站页面等场景（按 tab 去重，避免重复注入）
const injectingTabs = new Map();
async function pingContentScript(tabId) {
  try {
    const r = await chrome.tabs.sendMessage(tabId, { type: "KEBAN_PING", _fromBg: true });
    return !!r?.ok;
  } catch {
    return false;
  }
}
function ensureContentScript(tabId) {
  if (!tabId) return Promise.resolve(false);
  if (injectingTabs.has(tabId)) return injectingTabs.get(tabId);
  const job = (async () => {
    if (await pingContentScript(tabId)) return true;
    try {
      const files = chrome.runtime.getManifest().content_scripts?.[0]?.js || [];
      if (!files.length) return false;
      await chrome.scripting.executeScript({ target: { tabId }, files });
      return true;
    } catch {
      return false;
    }
  })();
  injectingTabs.set(tabId, job);
  job.finally(() => injectingTabs.delete(tabId));
  return job;
}
// 点工具栏图标 = 打开侧边栏并确认听课（ADR 0016）：不注入 B 站页面 DOM（内容脚本按需自动注入）
chrome.action.onClicked.addListener((tab) => {
  if (!tab?.id) return;
  chrome.sidePanel.open({ tabId: tab.id }).catch(() => {});
  (async () => {
    const ok = await ensureContentScript(tab.id);
    if (!ok) return;
    try {
      await chrome.tabs.sendMessage(tab.id, { type: "STUDY_FROM_ACTION", _fromBg: true });
    } catch {
      /* 非 B 站页 / 非视频页：只开面板，不记听课 */
    }
  })();
});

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

async function cloudRequest(method, path, body, auth = true) {
  const cfg = await chrome.storage.local.get(["kebanApiBase", "keban_token"]);
  const base = (cfg.kebanApiBase || KEBAN_API_BASE_DEFAULT).replace(/\/$/, "");
  const headers = { "Content-Type": "application/json" };
  if (auth !== false && cfg.keban_token) headers.Authorization = "Bearer " + cfg.keban_token;
  try {
    const resp = await fetch(base + "/api/v1" + path, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try {
      data = await resp.json();
    } catch {
      /* 非 JSON 响应 */
    }
    return { ok: true, status: resp.status, data };
  } catch (e) {
    return { ok: false, error: "云端请求失败: " + e.message };
  }
}

// ---------- 后台生成任务（ADR 0020） ----------
const GEN_MODE_LABELS = { document: "精读文稿", outline: "核心纲要", repair: "未整理段落" };

// SW 冷启动时仍标记 running 的任务说明上次进程已终止，标为中断可重试
(async () => {
  try {
    const jobs = await self.kebanDBCore.listJobs();
    for (const j of jobs) {
      if (j.status === "running") {
        await self.kebanDBCore.setJob({ ...j, status: "failed", error: "生成被中断，请重试", message: "生成被中断" });
      }
    }
  } catch {
    /* 忽略 */
  }
})();

// 生成期间每 25s 调一次轻量扩展 API 重置 SW 空闲计时（官方 waitUntil 模式）
const GEN_KEEPALIVE_MS = 25000;

async function notifyTabsGenDone(videoKey) {
  try {
    const tabs = await chrome.tabs.query({ url: "https://*.bilibili.com/*" });
    for (const t of tabs) {
      if (t.id) chrome.tabs.sendMessage(t.id, { type: "KEBAN_GEN_DONE", _fromBg: true, videoKey }).catch(() => {});
    }
  } catch {
    /* 忽略 */
  }
}

async function runGenerationJob(payload, initialJob) {
  let job = { ...initialJob };
  let jobChain = Promise.resolve();
  const broadcast = (next) => chrome.runtime.sendMessage({ type: "KEBAN_GEN_PROGRESS", job: next }).catch(() => {});
  const updateJob = (patch) => {
    job = { ...job, ...patch };
    const snapshot = job;
    jobChain = jobChain.then(() => self.kebanDBCore.setJob(snapshot).catch(() => {}));
    broadcast(snapshot);
  };
  const isRepair = payload.mode === "repair";
  const types = isRepair ? [] : [payload.mode || "document"];
  const hasDoc = types.includes("document");
  const hasOutline = types.includes("outline");
  const docEnd = hasDoc ? (hasOutline ? 80 : 98) : 2;
  const keepAlive = setInterval(() => {
    chrome.runtime.getPlatformInfo().catch(() => {});
  }, GEN_KEEPALIVE_MS);
  try {
    if (payload.course) {
      await self.kebanDBCore.saveCourse({ course: payload.course, episodes: payload.episodes || [] }).catch(() => {});
    }
    if (isRepair) {
      updateJob({ phase: "document", percent: 10, message: "正在重新整理未整理段落" });
      await self.kebanGen.runRepair({
        db: self.kebanDBCore,
        cloudApi: cloudRequest,
        info: payload.info,
        paragraphId: payload.paragraphId,
      });
      updateJob({ phase: "document", percent: 96, message: "重新整理完成" });
    }
    if (hasDoc) {
      await self.kebanGen.runDocument({
        db: self.kebanDBCore,
        cloudApi: cloudRequest,
        info: payload.info,
        onProgress: ({ done, total }) => {
          const frac = total ? done / total : 0;
          const pct = hasOutline ? 2 + (docEnd - 2) * frac : 2 + 96 * frac;
          updateJob({
            phase: "document",
            percent: Math.round(pct),
            message: `生成精读文稿${total > 1 ? `（${done}/${total} 块）` : ""}`,
          });
        },
      });
    }
    if (hasOutline) {
      await self.kebanGen.runOutline({
        db: self.kebanDBCore,
        cloudApi: cloudRequest,
        info: payload.info,
        snapshot: payload.snapshot !== false,
        onProgress: ({ done, total }) => {
          const frac = total ? done / total : 0;
          const base = hasDoc ? docEnd : 2;
          const pct = base + (98 - base) * frac;
          updateJob({
            phase: "outline",
            percent: Math.round(pct),
            message: `生成核心纲要${total > 1 ? `（${done}/${total} 块）` : ""}`,
          });
        },
      });
    }
    await jobChain;
    await self.kebanDBCore.deleteJob(payload.videoKey);
    chrome.runtime.sendMessage({ type: "KEBAN_GEN_DONE", videoKey: payload.videoKey, mode: payload.mode }).catch(() => {});
    notifyTabsGenDone(payload.videoKey);
  } catch (e) {
    const err = e?.message || String(e);
    await jobChain;
    const failed = { ...job, status: "failed", error: err, message: "生成失败" };
    await self.kebanDBCore.setJob(failed).catch(() => {});
    chrome.runtime.sendMessage({ type: "KEBAN_GEN_FAILED", videoKey: payload.videoKey, job: failed }).catch(() => {});
  } finally {
    clearInterval(keepAlive);
  }
}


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
  if (msg?.type === "KEBAN_ENSURE_CONTENT_SCRIPT") {
    ensureContentScript(msg.tabId).then((ok) => sendResponse({ ok }));
    return true;
  }
  if (msg?.type === "KEBAN_API") {
    cloudRequest(msg.method || "GET", msg.path, msg.body, msg.auth !== false).then(sendResponse);
    return true;
  }

  if (msg?.type === "KEBAN_GEN_START") {
    (async () => {
      const payload = msg.payload || {};
      if (!payload.videoKey || !payload.info?.bvid) throw new Error("缺少生成参数");
      const mode = ["document", "outline", "repair"].includes(payload.mode) ? payload.mode : "document";
      payload.mode = mode;
      const existing = await self.kebanDBCore.getJob(payload.videoKey);
      if (existing?.status === "running") return sendResponse({ ok: false, error: "这一集正在生成中", job: existing });
      if (mode === "outline") {
        const doc = await self.kebanDBCore.getDocument(payload.videoKey);
        if (!doc?.segments?.length) return sendResponse({ ok: false, error: "需先生成精读文稿" });
      }
      if (mode === "repair" && !payload.paragraphId) return sendResponse({ ok: false, error: "缺少段落标识" });
      const job = await self.kebanDBCore.setJob({
        videoKey: payload.videoKey,
        mode,
        paragraphId: payload.paragraphId || null,
        status: "running",
        phase: "prep",
        percent: 2,
        message: `准备生成${GEN_MODE_LABELS[mode]}…`,
        error: null,
        startedAt: Date.now(),
      });
      runGenerationJob(payload, job);
      return sendResponse({ ok: true, job });
    })().catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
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

  return false;
});

