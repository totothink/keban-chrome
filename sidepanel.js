// 课伴 side panel：默认 C 场景模式（跟读/总览），可切 A 布局（字幕/文稿/纲要 tab）
(() => {
  let subs = [];
  let activeIdx = -1;
  let layout = "C"; // C 场景模式 | A tab 布局（storage 持久化）
  let cMode = "follow"; // C：跟读 | 总览
  let aTab = "sub"; // A：字幕 | 文稿 | 纲要
  let lastKey = null;
  let lastInfo = null;
  let docSegments = null;
  let outlineNodes = null;
  let docStale = false; // 字幕更新后文稿待重新生成
  let docStaleIgnored = false; // 当前这版字幕的待更新提示已忽略
  let outlineStale = false; // 文稿重新生成后纲要未跟上
  let corrections = [];
  let unresolved = [];
  let qualityStatus = "ready";
  let suspects = [];
  let docUnconfirmed = false;
  let docManuallyEdited = false;
  let outlineManuallyEdited = false;
  let glossaryEntries = [];
  let outlineEditing = false;
  let outlineDraft = null;
  let editState = null;
  let docSel = null;
  let confirmAction = null;
  let docExpanded = {};
  let docActiveIdx = -1; // 播放时间命中的文稿段落索引（-1 表示不在任何段落内）
  const account = { user: null }; // 登录态（token 存 chrome.storage.local）
  let authExpired = false;
  let accMode = "code"; // 验证码登录（默认）| 密码登录
  let accCountdown = 0;
  let accTimer = null;
  let fromPublic = { subtitle: false, document: false, outline: false }; // 数据是否来自公开版拉取
  let playerState = null;
  let docVisibleSec = 0;
  let lastParaVisibleSec = 0;
  let lastProgressWriteAt = 0;
  let pendingRestoreProgress = null;
  let restoredProgressKey = null;
  let hasPrevious = false;
  let cloudUpdateInfo = null;
  let interactedSinceRefresh = false;
  let ignoreScrollUntil = 0;
  let explicitLogout = false;
  let mergeResolve = null;
  let syncStatusTimer = null;
  let syncState = { keys: [], titles: {}, dirty: [], failed: {}, pendingKeys: [], failedKeys: [], hasTab: false };

  const el = (id) => document.getElementById(id);
  const fmt = (s) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  const cloudApi = (method, path, body, auth = true) =>
    chrome.runtime.sendMessage({ type: "KEBAN_API", method, path, body, auth });
  const isOpenUnresolved = (u) => u.status !== "dismissed" && u.status !== "resolved";

  // ---------- 埋点：阅读时长 / 命中 / 时间戳点击 / 生成（免登录匿名上报，登录关联账号） ----------
  const EVENT_FLUSH_MS = 15000;
  const READING_CHUNK_SEC = 30;
  let eventQueue = [];
  let anonIdPromise = null;
  let readChunk = null; // { key, bvid, cid, seconds, fromPublic }
  let pageReady = false;
  let subsFromCloud = false;

  function getAnonId() {
    if (!anonIdPromise) {
      anonIdPromise = (async () => {
        const { keban_anon_id } = await chrome.storage.local.get("keban_anon_id");
        if (keban_anon_id) return keban_anon_id;
        const id = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
        await chrome.storage.local.set({ keban_anon_id: id });
        return id;
      })();
    }
    return anonIdPromise;
  }

  function track(eventType, { bvid = null, cid = null, payload = {} } = {}) {
    const info = lastInfo || {};
    const b = bvid ?? info.bvid ?? null;
    const c = cid ?? info.cid ?? null;
    eventQueue.push({
      event_type: eventType,
      bvid: b != null && b !== "" ? String(b) : null,
      cid: c != null && c !== "" ? String(c) : null,
      payload,
    });
    if (eventQueue.length >= 30) flushEvents();
  }

  async function flushEvents() {
    if (!eventQueue.length) return;
    const events = eventQueue.splice(0, 50);
    try {
      const anonymous_id = await getAnonId();
      await cloudApi("POST", "/keban/events", { anonymous_id, events }, true);
    } catch {
      /* 埋点失败不阻塞主流程 */
    }
  }

  function flushReadingChunk() {
    if (readChunk && readChunk.seconds > 0) {
      track("reading_time", {
        bvid: readChunk.bvid,
        cid: readChunk.cid,
        payload: { seconds: readChunk.seconds, from_public: readChunk.fromPublic },
      });
    }
    readChunk = null;
  }

  // ---------- 阅读进度（读到哪一段）+ episode_finish ----------
  function isDocViewActive() {
    return !!docSegments && ((layout === "C" && cMode === "follow") || (layout === "A" && aTab === "doc"));
  }

  function currentDocParagraph() {
    if (!docSegments || !isDocViewActive()) return null;
    const bodyEl = el("body");
    const lines = bodyEl ? bodyEl.querySelectorAll(".doc-line[data-doc-idx]") : [];
    if (!lines.length) return null;
    const br = bodyEl.getBoundingClientRect();
    let picked = null;
    for (const line of lines) {
      if (line.getBoundingClientRect().bottom > br.top + 4) {
        picked = line;
        break;
      }
    }
    if (!picked) picked = lines[lines.length - 1];
    const seg = docSegments[Number(picked.dataset.docIdx)];
    if (!seg?.paragraph_id) return null;
    const maxScroll = Math.max(1, bodyEl.scrollHeight - bodyEl.clientHeight);
    return { paragraph_id: seg.paragraph_id, offset_ratio: Math.min(1, Math.max(0, bodyEl.scrollTop / maxScroll)) };
  }

  function snapshotProgress() {
    if (!lastInfo) return null;
    const cur = currentDocParagraph();
    if (!cur) return null;
    return {
      bvid: lastInfo.bvid,
      cid: lastInfo.cid,
      paragraph_id: cur.paragraph_id,
      offset_ratio: cur.offset_ratio,
      at: Date.now(),
    };
  }

  function persistProgress(snap) {
    if (!snap) return;
    send({ type: "SAVE_PROGRESS", ...snap }).catch(() => {});
    if (account.user) {
      cloudApi("POST", `/keban/videos/${snap.bvid}/${snap.cid}/progress`, {
        paragraph_id: snap.paragraph_id,
        at: snap.at,
      }).catch(() => {});
    }
  }

  function applyPendingProgress() {
    if (!pendingRestoreProgress?.paragraph_id || !lastInfo || !isDocViewActive()) return;
    const key = `${lastInfo.bvid}:${lastInfo.cid}`;
    if (restoredProgressKey === key) return;
    const idx = docSegments.findIndex((s) => s.paragraph_id === pendingRestoreProgress.paragraph_id);
    if (idx < 0) return;
    const line = document.querySelector(`#body .doc-line[data-doc-idx="${idx}"]`);
    const bodyEl = el("body");
    if (!line || !bodyEl) return;
    restoredProgressKey = key;
    const top = line.getBoundingClientRect().top - bodyEl.getBoundingClientRect().top + bodyEl.scrollTop - 8;
    ignoreScrollUntil = Date.now() + 300;
    bodyEl.scrollTop = Math.max(0, top);
  }

  // ---------- D10：按集同步的更新提示条 ----------
  function renderSyncBar() {
    const bar = el("syncBar");
    if (!bar) return;
    if (!cloudUpdateInfo) {
      bar.style.display = "none";
      bar.innerHTML = "";
      return;
    }
    const conflict = cloudUpdateInfo.kind === "conflict";
    bar.style.display = "flex";
    bar.innerHTML = `<span>${conflict ? "云端也有更新 · 本机改动未同步" : "这一集有更新"}</span><button class="watch" id="syncBarApply" type="button">${conflict ? "用云端的" : "切换到最新"}</button>`;
  }

  async function applyCloudUpdate() {
    if (!lastInfo) return;
    const r = await send({ type: "APPLY_CLOUD_UPDATE", bvid: lastInfo.bvid, cid: lastInfo.cid });
    if (r?.ok) {
      cloudUpdateInfo = null;
      renderSyncBar();
      await refresh();
      el("status").textContent = "已更新为云端最新";
    } else {
      el("status").textContent = (r && r.error) || "更新失败";
    }
  }

  async function checkCloudUpdate(info) {
    const bvid = info.bvid;
    const cid = info.cid;
    try {
      const r = await send({ type: "CHECK_CLOUD_UPDATE", bvid, cid });
      if (!r?.ok || !r.cloudNewer) return;
      if (!lastInfo || lastInfo.bvid !== bvid || String(lastInfo.cid) !== String(cid)) return;
      if (r.localUnsynced) {
        cloudUpdateInfo = { kind: "conflict" };
        renderSyncBar();
        return;
      }
      if (!interactedSinceRefresh) {
        await applyCloudUpdate();
        return;
      }
      cloudUpdateInfo = { kind: "update" };
      renderSyncBar();
    } catch {
      /* 检查更新失败忽略 */
    }
  }

  // ---------- 同步状态（已同步 / 待同步 / 失败）与当前集「未同步」标记 ----------
  function scheduleSyncStatusRefresh() {
    clearTimeout(syncStatusTimer);
    syncStatusTimer = setTimeout(() => refreshSyncStatus(), 150);
  }

  async function refreshSyncStatus() {
    if (!account.user) {
      syncState = { keys: [], titles: {}, dirty: [], failed: {}, pendingKeys: [], failedKeys: [], hasTab: false };
      renderSyncStatus();
      updateSyncBadge();
      return;
    }
    const { keban_dirty = [], keban_sync_failed = {} } = await chrome.storage.local.get([
      "keban_dirty",
      "keban_sync_failed",
    ]);
    const r = await sendToBilibiliTab({ type: "GET_SYNC_STATUS" });
    const keys = r?.ok && Array.isArray(r.keys) ? r.keys : [];
    const titles = r?.ok && r.titles ? r.titles : {};
    const localSet = new Set(keys);
    const dirty = Array.isArray(keban_dirty) ? keban_dirty : [];
    const failed = keban_sync_failed && typeof keban_sync_failed === "object" ? keban_sync_failed : {};
    const pendingKeys = dirty.filter((k) => localSet.has(k));
    const failedKeys = Object.keys(failed).filter((k) => localSet.has(k));
    syncState = { keys, titles, dirty, failed, pendingKeys, failedKeys, hasTab: !!r?.ok };
    renderSyncStatus();
    updateSyncBadge();
  }

  function renderSyncStatus() {
    const statusEl = el("accSyncStatus");
    const failedEl = el("accSyncFailed");
    if (!statusEl || !failedEl) return;
    if (!account.user) {
      statusEl.style.display = "none";
      statusEl.textContent = "";
      failedEl.style.display = "none";
      failedEl.innerHTML = "";
      return;
    }
    statusEl.style.display = "block";
    if (!syncState.hasTab) {
      statusEl.textContent = "打开任意 B 站页面后查看同步状态";
      failedEl.style.display = "none";
      failedEl.innerHTML = "";
      return;
    }
    const pending = syncState.pendingKeys.length;
    const failedN = syncState.failedKeys.length;
    const synced = Math.max(0, syncState.keys.length - new Set([...syncState.pendingKeys, ...syncState.failedKeys]).size);
    let text = `已同步 ${synced} 集`;
    if (pending) text += ` · 待同步 ${pending} 集`;
    if (failedN) text += ` · 失败 ${failedN} 集`;
    statusEl.textContent = text;
    if (!failedN) {
      failedEl.style.display = "none";
      failedEl.innerHTML = "";
      return;
    }
    failedEl.style.display = "block";
    const rows = syncState.failedKeys
      .map((key) => {
        const title = syncState.titles[key] || key;
        const err = syncState.failed[key]?.error || "同步失败";
        return `<div class="acc-fail-row"><div class="acc-fail-meta"><div class="acc-fail-title">${escHtml(title)}</div><div class="acc-fail-err">${escHtml(err)}</div></div><button class="watch" data-retry-key="${escHtml(key)}" type="button">重试</button></div>`;
      })
      .join("");
    failedEl.innerHTML = `<div class="acc-fail-head"><span>同步失败</span><button class="watch" id="retryAllFailed" type="button">重试全部</button></div>${rows}`;
  }

  function updateSyncBadge() {
    const badge = el("syncBadge");
    if (!badge) return;
    const key = lastInfo ? `${lastInfo.bvid}:${lastInfo.cid}` : null;
    const show = !!(account.user && key && (syncState.dirty.includes(key) || syncState.failed[key]));
    badge.style.display = show ? "" : "none";
  }

  function updateAutoSyncNote() {
    const note = el("autoSyncNote");
    if (!note) return;
    note.style.display = el("autoSyncToggle").checked ? "none" : "block";
  }

  async function markSyncSuccess(keys) {
    const { keban_dirty = [], keban_sync_failed = {} } = await chrome.storage.local.get([
      "keban_dirty",
      "keban_sync_failed",
    ]);
    const remove = new Set(keys);
    const nextFailed = { ...(keban_sync_failed || {}) };
    for (const k of keys) delete nextFailed[k];
    await chrome.storage.local.set({
      keban_dirty: (keban_dirty || []).filter((k) => !remove.has(k)),
      keban_sync_failed: nextFailed,
    });
  }

  async function markSyncFailed(key, error) {
    const { keban_dirty = [], keban_sync_failed = {} } = await chrome.storage.local.get([
      "keban_dirty",
      "keban_sync_failed",
    ]);
    await chrome.storage.local.set({
      keban_dirty: (keban_dirty || []).filter((k) => k !== key),
      keban_sync_failed: { ...(keban_sync_failed || {}), [key]: { error: error || "同步失败", at: Date.now() } },
    });
  }

  async function clearSyncFailed(key) {
    const { keban_sync_failed = {} } = await chrome.storage.local.get("keban_sync_failed");
    if (!keban_sync_failed || !(key in keban_sync_failed)) return;
    const next = { ...keban_sync_failed };
    delete next[key];
    await chrome.storage.local.set({ keban_sync_failed: next });
  }

  async function retrySyncKeys(keys) {
    if (!keys.length) return { ok: true, fail: 0 };
    el("status").textContent = "正在同步未同步内容…";
    const r = await sendToBilibiliTab({ type: "SYNC_KEYS", keys });
    if (!r?.ok) el("status").textContent = r?.error || "同步失败";
    else el("status").textContent = r.failed ? `仍有 ${r.failed} 集未同步` : "同步完成";
    await refreshSyncStatus();
    return r;
  }

  async function fetchProgressWithDownlink(info) {
    let prog = null;
    try {
      const r = await send({ type: "GET_PROGRESS", bvid: info.bvid, cid: info.cid });
      if (r?.ok && r.progress?.paragraph_id) prog = r.progress;
    } catch {
      /* 本地读取失败忽略 */
    }
    if (account.user) {
      try {
        const cr = await cloudApi("GET", `/keban/videos/${info.bvid}/${info.cid}/progress`);
        if (cr?.ok && cr.status === 200 && cr.data?.last_paragraph_id) {
          const raw = cr.data.last_read_at;
          const cloudAt = raw ? Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/.test(raw) ? raw : `${raw}Z`) : 0;
          if (cloudAt > (prog?.at || 0)) {
            prog = {
              paragraph_id: cr.data.last_paragraph_id,
              offset_ratio: prog?.offset_ratio || 0,
              at: cloudAt,
            };
            await send({
              type: "SAVE_PROGRESS",
              bvid: info.bvid,
              cid: info.cid,
              paragraph_id: prog.paragraph_id,
              offset_ratio: prog.offset_ratio,
              at: prog.at,
            });
          }
        }
      } catch {
        /* 离线/未登录忽略 */
      }
    }
    return prog;
  }

  const FINISH_MARK_PREFIX = "keban_episode_finish:";

  function episodeFinishMarked(bvid, cid) {
    try {
      return localStorage.getItem(`${FINISH_MARK_PREFIX}${bvid}:${cid}`) === "1";
    } catch {
      return false;
    }
  }

  function markEpisodeFinished(bvid, cid) {
    try {
      localStorage.setItem(`${FINISH_MARK_PREFIX}${bvid}:${cid}`, "1");
    } catch {
      /* 存储不可用时忽略 */
    }
  }

  function lastParagraphId() {
    const last = docSegments?.[docSegments.length - 1];
    return last?.paragraph_id || null;
  }

  function lastParagraphVisible() {
    if (!isDocViewActive()) return false;
    const bodyEl = el("body");
    const lines = document.querySelectorAll("#body .doc-line[data-doc-idx]");
    if (!bodyEl || !lines.length) return false;
    const lr = lines[lines.length - 1].getBoundingClientRect();
    const br = bodyEl.getBoundingClientRect();
    return lr.bottom > br.top && lr.top < br.bottom;
  }

  function reportEpisodeFinish(source) {
    const info = lastInfo;
    if (!info || !docSegments) return;
    if (episodeFinishMarked(info.bvid, info.cid)) return;
    markEpisodeFinished(info.bvid, info.cid);
    const seg = source === "video" && docActiveIdx >= 0 ? docSegments[docActiveIdx] : null;
    track("episode_finish", {
      bvid: info.bvid,
      cid: info.cid,
      payload: {
        source,
        paragraph_id: seg?.paragraph_id || lastParagraphId(),
        read_seconds: docVisibleSec,
      },
    });
    flushEvents();
  }

  // 定向发送到当前 tab 的 content script（不走广播，避免多标签页干扰）
  async function send(msg) {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return { ok: false, error: "没有活动的标签页" };
    try {
      return await chrome.tabs.sendMessage(tab.id, { ...msg, _fromBg: true });
    } catch {
      return { ok: false, error: "内容脚本未注入，请刷新 B 站页面" };
    }
  }

  // 本地数据存在 B 站页面 origin 的 IndexedDB 里，需经任意一个 B 站标签页的 content script 读取
  async function sendToBilibiliTab(msg) {
    const tabs = (await chrome.tabs.query({})).filter((t) => t.id && (t.url || "").includes("bilibili.com"));
    if (!tabs.length) return { ok: false, error: "请先打开任意 B 站页面后重试" };
    tabs.sort((a, b) => Number(b.active) - Number(a.active));
    for (const tab of tabs) {
      try {
        return await chrome.tabs.sendMessage(tab.id, { ...msg, _fromBg: true });
      } catch {
        /* 该标签页未注入内容脚本，尝试下一个 */
      }
    }
    return { ok: false, error: "内容脚本未注入，请刷新已打开的 B 站页面后重试" };
  }

  // ---------- 数据刷新 ----------
  async function refresh() {
    flushReadingChunk();
    persistProgress(snapshotProgress());
    const info = await send({ type: "GET_PAGE_INFO" });
    docActiveIdx = -1; // 换视频后重置段落高亮
    fromPublic = { subtitle: false, document: false, outline: false };
    subsFromCloud = false;
    pageReady = false;
    playerState = null;
    docVisibleSec = 0;
    lastParaVisibleSec = 0;
    pendingRestoreProgress = null;
    restoredProgressKey = null;
    hasPrevious = false;
    cloudUpdateInfo = null;
    interactedSinceRefresh = false;
    renderSyncBar();
    if (info?.ok) {
      lastInfo = info;
      el("reloadPage").style.display = "none";
      el("video").textContent = `${info.part} · ${info.title}`;
      el("status").textContent = "已识别";
      el("status").title = "";
      const r = await send({ type: "GET_SUBTITLES", bvid: info.bvid, cid: info.cid });
      if (r?.ok && r.subtitles?.length) {
        subs = r.subtitles;
        fromPublic.subtitle = !!r.fromPublic;
        subsFromCloud = !!r.fromCloud;
        qualityStatus = r.qualityStatus || "ready";
        suspects = Array.isArray(r.suspects) ? r.suspects : [];
        el("status").textContent = r.fromCloud ? "字幕就绪（云端）" : "字幕就绪";
      } else if (r?.ok) {
        subs = [];
        fromPublic.subtitle = false;
        qualityStatus = "ready";
        suspects = [];
        el("status").textContent = r.needLogin ? "字幕需登录" : "无字幕";
      } else {
        subs = [];
        fromPublic.subtitle = false;
        qualityStatus = "ready";
        suspects = [];
        el("status").textContent = r?.error || "获取字幕失败";
      }
      const d = await send({ type: "GET_DOCUMENT", bvid: info.bvid, cid: info.cid });
      docSegments = d?.ok && d.segments?.length ? d.segments : null;
      fromPublic.document = !!d?.fromPublic;
      docStale = !!d?.stale;
      docStaleIgnored = !!d?.staleIgnored;
      docUnconfirmed = !!d?.basedOnUnconfirmed;
      docManuallyEdited = !!d?.manuallyEdited;
      hasPrevious = !!d?.hasPrevious;
      corrections = d?.ok && Array.isArray(d.corrections) ? d.corrections : [];
      unresolved = d?.ok && Array.isArray(d.unresolved) ? d.unresolved.filter(isOpenUnresolved) : [];
      const o = await send({ type: "GET_OUTLINE", bvid: info.bvid, cid: info.cid });
      outlineNodes = o?.ok && o.nodes && !Array.isArray(o.nodes) && o.nodes.argument_structure ? o.nodes : null;
      fromPublic.outline = !!o?.fromPublic;
      outlineStale = !!o?.stale;
      outlineManuallyEdited = !!o?.manuallyEdited;
      if (o?.hasPrevious) hasPrevious = true;
      outlineEditing = false;
      outlineDraft = null;
      try {
        const g = await send({ type: "GET_GLOSSARY" });
        glossaryEntries = g?.ok && Array.isArray(g.entries) ? g.entries : [];
      } catch {
        glossaryEntries = [];
      }
      pageReady = true;
      const types = [];
      if (subs.length) types.push("subtitle");
      if (docSegments) types.push("document");
      if (outlineNodes) types.push("outline");
      const hit = !!(docSegments || outlineNodes || (subs.length && (fromPublic.subtitle || subsFromCloud)));
      const poKey = `keban_page_open:${info.bvid}:${info.cid}`;
      if (!sessionStorage.getItem(poKey)) {
        sessionStorage.setItem(poKey, "1");
        track("page_open", {
          bvid: info.bvid,
          cid: info.cid,
          payload: {
            series_id: info.seriesId || null,
            course_title: info.courseTitle || null,
            has_content: hit,
          },
        });
      }
      track(hit ? "page_hit" : "page_miss", {
        bvid: info.bvid,
        cid: info.cid,
        payload: {
          from_public: !!(fromPublic.subtitle || fromPublic.document || fromPublic.outline),
          types,
        },
      });
      flushEvents();
      pendingRestoreProgress = await fetchProgressWithDownlink(info);
    } else {
      el("status").textContent = info?.error || "未识别";
      el("status").title = info?.error || "";
      el("video").textContent = "未识别视频";
      el("reloadPage").style.display = "";
      subs = [];
      docSegments = null;
      outlineNodes = null;
      docStale = false;
      docStaleIgnored = false;
      outlineStale = false;
      docUnconfirmed = false;
      docManuallyEdited = false;
      outlineManuallyEdited = false;
      outlineEditing = false;
      outlineDraft = null;
      corrections = [];
      unresolved = [];
      qualityStatus = "ready";
      suspects = [];
      glossaryEntries = [];
    }
    if (authExpired) el("status").textContent = "登录已过期，请重新登录";
    render();
    updateSyncBadge();
    scheduleSyncStatusRefresh();
    if (pageReady && account.user && lastInfo) void checkCloudUpdate(lastInfo);
  }

  // ---------- 共用片段 ----------
  // 来源标记：explicit/老师明确表达 不显示；inferred/AI归纳 显示
  const SRC_MARKS = { inferred: "△ 推断" };
  const srcMark = (s) =>
    SRC_MARKS[s] ? ` <span style="font-size:10px;color:#9499a0;font-weight:400">${SRC_MARKS[s]}</span>` : "";
  // markdown 导出用纯文本来源标记
  const srcLabel = (s) => (s === "inferred" ? "（推断）" : "");

  // 由 paragraph_ids 反查精读文稿段落得到时间区间
  const timeOf = (ids) => {
    if (!ids?.length) return null;
    const list = (docSegments || []).filter((p) => ids.includes(p.paragraph_id));
    if (!list.length) return null;
    return { time: Math.min(...list.map((p) => p.start)), end: Math.max(...list.map((p) => p.end)) };
  };

  function suspectsHtml() {
    if (qualityStatus === "need_retranscribe") {
      return `<div class="quality-card danger">
        <div class="quality-title">字幕疑似缺失，待重新转写</div>
        <div class="quality-text">请下载音频后使用外部转写工具校对，再上传新的 SRT/VTT 整份替换当前字幕。</div>
        <div class="quality-actions"><button class="btn" data-dl-audio type="button">下载音频</button><button class="btn" data-upload-srt type="button">上传 SRT/VTT</button></div>
      </div>`;
    }
    if (qualityStatus !== "suspect" || !suspects.length) return "";
    const pending = suspects.filter((s) => !s.status || s.status === "pending").length;
    const rows = suspects
      .map((s) => {
        const actions =
          s.status === "ok"
            ? '<span class="corr-tag ok">没问题</span>'
            : s.status === "missing"
              ? '<span class="corr-tag unresolved">确实漏了</span>'
              : `<button class="watch" data-t="${s.start}" type="button">播放这段</button><button class="watch" data-suspect-ok="${s.id}" type="button">没问题</button><button class="watch" data-suspect-missing="${s.id}" type="button">确实漏了</button>`;
        return `<div class="quality-row"><span class="corr-time">${fmt(s.start)}–${fmt(s.end)}</span><span class="quality-gap">间隔 ${s.gap}s</span>${actions}</div>`;
      })
      .join("");
    return `<div class="quality-card">
      <div class="quality-title">发现 ${pending || suspects.length} 处疑似漏句，请听一下确认</div>
      ${rows}
      <div class="quality-note">不确认也可以直接生成文稿（将标记「基于未确认字幕」）</div>
    </div>`;
  }

  function subsHtml() {
    const hasSubs = subs.length > 0;
    const header = hasSubs
      ? `<div class="card-meta">共 ${subs.length} 条${fromPublic.subtitle ? " · 来源：公开版" : ""}</div>`
      : `<div class="empty">该视频无平台字幕</div>`;
    const lines = hasSubs
      ? subs
          .map(
            (s, i) =>
              `<div class="line${i === activeIdx ? " active" : ""}">
        <span class="time">${fmt(s.t)}</span><span class="text">${s.text}</span>
        <button class="watch" data-t="${s.t}" type="button">看点</button>
        <button class="watch" data-edit-sub="${i}" type="button">改字</button>
      </div>`,
          )
          .join("")
      : "";
    const tools = `
      <div class="gen-area" style="padding: 10px 0 4px">
        ${hasSubs ? '<button class="btn" id="exportSrt" type="button">导出 SRT</button>' : ""}
        <button class="btn" id="uploadSrt" type="button">${hasSubs ? "上传/替换字幕" : "上传 SRT/VTT"}</button>
        <button class="btn" id="dlVideo" type="button">下载音频</button>
      </div>
      <div class="sub-tip">字幕有缺失？下载音频 → 用转录工具（可人工校对）生成 SRT/VTT → 上传替换。替换后会清除已有纠错记录，文稿需重新生成。</div>
      <div id="dlLinks"></div>`;
    return hasSubs ? `${header}${suspectsHtml()}${lines}${tools}` : `${header}${tools}`;
  }

  const escHtml = (v) =>
    String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  function segTime(segmentId, fallbackTime) {
    if (Number.isFinite(fallbackTime)) return fallbackTime;
    const m = /^s(\d+)$/.exec(segmentId || "");
    if (!m) return null;
    const s = subs[Number(m[1]) - 1];
    return s ? s.t : null;
  }

  function seekVideoBtn(time) {
    if (!Number.isFinite(time)) return "";
    return `<button class="watch" data-seek-video="${time}" type="button">定位视频</button>`;
  }

  function correctionsHtml() {
    const active = corrections.filter((c) => c.origin !== "user" && (c.status === "applied" || c.status === "confirmed"));
    const unresolvedVisible = unresolved.filter(isOpenUnresolved);
    if (!active.length && !unresolvedVisible.length) return "";
    const pending = active.filter((c) => c.status === "applied").length;
    const corrItems = active.map((c) => {
      const confirmed = c.status === "confirmed";
      const t = segTime(c.segmentId, c.time);
      const source = c.origin === "glossary" ? "术语表" : "模型";
      return `<div class="corr-item">
        <div class="corr-line"><span class="corr-tag ${confirmed ? "ok" : "pending"}">${confirmed ? "已确认" : "待确认"}</span>${t !== null ? `<span class="corr-time">${fmt(t)}</span>` : ""}${seekVideoBtn(t)}<span class="corr-source">${source}</span></div>
        <div class="corr-text"><span class="corr-before">${escHtml(c.before)}</span> → <span class="corr-after">${escHtml(c.after)}</span></div>
        ${c.reason ? `<div class="corr-reason">${escHtml(c.reason)}</div>` : ""}
        <div class="corr-actions">${confirmed ? "" : `<button class="watch" data-confirm-corr="${c.id}" type="button">确认</button>`}<button class="watch" data-reject-corr="${c.id}" type="button">撤销</button></div>
      </div>`;
    });
    const unresolvedItems = unresolvedVisible.map((u) => {
      const t = segTime(u.source_segment_ids?.[0], u.time);
      return `<div class="corr-item">
        <div class="corr-line"><span class="corr-tag unresolved">待核实</span>${t !== null ? `<span class="corr-time">${fmt(t)}</span>` : ""}${seekVideoBtn(t)}</div>
        <div class="corr-text">${escHtml(u.original_text)}</div>
        ${u.reason ? `<div class="corr-reason">${escHtml(u.reason)}</div>` : ""}
        <div class="corr-actions"><button class="watch" data-edit-unresolved="${escHtml(u.uid)}" type="button">改字</button><button class="watch" data-resolve-unresolved="${escHtml(u.uid)}" type="button">已修改</button><button class="watch" data-dismiss-unresolved="${escHtml(u.uid)}" type="button">保留原样</button></div>
      </div>`;
    });
    return `<div class="corr-panel">
      <div class="corr-head">纠错与存疑${pending ? ` · ${pending} 条待确认` : ""}</div>
      ${corrItems.join("")}${unresolvedItems.join("")}
    </div>`;
  }

  function glossaryHtml() {
    if (!glossaryEntries.length) return "";
    const items = glossaryEntries
      .map((e) => {
        const confirmed = e.status === "confirmed";
        return `<div class="glossary-item">
          <div class="glossary-term">${escHtml(e.term)} <span class="corr-tag ${confirmed ? "ok" : "pending"}">${confirmed ? "已确认" : "待确认"}</span>${e.source === "course_public" ? ' <span class="corr-source">公共</span>' : ""}</div>
          ${e.aliases?.length ? `<div class="corr-reason">别名：${escHtml(e.aliases.join("、"))}</div>` : ""}
          ${e.explanation ? `<div class="corr-text">${escHtml(e.explanation)}</div>` : ""}
          <div class="corr-actions">${confirmed ? "" : `<button class="watch" data-confirm-glossary="${escHtml(e.id)}" type="button">确认</button>`}<button class="watch" data-edit-glossary="${escHtml(e.id)}" type="button">编辑</button><button class="watch" data-delete-glossary="${escHtml(e.id)}" type="button">删除</button></div>
        </div>`;
      })
      .join("");
    return `<div class="glossary-panel"><div class="glossary-head">本课术语表 · ${glossaryEntries.length} 条 <button class="watch" id="addGlossary" type="button">+ 添加</button> <button class="watch" id="refreshGlossary" type="button">刷新平台表</button></div>${items}</div>`;
  }

  function docSegmentsHtml() {
    if (!docSegments)
      return `
      <div class="gen-area">
        <div class="empty">该视频尚未生成精读文稿</div>
        <button class="btn" id="genContent" data-gen="all" type="button">生成精读文稿与核心纲要</button>
      </div>`;
    return `
      <div class="card-meta">AI 整理 · 点击「观看」定位 · 「展开」看全文${fromPublic.document ? " · 来源：公开版" : ""}${docStale && !docStaleIgnored ? ' <span class="stale-mark">待更新</span>' : ""}${docUnconfirmed ? ' <span class="stale-mark">基于未确认字幕</span>' : ""}${docManuallyEdited ? ' <span class="stale-mark">已手动修改</span>' : ""}
        <button class="btn" id="regenContent" data-gen="doc" type="button">重新生成文稿</button>
        ${hasPrevious ? '<button class="btn" id="restorePrevious" type="button">恢复上一版</button>' : ""}
        <button class="btn" id="exportDoc" type="button">导出 Markdown</button>
      </div>
      ${docStale && !docStaleIgnored ? `<div class="stale-hint"><span>现在的文稿是在字幕改动之前生成的</span><button class="watch" id="staleRegen" data-gen="doc" type="button">重新生成</button><button class="watch" id="ignoreDocStale" type="button">忽略</button></div>` : ""}
      ${correctionsHtml()}
      ${glossaryHtml()}
      ${docSegments
        .map((d, i) => {
          const open = docExpanded[i] === true;
          return `
        <div class="doc-line${open ? " expanded" : ""}${i === docActiveIdx ? " active" : ""}" data-doc-idx="${i}">
          <div class="doc-title">${d.title} <button class="watch" data-dt="${d.start}" type="button">观看</button> <button class="watch" data-doc-toggle="${i}" type="button">${open ? "收起" : "展开"}</button> <button class="watch" data-edit-doc="${i}" type="button">编辑</button></div>
          <div class="card-meta">${fmt(d.start)}–${fmt(d.end)}</div>
          <div class="card-body doc-body">${d.body || d.content}</div>
        </div>`;
        })
        .join("")}`;
  }

  function exportMarkdown() {
    if (!docSegments) return;
    const info = lastInfo || {};
    const lines = [
      `# ${info.part || "精读文稿"}`,
      ``,
      `> 课程：${info.title || ""}`,
      `> 导出时间：${new Date().toLocaleString()}`,
      ``,
    ];
    docSegments.forEach((d) => {
      lines.push(`## ${d.title}  \`(${fmt(d.start)}–${fmt(d.end)})\``);
      lines.push("");
      (d.body || d.content).split("\n").forEach((p) => p.trim() && lines.push(p.trim()));
      lines.push("");
    });
    const md = lines.join("\n");
    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${(info.part || "keban-doc").replace(/[\\/:*?"<>|]/g, "_")}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  }

  function exportOutlineMarkdown() {
    if (!outlineNodes) return;
    const info = lastInfo || {};
    const lines = [
      `# ${info.part || "核心纲要"}`,
      ``,
      `> 课程：${info.title || ""}`,
      `> 导出时间：${new Date().toLocaleString()}`,
      ``,
    ];
    const timeRange = (ids) => {
      const t = timeOf(ids);
      return t ? ` \`(${fmt(t.time)}–${fmt(t.end)})\`` : "";
    };
    const s = outlineNodes;
    if (s.one_sentence_summary) {
      lines.push("## 一句话概括", "", s.one_sentence_summary, "");
    }
    if (s.core_questions?.length) {
      lines.push("## 核心问题", "");
      s.core_questions.forEach((q) => {
        lines.push(
          `- ${q.importance === "primary" ? "**[核心]** " : ""}${q.question}${timeRange(q.paragraph_ids)}${srcLabel(q.source_type)}`,
        );
      });
      lines.push("");
    }
    if (s.argument_structure?.nodes?.length) {
      lines.push("## 论证结构", "");
      if (s.argument_structure.description) {
        lines.push(`> ${s.argument_structure.description}`, "");
      }
      s.argument_structure.nodes.forEach((n, i) => {
        lines.push(
          `### ${i + 1}. ${n.title}${NODE_TYPE_LABELS[n.node_type] ? ` [${NODE_TYPE_LABELS[n.node_type]}]` : ""}${timeRange(n.paragraph_ids)}${srcLabel(n.source_type)}`,
        );
        if (n.content) {
          lines.push("");
          n.content.split("\n").forEach((p) => p.trim() && lines.push(p.trim()));
        }
        lines.push("");
      });
    }
    if (s.key_concepts?.length) {
      lines.push("## 关键概念", "");
      s.key_concepts.forEach((k) => {
        lines.push(`- **${k.name}**${timeRange(k.paragraph_ids)}`);
        const parts = [];
        if (k.explanation) parts.push(k.explanation);
        if (k.distinction) parts.push(`辨析：${k.distinction}`);
        parts.forEach((p) => p.split("\n").forEach((l) => l.trim() && lines.push(`  ${l.trim()}`)));
        lines.push("");
      });
    }
    if (s.key_judgments?.length) {
      lines.push("## 关键判断", "");
      s.key_judgments.forEach((j) => {
        lines.push(`- ${j.content}${timeRange(j.paragraph_ids)}${srcLabel(j.source_type)}`);
      });
      lines.push("");
    }
    if (s.misunderstanding_points?.length) {
      lines.push("## 易误解点", "");
      s.misunderstanding_points.forEach((m) => {
        lines.push(`- **${m.description}**${timeRange(m.paragraph_ids)}`);
        if (m.clarification) lines.push(`  澄清：${m.clarification}`);
        lines.push("");
      });
    }
    const md = lines.join("\n");
    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${(info.part || "keban-outline").replace(/[\\/:*?"<>|]/g, "_")}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  }

  // 优先用字幕自身的 end；缺失时取下一条起始（最后一条 +5s）
  function exportSrt() {
    if (!subs.length) return;
    const info = lastInfo || {};
    const srtTime = (sec) => {
      const totalMs = Math.round(Number(sec) * 1000);
      const h = Math.floor(totalMs / 3600000);
      const m = Math.floor((totalMs % 3600000) / 60000);
      const s = Math.floor((totalMs % 60000) / 1000);
      const ms = totalMs % 1000;
      return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
    };
    const blocks = subs.map((x, i) => {
      const fallback = i + 1 < subs.length ? subs[i + 1].t : x.t + 5;
      const end = Number.isFinite(x.end) && x.end > x.t ? x.end : fallback;
      return `${i + 1}\n${srtTime(x.t)} --> ${srtTime(end)}\n${x.text}`;
    });
    const blob = new Blob([blocks.join("\n\n") + "\n"], { type: "application/x-subrip;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${(info.part || "keban-srt").replace(/[\\/:*?"<>|]/g, "_")}.srt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  }

  function outlineItemHtml(item) {
    return `
      <div class="doc-line">
        <div class="doc-title">${item.title}${item.badge ? ` <span style="font-size:10px;color:#9499a0;font-weight:400">${item.badge}</span>` : ""}${srcMark(item.source)}</div>
        ${item.content ? `<div class="card-body">${item.content}</div>` : ""}
        ${item.time !== null ? `<div class="card-meta">${fmt(item.time)}–${fmt(item.end || item.time)} <button class="watch" data-t="${item.time}" type="button">观看</button></div>` : ""}
      </div>`;
  }

  // 新格式核心纲要（结构化）：一句话概括 + 分节渲染，时间由 paragraph_ids 反查精读文稿段落
  const NODE_TYPE_LABELS = {
    question: "设问",
    background: "背景",
    concept: "概念",
    argument: "论证",
    evidence: "论据",
    example: "案例",
    analysis: "分析",
    transition: "转折",
    conclusion: "结论",
    other: "其他",
  };

  function outlineStructuredHtml(s) {
    const mk = (title, content, ids, badge, source) => {
      const t = timeOf(ids);
      return { title, content, badge, source, time: t ? t.time : null, end: t ? t.end : null };
    };
    const sections = [];
    if (s.core_questions?.length)
      sections.push([
        "核心问题",
        s.core_questions.map((q) =>
          mk(q.question, "", q.paragraph_ids, q.importance === "primary" ? "核心" : "次要", q.source_type),
        ),
      ]);
    if (s.argument_structure?.nodes?.length)
      sections.push([
        "论证结构",
        s.argument_structure.nodes.map((n) =>
          mk(n.title, n.content, n.paragraph_ids, NODE_TYPE_LABELS[n.node_type] || "", n.source_type),
        ),
      ]);
    if (s.key_concepts?.length)
      sections.push([
        "关键概念",
        s.key_concepts.map((k) =>
          mk(k.name, k.explanation + (k.distinction ? "\n" + k.distinction : ""), k.paragraph_ids, "", "explicit"),
        ),
      ]);
    if (s.key_judgments?.length)
      sections.push(["关键判断", s.key_judgments.map((j) => mk(j.content, "", j.paragraph_ids, "", j.source_type))]);
    if (s.misunderstanding_points?.length)
      sections.push([
        "易误解点",
        s.misunderstanding_points.map((m) => mk(m.description, m.clarification, m.paragraph_ids, "", "explicit")),
      ]);
    const summary = s.one_sentence_summary
      ? `<div class="doc-line"><div class="doc-title">一句话概括</div><div class="card-body">${s.one_sentence_summary}</div></div>`
      : "";
    return (
      summary +
      sections
        .map(([label, items]) => `<div class="chapter-title">${label}</div>${items.map(outlineItemHtml).join("")}`)
        .join("")
    );
  }

  function outlineList(draft, key) {
    return key === "argument_nodes" ? draft.argument_structure?.nodes || [] : draft[key] || [];
  }

  function setOutlineList(draft, key, arr) {
    if (key === "argument_nodes") {
      draft.argument_structure = { ...(draft.argument_structure || {}), nodes: arr };
    } else {
      draft[key] = arr;
    }
  }

  function outlineBlankItem(key) {
    if (key === "core_questions")
      return { question_id: "", question: "新问题", importance: "secondary", source_type: "inferred", paragraph_ids: [] };
    if (key === "argument_nodes")
      return {
        node_id: "",
        title: "新节点",
        content: "",
        node_type: "other",
        source_type: "inferred",
        relation_to_previous: "sequence",
        paragraph_ids: [],
      };
    if (key === "key_concepts")
      return { concept_id: "", name: "新概念", explanation: "", distinction: "", paragraph_ids: [] };
    if (key === "key_judgments") return { judgment_id: "", content: "新判断", source_type: "inferred", paragraph_ids: [] };
    return { description: "新易误解点", clarification: "", paragraph_ids: [] };
  }

  function outlineTextInput(listKey, idx, prop, value, placeholder = "", multiline = false) {
    const attrs = `data-o-list="${listKey}" data-o-idx="${idx}" data-o-prop="${prop}"`;
    if (multiline) {
      return `<textarea class="outline-input" ${attrs} rows="2" placeholder="${escHtml(placeholder)}">${escHtml(value)}</textarea>`;
    }
    return `<input class="outline-input" ${attrs} value="${escHtml(value)}" placeholder="${escHtml(placeholder)}">`;
  }

  function outlineSourceSelect(listKey, idx, prop, value) {
    return `<select class="outline-select" data-o-list="${listKey}" data-o-idx="${idx}" data-o-prop="${prop}">
      <option value="explicit"${value !== "inferred" ? " selected" : ""}>老师明确表达</option>
      <option value="inferred"${value === "inferred" ? " selected" : ""}>AI 归纳</option>
    </select>`;
  }

  function outlineEditListHtml(draft, key, label, renderItem) {
    const arr = outlineList(draft, key);
    return `<div class="outline-edit-section">
      <div class="outline-edit-title">${label}</div>
      ${arr.map((item, i) => `<div class="outline-edit-item">${renderItem(item || {}, i)}<div class="outline-edit-row"><button class="watch" data-o-del="${key}:${i}" type="button">删除</button></div></div>`).join("")}
      <button class="btn" data-o-add="${key}" type="button">+ 添加</button>
    </div>`;
  }

  function outlineEditHtml(d) {
    const pos = d.course_position || {};
    const sections = [
      `<div class="outline-edit-section"><div class="outline-edit-title">一句话概括</div><textarea class="outline-input" data-o-field="summary" rows="2">${escHtml(d.one_sentence_summary || "")}</textarea></div>`,
      `<div class="outline-edit-section"><div class="outline-edit-title">课程位置</div><input class="outline-input" data-o-pos="description" value="${escHtml(pos.description === "unknown" ? "" : pos.description || "")}"></div>`,
      outlineEditListHtml(d, "core_questions", "核心问题", (item, i) => {
        return `${outlineTextInput("core_questions", i, "question", item.question || "")}
          <div class="outline-edit-row">${outlineSourceSelect("core_questions", i, "source_type", item.source_type)}</div>`;
      }),
      outlineEditListHtml(d, "argument_nodes", "论证结构", (item, i) => {
        return `${outlineTextInput("argument_nodes", i, "title", item.title || "")}
          ${outlineTextInput("argument_nodes", i, "content", item.content || "", "", true)}
          <div class="outline-edit-row">${outlineSourceSelect("argument_nodes", i, "source_type", item.source_type)}</div>`;
      }),
      outlineEditListHtml(d, "key_concepts", "关键概念", (item, i) => {
        return `${outlineTextInput("key_concepts", i, "name", item.name || "")}
          ${outlineTextInput("key_concepts", i, "explanation", item.explanation || "", "解释", true)}
          ${outlineTextInput("key_concepts", i, "distinction", item.distinction || "", "辨析", true)}`;
      }),
      outlineEditListHtml(d, "key_judgments", "关键判断", (item, i) => {
        return `${outlineTextInput("key_judgments", i, "content", item.content || "")}
          <div class="outline-edit-row">${outlineSourceSelect("key_judgments", i, "source_type", item.source_type)}</div>`;
      }),
      outlineEditListHtml(d, "misunderstanding_points", "易误解点", (item, i) => {
        return `${outlineTextInput("misunderstanding_points", i, "description", item.description || "")}
          ${outlineTextInput("misunderstanding_points", i, "clarification", item.clarification || "", "澄清", true)}`;
      }),
    ];
    return sections.join("");
  }

  function syncOutlineDraftFromDom() {
    if (!outlineDraft) return;
    const summary = document.querySelector('[data-o-field="summary"]');
    if (summary) outlineDraft.one_sentence_summary = summary.value;
    const pos = document.querySelector('[data-o-pos="description"]');
    if (pos) {
      outlineDraft.course_position = {
        ...(outlineDraft.course_position || {}),
        description: pos.value.trim() || "unknown",
      };
    }
    document.querySelectorAll("[data-o-list][data-o-idx][data-o-prop]").forEach((input) => {
      const listKey = input.dataset.oList;
      const idx = Number(input.dataset.oIdx);
      const prop = input.dataset.oProp;
      const arr = outlineList(outlineDraft, listKey);
      if (!arr[idx]) return;
      arr[idx][prop] = input.value;
    });
  }

  function outlineHtml() {
    if (!outlineNodes)
      return `
      <div class="gen-area">
        <div class="empty">该视频尚未生成核心纲要</div>
        <button class="btn" id="genContent" data-gen="${docSegments ? "outline" : "all"}" type="button">${docSegments ? "生成核心纲要" : "生成精读文稿与核心纲要"}</button>
      </div>`;
    if (outlineEditing && outlineDraft) {
      return `
      <div class="card-meta">编辑核心纲要（文本 / 来源标记 / 增删条目）
        <button class="btn" id="saveOutline" type="button">保存纲要</button>
        <button class="btn" id="cancelOutline" type="button">取消</button>
      </div>
      ${outlineEditHtml(outlineDraft)}`;
    }
    return `
      <div class="card-meta">AI 提炼 · 点击「观看」定位${fromPublic.outline ? " · 来源：公开版" : ""}${outlineStale ? ' <span class="stale-mark">待更新</span>' : ""}${outlineManuallyEdited ? ' <span class="stale-mark">已手动修改</span>' : ""} <button class="btn" id="editOutline" type="button">编辑</button> <button class="btn" id="regenContent" data-gen="outline" type="button">重新生成纲要</button> ${hasPrevious ? '<button class="btn" id="restorePrevious" type="button">恢复上一版</button>' : ""} <button class="btn" id="exportOutline" type="button">导出 Markdown</button></div>
      ${outlineStructuredHtml(outlineNodes)}`;
  }

  // 内容不足 3 行（无截断）的段落不显示展开/收起按钮
  function fitExpandButtons() {
    document.querySelectorAll(".doc-line").forEach((line) => {
      const body = line.querySelector(".doc-body");
      const btn = line.querySelector("[data-doc-toggle]");
      if (!body || !btn) return;
      const wasExpanded = line.classList.contains("expanded");
      if (wasExpanded) line.classList.remove("expanded"); // 测量截断态
      const overflows = body.scrollHeight > body.clientHeight + 1;
      if (wasExpanded) line.classList.add("expanded");
      if (!overflows) btn.style.display = "none";
    });
  }

  // ---------- 渲染 ----------
  function render() {
    const body = el("body");
    const selBar = el("docSelBar");
    if (selBar) selBar.style.display = "none";
    el("modeBar").style.display = layout === "C" ? "flex" : "none";
    el("tabBar").style.display = layout === "A" ? "flex" : "none";
    el("layoutSwitch").textContent = layout === "C" ? "⇄ 内容" : "⇄ 学习";
    if (layout === "C") {
      if (cMode === "follow") {
        body.innerHTML = `
          <div class="card" id="docCard">${
            docSegments
              ? `<div class="card-head">精读文稿</div>${docSegmentsHtml()}`
              : `
            <div class="card-head">精读文稿 <button class="btn" id="genContent" type="button">生成</button></div>
            <div class="card-meta">由 AI 从字幕整理 · 点击「观看」定位</div>
            <div class="card-body">点击「生成」整理当前视频的授课实录，并同时生成核心纲要。</div>`
          }
          </div>
          <div id="subs">${subsHtml()}</div>`;
      } else {
        body.innerHTML = `<div class="card"><div class="card-head">核心纲要</div>${outlineHtml()}</div>`;
      }
    } else {
      const contents = {
        sub: subsHtml(),
        doc: `<div class="card"><div class="card-head">精读文稿</div>${docSegmentsHtml()}</div>`,
        outline: `<div class="card"><div class="card-head">核心纲要</div>${outlineHtml()}</div>`,
      };
      body.innerHTML = contents[aTab];
    }
    // tab 激活态
    document.querySelectorAll("#tabBar .tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === aTab));
    document.querySelectorAll("#modeBar .tab").forEach((t) => t.classList.toggle("active", t.dataset.mode === cMode));
    fitExpandButtons();
    applyPendingProgress();
  }

  // ---------- 云端：登录 + 上传（ADR 0007） ----------
  async function saveAccount(resp) {
    if (resp?.data?.token) {
      await chrome.storage.local.set({ keban_token: resp.data.token, keban_user: resp.data.user });
      account.user = resp.data.user;
      authExpired = false;
    }
  }

  async function initAccount() {
    const { keban_token, keban_user, keban_auth_expired } = await chrome.storage.local.get([
      "keban_token",
      "keban_user",
      "keban_auth_expired",
    ]);
    authExpired = !!keban_auth_expired && !keban_token;
    if (keban_auth_expired) await chrome.storage.local.remove("keban_auth_expired");
    if (!keban_token) {
      account.user = null;
      return;
    }
    account.user = keban_user || { email: "已登录" };
    try {
      const r = await cloudApi("GET", "/auth/me", null, true);
      if (r?.ok && r.status === 401) {
        await chrome.storage.local.remove(["keban_token", "keban_user"]);
        account.user = null;
        authExpired = true;
      }
    } catch {
      /* 离线时保留本地登录态 */
    }
  }

  function renderAccMode() {
    el("accPasswordField").style.display = accMode === "password" ? "block" : "none";
    el("accCodeField").style.display = accMode === "code" ? "block" : "none";
    el("accSubmit").textContent = "登录";
    document.querySelectorAll("#accountCard .acc-tab").forEach((t) => {
      t.classList.toggle("active", t.dataset.acctab === accMode);
    });
    el("accHint").textContent = "";
  }

  function setSendBtn() {
    const btn = el("accSendCode");
    btn.disabled = accCountdown > 0;
    btn.textContent = accCountdown > 0 ? `${accCountdown}s` : "获取验证码";
  }

  function startAccCountdown(sec) {
    accCountdown = sec;
    setSendBtn();
    clearInterval(accTimer);
    accTimer = setInterval(() => {
      accCountdown -= 1;
      setSendBtn();
      if (accCountdown <= 0) clearInterval(accTimer);
    }, 1000);
  }

  async function sendLoginCode() {
    const email = el("accEmail").value.trim();
    if (!email) return (el("accHint").textContent = "请先填写邮箱");
    el("accHint").textContent = "";
    const btn = el("accSendCode");
    btn.disabled = true;
    try {
      const r = await cloudApi("POST", "/auth/send_code", { email, purpose: "login" });
      if (!r?.ok) throw new Error(r?.error || "请求失败");
      if (r.status !== 200) throw new Error(r.data?.message || r.data?.detail || "发送失败");
      startAccCountdown(60);
    } catch (e) {
      el("accHint").textContent = e.message;
      setSendBtn();
    }
  }

  async function submitAccount() {
    const email = el("accEmail").value.trim();
    if (!email) return (el("accHint").textContent = "请填写邮箱");
    let path, body;
    if (accMode === "code") {
      const code = el("accCode").value.trim();
      if (!code) return (el("accHint").textContent = "请填写验证码");
      path = "/auth/login_code";
      body = { email, code };
    } else {
      const password = el("accPassword").value;
      if (!password) return (el("accHint").textContent = "请填写密码");
      path = "/auth/login";
      body = { email, password };
    }
    el("accHint").textContent = "";
    const submit = el("accSubmit");
    submit.disabled = true;
    const orig = submit.textContent;
    submit.textContent = "处理中…";
    try {
      const r = await cloudApi("POST", path, body);
      if (!r?.ok) throw new Error(r?.error || "请求失败");
      if (r.status !== 200) throw new Error(r.data?.message || r.data?.detail || "失败");
      await saveAccount(r);
      el("accountCard").style.display = "none";
      el("accHint").textContent = "";
      el("accPassword").value = "";
      el("accCode").value = "";
      renderAccount();
      await maybeAskMerge();
      await refresh();
    } catch (e) {
      el("accHint").textContent = e.message;
    } finally {
      submit.disabled = false;
      submit.textContent = orig;
    }
  }

  function renderAccount() {
    const btn = el("accountBtn");
    btn.textContent = account.user ? "账户" : "登录";
    el("accLoginForm").style.display = account.user ? "none" : "block";
    el("accPanel").style.display = account.user ? "block" : "none";
    el("accUserEmail").textContent = account.user ? account.user.email || "" : "";
    if (!account.user) {
      el("accPassword").value = "";
      renderAccMode();
    }
    chrome.storage.local.get("keban_auto_sync").then(({ keban_auto_sync }) => {
      el("autoSyncToggle").checked = keban_auto_sync !== false;
      updateAutoSyncNote();
    });
    render();
    refreshSyncStatus();
  }

  function askMerge(count) {
    return new Promise((resolve) => {
      mergeResolve = resolve;
      el("mergeCount").textContent = String(count);
      el("mergeMask").style.display = "flex";
    });
  }

  async function maybeAskMerge() {
    if (!account.user) return;
    const { keban_anon_prompt_done } = await chrome.storage.local.get("keban_anon_prompt_done");
    if (keban_anon_prompt_done) return;
    const r = await sendToBilibiliTab({ type: "GET_ANON_CONTENT" });
    if (!r?.ok || !r.count) return;
    const choice = await askMerge(r.count);
    if (choice === "decline") {
      await chrome.storage.local.set({ keban_anon_prompt_done: true });
      return;
    }
    const m = await sendToBilibiliTab({ type: "MERGE_ANON_CONTENT" });
    if (m?.ok) {
      await chrome.storage.local.set({ keban_anon_prompt_done: true });
      el("status").textContent = `已并入 ${m.count} 集，正在同步…`;
    } else {
      el("status").textContent = (m && m.error) || "并入失败";
    }
  }

  function pendingSyncKeys() {
    return syncState.hasTab
      ? Array.from(new Set([...syncState.pendingKeys, ...syncState.failedKeys]))
      : Array.from(new Set([...syncState.dirty, ...Object.keys(syncState.failed)]));
  }

  async function handleLogoutClick() {
    if (!account.user) return;
    await refreshSyncStatus();
    const pending = pendingSyncKeys();
    if (!pending.length) return logoutAndClear();
    el("logoutTitle").textContent = `还有 ${pending.length} 集未同步`;
    el("logoutText").textContent =
      "退出登录默认会清掉本机的课程内容，只保留 API Key 等设置。\n\n选择「传完再退」会先上传未同步内容；选择「仍然退出、保留本机内容」会保留本机数据，换账号登录后不会看到或上传这些内容。";
    el("logoutMask").style.display = "flex";
  }

  async function logoutAfterSync() {
    const keys = pendingSyncKeys();
    if (!keys.length) return logoutAndClear();
    el("status").textContent = "正在上传未同步内容…";
    const r = await sendToBilibiliTab({ type: "SYNC_KEYS", keys });
    if (r?.ok && !r.failed) return logoutAndClear();
    el("status").textContent = r?.unauthorized
      ? "登录已过期，请重新登录"
      : `仍有 ${r?.failed || keys.length} 集未同步，已取消退出`;
    await refreshSyncStatus();
  }

  async function logoutAndKeep() {
    explicitLogout = true;
    setTimeout(() => {
      explicitLogout = false;
    }, 1500);
    await chrome.storage.local.remove(["keban_token", "keban_user", "keban_auth_expired"]);
    account.user = null;
    authExpired = false;
    el("accountCard").style.display = "none";
    lastInfo = null;
    renderAccount();
    await refresh();
    el("status").textContent = "已退出登录，本机内容已保留";
  }

  async function logoutAndClear() {
    explicitLogout = true;
    setTimeout(() => {
      explicitLogout = false;
    }, 1500);
    const r = await sendToBilibiliTab({ type: "CLEAR_LOCAL_CONTENT" });
    await chrome.storage.local.remove([
      "keban_token",
      "keban_user",
      "keban_auth_expired",
      "keban_dirty",
      "keban_sync_failed",
      "keban_synced_user",
      "keban_synced_users",
      "keban_clear_pending",
    ]);
    if (!r?.ok) await chrome.storage.local.set({ keban_clear_pending: true });
    account.user = null;
    authExpired = false;
    el("accountCard").style.display = "none";
    lastInfo = null;
    subs = [];
    docSegments = null;
    outlineNodes = null;
    corrections = [];
    unresolved = [];
    glossaryEntries = [];
    docStale = false;
    docStaleIgnored = false;
    outlineStale = false;
    hasPrevious = false;
    renderAccount();
    await refresh();
    el("status").textContent = "已退出登录，本机课程内容已清除";
  }

  // 全量同步：把本地缓存的所有视频内容一次性上传（批量场景直接覆盖云端版本）
  async function syncAllToCloud() {
    if (!account.user) return (el("status").textContent = "请先登录");
    if (syncing) return;
    syncing = true;
    const btn = el("syncAll");
    btn.disabled = true;
    try {
      const r = await sendToBilibiliTab({ type: "GET_LOCAL_CONTENTS" });
      if (!r?.ok) return (el("status").textContent = r?.error || "读取本地数据失败");
      const keys = Object.keys(r.videos || {});
      if (!keys.length) return (el("status").textContent = "本地没有可同步的内容");
      let info = null;
      try {
        const r0 = await send({ type: "GET_PAGE_INFO" });
        if (r0?.ok) info = r0;
      } catch {
        /* 非视频页忽略 */
      }
      const episodes = info?.episodes || [];
      if (info?.seriesId && info.courseTitle) {
        try {
          await cloudApi("POST", "/keban/series/sync", {
            bvid: info.bvid,
            series_id: info.seriesId,
            course_title: info.courseTitle,
            author: info.author || null,
            cover_url: info.cover || null,
            pages: (info.pages || []).map((x) => ({
              cid: String(x.cid),
              page: x.page,
              title: x.part,
              order: window.kebanBili.pageOrder(info, x.cid),
              cover_url: info.cover || null,
            })),
            episodes,
          });
        } catch {
          /* 归课元数据上报失败不阻塞同步 */
        }
      }
      let ok = 0;
      let fail = 0;
      let conflict = 0;
      let unauthorized = false;
      for (const [i, key] of keys.entries()) {
        const [bvid, cid] = key.split(":");
        if (!bvid || !cid || bvid === "undefined" || cid === "undefined") continue;
        const rec = r.videos[key];
        const contents = {};
        if (rec.subtitle?.items?.length)
          contents.subtitle = { items: rec.subtitle.items, source: rec.subtitle.source || "platform_ai" };
        if (rec.document?.segments?.length)
          contents.document = { segments: rec.document.segments, meta: rec.document.meta || {} };
        if (rec.outline?.nodes && !Array.isArray(rec.outline.nodes)) contents.outline = rec.outline.nodes;
        if (!Object.keys(contents).length) continue;
        const title = rec.subtitle?.title || rec.document?.title || rec.outline?.title || null;
        const sameBvid = info && info.bvid === bvid;
        const ep = window.kebanBili.episodeFor(info, bvid, cid);
        const pg = sameBvid ? (info.pages || []).find((x) => String(x.cid) === String(cid)) : null;
        const page = sameBvid ? pg?.page || (String(info.cid) === String(cid) ? info.page : null) : (ep?.page ?? null);
        const series_id = ep ? info.seriesId : sameBvid ? info.seriesId || null : null;
        const course_title = ep ? info.courseTitle : sameBvid ? info.courseTitle || null : null;
        const sort_order = ep
          ? (ep.order ?? null)
          : sameBvid && String(info.cid) === String(cid)
            ? (info.sortOrder ?? null)
            : null;
        const cover_url = sameBvid || ep ? info.cover || null : null;
        btn.textContent = `正在同步 ${i + 1}/${keys.length}…`;
        el("status").textContent = `正在同步 ${i + 1}/${keys.length}…`;
        const version =
          Math.max(rec.subtitle?.version || 0, rec.document?.version || 0, rec.outline?.version || 0) || Date.now();
        const res = await cloudApi("POST", `/keban/videos/${bvid}/${cid}`, {
          version,
          title,
          page,
          series_id,
          course_title,
          sort_order,
          cover_url,
          contents,
        });
        if (res?.ok && res.status === 200) {
          ok++;
          await markSyncSuccess([key]);
        } else if (res?.ok && res.status === 409) {
          fail++;
          conflict++;
          await clearSyncFailed(key);
        } else if (res?.ok && res.status === 401) {
          fail++;
          unauthorized = true;
          await chrome.storage.local.remove(["keban_token", "keban_user"]);
          await chrome.storage.local.set({ keban_auth_expired: true });
          break;
        } else {
          fail++;
          await markSyncFailed(key, res?.error || `同步失败（${res?.status || "网络错误"}）`);
        }
      }
      if (!unauthorized) {
        const progressMap = r.progress || {};
        for (const [key, pg] of Object.entries(progressMap)) {
          if (!pg?.paragraph_id) continue;
          const [bvid, cid] = key.split(":");
          if (!bvid || !cid || bvid === "undefined" || cid === "undefined") continue;
          await cloudApi("POST", `/keban/videos/${bvid}/${cid}/progress`, {
            paragraph_id: pg.paragraph_id,
            at: pg.at,
          });
        }
      }
      if (unauthorized) {
        el("status").textContent = "登录已过期，请重新登录";
      } else {
        let msg = `同步完成：成功 ${ok} 集`;
        if (fail) msg += `，失败 ${fail} 集`;
        if (conflict) msg += `（${conflict} 集云端也有更新，请打开那一集选择用云端的）`;
        el("status").textContent = msg;
      }
    } finally {
      syncing = false;
      btn.disabled = false;
      btn.textContent = "同步全部本地内容到云端";
      await refreshSyncStatus();
    }
  }

  // ---------- 动作 ----------
  let busy = false; // 生成期间防重复点击
  let syncing = false; // 全量同步期间防重复点击

  function openConfirm({ title, text, okText = "确认", onOk }) {
    el("srtConfirmTitle").textContent = title;
    el("srtConfirmText").textContent = text;
    el("srtConfirmOk").textContent = okText;
    confirmAction = onOk;
    el("srtConfirm").style.display = "flex";
  }

  function closeConfirm() {
    confirmAction = null;
    el("srtConfirm").style.display = "none";
  }

  function applyDocResult(r) {
    if (Array.isArray(r.subtitles)) subs = r.subtitles;
    docSegments = r.segments;
    corrections = Array.isArray(r.corrections) ? r.corrections : [];
    unresolved = Array.isArray(r.unresolved) ? r.unresolved.filter(isOpenUnresolved) : [];
    if (Array.isArray(r.glossary)) glossaryEntries = r.glossary;
    docStale = false;
    docStaleIgnored = false;
    docUnconfirmed = !!r.basedOnUnconfirmed;
    docManuallyEdited = false;
    fromPublic.subtitle = false;
    fromPublic.document = false;
    hasPrevious = !!r.hasPrevious;
  }

  // D8：首次生成依次走完两步（文稿先落库可读，再生成纲要；纲要失败保留文稿）
  async function generateAll() {
    if (busy) return;
    if (docSegments) return generateDocument();
    busy = true;
    el("status").textContent = "正在生成精读文稿（AI 整理中）…";
    try {
      const r = await send({ type: "GENERATE_DOCUMENT" });
      if (!(r?.ok && r.segments?.length)) {
        el("status").textContent = (r && r.error) || "生成失败";
        return;
      }
      applyDocResult(r);
      render();
    } finally {
      busy = false;
    }
    await runOutlineGeneration({ snapshot: false });
  }

  async function generateDocument() {
    if (busy) return;
    if (docManuallyEdited && docSegments) {
      openConfirm({
        title: "覆盖手动修改",
        text: "重新生成将覆盖你手动修改的精读文稿，是否继续？",
        okText: "继续生成",
        onOk: () => runDocumentGeneration(),
      });
      return;
    }
    return runDocumentGeneration();
  }

  async function runDocumentGeneration() {
    if (busy) return;
    busy = true;
    el("status").textContent = "正在生成精读文稿（AI 整理中）…";
    try {
      const r = await send({ type: "GENERATE_DOCUMENT" });
      if (r?.ok && r.segments?.length) {
        applyDocResult(r);
        if (outlineNodes) outlineStale = true;
        el("status").textContent = outlineNodes ? "精读文稿已更新，核心纲要待更新" : "精读文稿已生成";
      } else {
        el("status").textContent = (r && r.error) || "生成失败";
      }
    } finally {
      busy = false;
      render();
    }
  }

  async function generateOutline() {
    if (busy) return;
    if (!docSegments) {
      el("status").textContent = "需先生成精读文稿";
      return;
    }
    if (outlineManuallyEdited && outlineNodes) {
      openConfirm({
        title: "覆盖手动修改",
        text: "重新生成纲要将覆盖你手动修改的核心纲要，是否继续？",
        okText: "继续生成",
        onOk: () => runOutlineGeneration(),
      });
      return;
    }
    return runOutlineGeneration();
  }

  async function runOutlineGeneration({ snapshot = true } = {}) {
    if (busy) return;
    busy = true;
    el("status").textContent = "正在生成核心纲要（AI 提炼中）…";
    render();
    try {
      const r = await send({ type: "GENERATE_OUTLINE", snapshot });
      if (r?.ok && r.nodes && !Array.isArray(r.nodes)) {
        outlineNodes = r.nodes;
        outlineStale = false;
        outlineManuallyEdited = false;
        outlineEditing = false;
        outlineDraft = null;
        fromPublic.outline = false;
        hasPrevious = !!r.hasPrevious;
        el("status").textContent = "核心纲要已生成";
      } else {
        el("status").textContent = `核心纲要生成失败：${(r && r.error) || "未知错误"}（文稿保留，可重试）`;
      }
    } finally {
      busy = false;
      render();
    }
  }

  function restorePreviousFlow() {
    openConfirm({
      title: "恢复上一版",
      text: "用上一版整组替换当前的精读文稿与核心纲要？",
      okText: "恢复",
      onOk: async () => {
        const r = await send({ type: "RESTORE_PREVIOUS" });
        if (r?.ok) {
          await refresh();
          el("status").textContent = "已恢复上一版";
        } else {
          el("status").textContent = (r && r.error) || "恢复失败";
        }
      },
    });
  }

  async function confirmCorrection(id) {
    const r = await send({ type: "CONFIRM_CORRECTION", id });
    if (r?.ok) {
      corrections = corrections.map((c) => (c.id === Number(id) || String(c.id) === String(id) ? { ...c, status: "confirmed" } : c));
      if (Array.isArray(r.glossary)) glossaryEntries = r.glossary;
      el("status").textContent = "已确认纠错";
      render();
    } else {
      el("status").textContent = (r && r.error) || "确认失败";
    }
  }
  async function rejectCorrection(id) {
    const r = await send({ type: "REJECT_CORRECTION", id });
    if (r?.ok) {
      if (Array.isArray(r.subtitles)) subs = r.subtitles;
      if (Array.isArray(r.corrections)) corrections = r.corrections;
      if (Array.isArray(r.glossary)) glossaryEntries = r.glossary;
      docStale = !!docSegments;
      docStaleIgnored = false;
      el("status").textContent = docStale ? "已撤销纠错，文稿待重新生成" : "已撤销纠错";
      render();
    } else {
      el("status").textContent = (r && r.error) || "撤销失败";
    }
  }
  async function ignoreDocStale() {
    const r = await send({ type: "IGNORE_DOC_STALE" });
    if (r?.ok) {
      docStaleIgnored = true;
      el("status").textContent = "已忽略更新提示，字幕再改会重新提醒";
      render();
    } else {
      el("status").textContent = (r && r.error) || "操作失败";
    }
  }

  async function resolveUnresolved(uid, status) {
    const r = await send({ type: "RESOLVE_UNRESOLVED", uid, status });
    if (r?.ok) {
      unresolved = (r.unresolved || unresolved).filter(isOpenUnresolved);
      el("status").textContent = status === "resolved" ? "已标记为已修改" : "已保留原样";
      render();
    } else {
      el("status").textContent = (r && r.error) || "操作失败";
    }
  }

  async function findSubtitleIndex(segmentId, time) {
    if (segmentId) {
      const r = await send({ type: "FIND_SUBTITLE_LINES", segmentIds: [segmentId], query: "" });
      const c = r?.ok && Array.isArray(r.candidates) ? r.candidates[0] : null;
      if (c) return c.index;
    }
    if (Number.isFinite(time)) {
      let best = -1;
      let bestDiff = Infinity;
      subs.forEach((s, i) => {
        const d = Math.abs(s.t - time);
        if (d < bestDiff) {
          bestDiff = d;
          best = i;
        }
      });
      if (best >= 0 && bestDiff <= 10) return best;
    }
    return -1;
  }

  async function locateUnresolved(uid) {
    const u = unresolved.find((x) => x.uid === uid);
    if (!u) return;
    const segmentIds = u.source_segment_ids || [];
    let r = await send({ type: "FIND_SUBTITLE_LINES", segmentIds, query: u.original_text || "" });
    if (r?.ok && !(r.candidates || []).length) {
      r = await send({ type: "FIND_SUBTITLE_LINES", segmentIds, query: "" });
    }
    if (!r?.ok) {
      el("status").textContent = (r && r.error) || "查找字幕行失败";
      return;
    }
    let candidates = Array.isArray(r.candidates) ? r.candidates : [];
    if (!candidates.length && Number.isFinite(u.time)) {
      const idx = await findSubtitleIndex("", u.time);
      if (idx >= 0) candidates = [{ index: idx, t: subs[idx].t, text: subs[idx].text }];
    }
    if (candidates.length === 1) openEditModal({ mode: "sub", index: candidates[0].index });
    else if (candidates.length > 1) openEditModal({ mode: "candidates", candidates, query: u.original_text || "" });
    else el("status").textContent = "未在字幕中找到对应行，可直接编辑文稿";
  }

  async function refreshGlossary() {
    el("status").textContent = "正在刷新平台术语表…";
    const r = await send({ type: "REFRESH_GLOSSARY" });
    if (r?.ok) {
      glossaryEntries = Array.isArray(r.entries) ? r.entries : glossaryEntries;
      el("status").textContent =
        r.added || r.updated
          ? `平台术语表已刷新（新增 ${r.added || 0} 条，更新 ${r.updated || 0} 条）`
          : "平台术语表已是最新";
      render();
    } else {
      el("status").textContent = (r && r.error) || "刷新失败";
    }
  }

  function openEditModal(state) {
    editState = state;
    el("editCandidates").innerHTML = "";
    el("editField1").style.display = "none";
    el("editField2").style.display = "none";
    el("editField3").style.display = "none";
    el("editLabel1").textContent = "";
    el("editLabel2").textContent = "";
    el("editLabel3").textContent = "";
    el("editInput").placeholder = "";
    el("editInput2").placeholder = "";
    el("editInput3").placeholder = "";
    el("editInput").rows = 3;
    el("editSave").style.display = "none";
    el("editMeta").textContent = "";
    el("editTitle").textContent = "";
    const fieldsParent = el("editField1").parentNode;
    if (state.mode === "doc") fieldsParent.insertBefore(el("editField2"), el("editField1"));
    else fieldsParent.insertBefore(el("editField1"), el("editField2"));
    if (state.mode === "sub") {
      const s = subs[state.index];
      if (!s) return;
      el("editTitle").textContent = "修改字幕";
      el("editMeta").textContent = fmt(s.t);
      el("editField1").style.display = "";
      el("editInput").value = s.text;
      el("editSave").style.display = "";
    } else if (state.mode === "doc") {
      const d = docSegments && docSegments[state.index];
      if (!d) return;
      el("editTitle").textContent = "编辑段落";
      el("editMeta").textContent = `${fmt(d.start)}–${fmt(d.end)} · 仅修改你的个人文稿，不改字幕`;
      el("editField2").style.display = "";
      el("editLabel2").textContent = "段落标题";
      el("editInput2").placeholder = "段落标题";
      el("editInput2").value = d.title || "";
      el("editField1").style.display = "";
      el("editLabel1").textContent = "正文";
      el("editInput").placeholder = "段落正文";
      el("editInput").rows = 10;
      el("editInput").value = d.content || d.body || "";
      el("editSave").style.display = "";
    } else if (state.mode === "glossary") {
      const entry = state.id ? glossaryEntries.find((e) => e.id === state.id) : null;
      if (state.id && !entry) return;
      el("editTitle").textContent = state.id ? "编辑术语" : "添加术语";
      el("editMeta").textContent = "仅保存到你的个人课程术语表，不会修改公共术语表";
      el("editField1").style.display = "";
      el("editLabel1").textContent = "术语";
      el("editInput").placeholder = "术语";
      el("editInput").value = entry ? entry.term || "" : "";
      el("editField2").style.display = "";
      el("editLabel2").textContent = "解释（可选）";
      el("editInput2").placeholder = "解释（可选）";
      el("editInput2").value = entry ? entry.explanation || "" : "";
      el("editField3").style.display = "";
      el("editLabel3").textContent = "别名（可选，逗号分隔）";
      el("editInput3").placeholder = "别名1，别名2";
      el("editInput3").value = entry && Array.isArray(entry.aliases) ? entry.aliases.join("，") : "";
      el("editSave").style.display = "";
    } else if (state.mode === "candidates") {
      el("editTitle").textContent = "选择要修改的字幕行";
      el("editMeta").textContent = `选中文字：${state.query}`;
      el("editCandidates").innerHTML = state.candidates
        .map(
          (c) =>
            `<button class="cand-item" data-pick-sub="${c.index}" type="button"><span class="cand-time">${fmt(c.t)}</span>${escHtml(c.text)}</button>`,
        )
        .join("");
    } else if (state.mode === "notfound") {
      el("editTitle").textContent = "未在字幕中找到";
      el("editMeta").textContent = `选中文字：${state.query}`;
      el("editCandidates").innerHTML =
        '<div class="corr-reason">该错误可能来自文稿生成而非字幕。</div><button class="btn" data-regen-content type="button" style="margin-top:8px">重新生成文稿</button>';
    }
    el("editMask").style.display = "flex";
    if (state.mode === "doc") {
      el("editInput2").focus();
      el("editInput2").select();
    } else if (state.mode === "sub" || state.mode === "glossary") {
      el("editInput").focus();
      el("editInput").select();
    }
  }

  function closeEditModal() {
    editState = null;
    el("editMask").style.display = "none";
  }

  async function saveEditModal() {
    if (!editState) return;
    if (editState.mode === "glossary") {
      const term = el("editInput").value.trim();
      if (!term) {
        el("status").textContent = "术语不能为空";
        return;
      }
      const r = await send({
        type: "SAVE_GLOSSARY_TERM",
        id: editState.id || null,
        term,
        explanation: el("editInput2").value.trim(),
        aliases: el("editInput3").value.trim(),
      });
      if (r?.ok) {
        glossaryEntries = Array.isArray(r.entries) ? r.entries : glossaryEntries;
        closeEditModal();
        el("status").textContent = "术语已保存";
        render();
      } else {
        el("status").textContent = (r && r.error) || "保存失败";
      }
      return;
    }
    if (editState.mode === "doc") {
      const title = el("editInput2").value.trim();
      const content = el("editInput").value.trim();
      if (!title) {
        el("status").textContent = "段落标题不能为空";
        return;
      }
      if (!content) {
        el("status").textContent = "文稿正文不能为空";
        return;
      }
      const r = await send({ type: "EDIT_DOC", index: editState.index, title, content });
      if (r?.ok) {
        if (Array.isArray(r.segments)) docSegments = r.segments;
        docManuallyEdited = true;
        closeEditModal();
        el("status").textContent = "文稿段落已保存";
        render();
      } else {
        el("status").textContent = (r && r.error) || "保存失败";
      }
      return;
    }
    const text = el("editInput").value.trim();
    if (!text) {
      el("status").textContent = "字幕内容不能为空";
      return;
    }
    if (editState.mode === "sub") {
      const r = await send({ type: "EDIT_SUBTITLE_LINE", index: editState.index, text });
      if (r?.ok) {
        if (Array.isArray(r.subtitles)) subs = r.subtitles;
        if (Array.isArray(r.corrections)) corrections = r.corrections;
        if (Array.isArray(r.glossary)) glossaryEntries = r.glossary;
        docStale = !!docSegments;
        docStaleIgnored = false;
        closeEditModal();
        el("status").textContent = docStale ? "字幕已修改，文稿待重新生成" : "字幕已修改";
        render();
      } else {
        el("status").textContent = (r && r.error) || "保存失败";
      }
    }
  }

  async function locateDocSelection() {
    const sel = docSel;
    if (!sel) return;
    el("docSelBar").style.display = "none";
    const seg = docSegments && docSegments[sel.docIdx];
    const segmentIds = (seg && seg.source_segment_ids) || [];
    const r = await send({ type: "FIND_SUBTITLE_LINES", segmentIds, query: sel.text });
    if (!r?.ok) {
      el("status").textContent = (r && r.error) || "查找字幕行失败";
      return;
    }
    const candidates = Array.isArray(r.candidates) ? r.candidates : [];
    if (candidates.length === 1) openEditModal({ mode: "sub", index: candidates[0].index });
    else if (candidates.length > 1) openEditModal({ mode: "candidates", candidates, query: sel.text });
    else openEditModal({ mode: "notfound", query: sel.text });
  }

  async function updateSubtitleSuspect(id, status) {
    const r = await send({ type: "UPDATE_SUBTITLE_SUSPECT", id, status });
    if (r?.ok) {
      qualityStatus = r.qualityStatus || qualityStatus;
      suspects = Array.isArray(r.suspects) ? r.suspects : suspects;
      el("status").textContent = status === "missing" ? "已标记漏句，请重新转写后上传字幕" : "已确认该区间没问题";
      render();
    } else {
      el("status").textContent = (r && r.error) || "操作失败";
    }
  }

  async function confirmGlossaryTerm(id) {
    const r = await send({ type: "CONFIRM_GLOSSARY_TERM", id });
    if (r?.ok) {
      glossaryEntries = Array.isArray(r.entries) ? r.entries : glossaryEntries;
      el("status").textContent = "术语已确认";
      render();
    } else {
      el("status").textContent = (r && r.error) || "操作失败";
    }
  }

  async function deleteGlossaryTerm(id) {
    const r = await send({ type: "DELETE_GLOSSARY_TERM", id });
    if (r?.ok) {
      glossaryEntries = Array.isArray(r.entries) ? r.entries : glossaryEntries;
      el("status").textContent = "术语已删除";
      render();
    } else {
      el("status").textContent = (r && r.error) || "操作失败";
    }
  }

  function startOutlineEdit() {
    if (!outlineNodes) return;
    outlineDraft = JSON.parse(JSON.stringify(outlineNodes));
    outlineEditing = true;
    render();
  }

  function outlineEditAdd(key) {
    syncOutlineDraftFromDom();
    if (!outlineDraft) return;
    const arr = outlineList(outlineDraft, key);
    setOutlineList(outlineDraft, key, [...arr, outlineBlankItem(key)]);
    render();
  }

  function outlineEditDelete(key, idx) {
    syncOutlineDraftFromDom();
    if (!outlineDraft) return;
    const arr = outlineList(outlineDraft, key);
    setOutlineList(
      outlineDraft,
      key,
      arr.filter((_, i) => i !== idx),
    );
    render();
  }

  async function saveOutlineEdit() {
    if (!outlineDraft) return;
    syncOutlineDraftFromDom();
    const r = await send({ type: "SAVE_OUTLINE", nodes: outlineDraft });
    if (r?.ok) {
      outlineNodes = r.nodes;
      outlineManuallyEdited = true;
      outlineEditing = false;
      outlineDraft = null;
      fromPublic.outline = false;
      el("status").textContent = "核心纲要已保存";
      render();
    } else {
      el("status").textContent = (r && r.error) || "保存失败";
    }
  }

  async function submitSrtText(text) {
    try {
      const r = await send({ type: "UPLOAD_SUBTITLE", content: text });
      if (r?.ok && r.subtitles?.length) {
        subs = r.subtitles;
        activeIdx = -1;
        corrections = [];
        unresolved = [];
        qualityStatus = "ready";
        suspects = [];
        docStale = !!docSegments;
        docStaleIgnored = false;
        fromPublic.subtitle = false;
        el("status").textContent = docStale ? "字幕已替换，文稿待重新生成" : "字幕就绪（用户上传）";
        render();
      } else {
        el("status").textContent = (r && r.error) || "上传失败";
      }
    } catch (e) {
      el("status").textContent = "上传失败: " + e.message;
    }
  }

  function srtPreviewText(items) {
    const clip = (t) => {
      const one = String(t || "")
        .replace(/\s+/g, " ")
        .trim();
      return one.length > 48 ? one.slice(0, 48) + "…" : one;
    };
    const picked = items.length <= 3 ? items : [items[0], items[1], items[items.length - 1]];
    return picked.map((it) => `${fmt(it.t)}  ${clip(it.text)}`).join("\n");
  }

  function uploadSrtFlow() {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".srt,.vtt";
    input.onchange = async () => {
      const f = input.files && input.files[0];
      if (!f) return;
      const text = await f.text();
      const parsed = await send({ type: "PARSE_SUBTITLE", content: text });
      const items = parsed?.ok && Array.isArray(parsed.items) ? parsed.items : [];
      if (!items.length) {
        el("status").textContent = "字幕解析失败，请检查 SRT/VTT 格式";
        return;
      }
      const replacing = subs.length > 0;
      const lines = [
        replacing ? `将用「${f.name}」替换当前 ${subs.length} 条字幕：` : `将用「${f.name}」上传字幕：`,
        `· 新字幕共 ${items.length} 条，开头内容预览：`,
        srtPreviewText(items),
      ];
      if (replacing) {
        lines.push("· 已有精读文稿将标记待更新，需重新生成");
        lines.push("· 已有字幕纠错记录将被清除");
        lines.push("· 登录状态下会自动同步并覆盖云端最新字幕");
      }
      openConfirm({
        title: replacing ? "替换字幕" : "上传字幕",
        text: lines.join("\n"),
        okText: replacing ? "确认替换" : "确认上传",
        onOk: () => submitSrtText(text),
      });
    };
    input.click();
  }
  async function dlVideoFlow() {
    const linksEl = el("dlLinks");
    if (linksEl) linksEl.innerHTML = '<div class="empty" style="padding:8px">正在下载音频流…</div>';
    const r = await send({ type: "DOWNLOAD_VIDEO" });
    if (linksEl) {
      linksEl.innerHTML =
        r?.ok && r.results?.length
          ? r.results.map((x) => `<div class="empty" style="padding:4px">${x}</div>`).join("") +
            '<div class="empty" style="padding:8px 0 0;font-size:11px">仅限个人学习使用</div>'
          : `<div class="empty" style="padding:8px">${(r && r.error) || "下载失败"}</div>`;
    }
  }

  // ---------- 事件 ----------
  // 委托挂 document：头部登录按钮等元素在 #body 内容容器之外
  document.addEventListener("click", (e) => {
    interactedSinceRefresh = true;
    // 显性观看（不冒泡干扰文本选中）
    const tBtn = e.target.closest("[data-t]");
    if (tBtn) {
      track("seek_click", { payload: { kind: tBtn.closest("#subs") ? "subtitle" : "outline" } });
      send({ type: "SEEK_TO", time: Number(tBtn.dataset.t) });
      return;
    }
    const dwt = e.target.closest("[data-dt]");
    if (dwt) {
      track("seek_click", { payload: { kind: "document" } });
      send({ type: "SEEK_TO", time: Number(dwt.dataset.dt) });
      return;
    }
    const fold = e.target.closest("[data-doc-toggle]");
    if (fold) {
      docExpanded = Object.assign({}, docExpanded);
      docExpanded[fold.dataset.docToggle] = docExpanded[fold.dataset.docToggle] !== true;
      render();
      return;
    }
    if (e.target.closest("#genContent") || e.target.closest("#regenContent") || e.target.closest("#staleRegen")) {
      const btn =
        e.target.closest("#genContent") || e.target.closest("#regenContent") || e.target.closest("#staleRegen");
      const mode = btn.dataset.gen || "all";
      track("generate_click", {
        payload: {
          type: "content",
          action: btn.id === "regenContent" || btn.id === "staleRegen" ? "regenerate" : "generate",
        },
      });
      if (mode === "doc") generateDocument();
      else if (mode === "outline") generateOutline();
      else generateAll();
      return;
    }
    if (e.target.closest("#ignoreDocStale")) {
      ignoreDocStale();
      return;
    }
    if (e.target.closest("#restorePrevious")) {
      restorePreviousFlow();
      return;
    }
    if (e.target.closest("#syncBarApply")) {
      applyCloudUpdate();
      return;
    }
    const confirmBtn = e.target.closest("[data-confirm-corr]");
    if (confirmBtn) {
      confirmCorrection(confirmBtn.dataset.confirmCorr);
      return;
    }
    const rejectBtn = e.target.closest("[data-reject-corr]");
    if (rejectBtn) {
      rejectCorrection(rejectBtn.dataset.rejectCorr);
      return;
    }
    const editUnresolvedBtn = e.target.closest("[data-edit-unresolved]");
    if (editUnresolvedBtn) {
      locateUnresolved(editUnresolvedBtn.dataset.editUnresolved);
      return;
    }
    const seekBtn = e.target.closest("[data-seek-video]");
    if (seekBtn) {
      send({ type: "SEEK_TO", time: Number(seekBtn.dataset.seekVideo) });
      return;
    }
    const resolveUnresolvedBtn = e.target.closest("[data-resolve-unresolved]");
    if (resolveUnresolvedBtn) {
      resolveUnresolved(resolveUnresolvedBtn.dataset.resolveUnresolved, "resolved");
      return;
    }
    const dismissBtn = e.target.closest("[data-dismiss-unresolved]");
    if (dismissBtn) {
      resolveUnresolved(dismissBtn.dataset.dismissUnresolved, "dismissed");
      return;
    }
    const editSubBtn = e.target.closest("[data-edit-sub]");
    if (editSubBtn) {
      openEditModal({ mode: "sub", index: Number(editSubBtn.dataset.editSub) });
      return;
    }
    const editDocBtn = e.target.closest("[data-edit-doc]");
    if (editDocBtn) {
      openEditModal({ mode: "doc", index: Number(editDocBtn.dataset.editDoc) });
      return;
    }
    const pickSubBtn = e.target.closest("[data-pick-sub]");
    if (pickSubBtn) {
      openEditModal({ mode: "sub", index: Number(pickSubBtn.dataset.pickSub) });
      return;
    }
    if (e.target.closest("[data-regen-content]")) {
      closeEditModal();
      generateDocument();
      return;
    }
    const suspectOk = e.target.closest("[data-suspect-ok]");
    if (suspectOk) {
      updateSubtitleSuspect(suspectOk.dataset.suspectOk, "ok");
      return;
    }
    const suspectMissing = e.target.closest("[data-suspect-missing]");
    if (suspectMissing) {
      updateSubtitleSuspect(suspectMissing.dataset.suspectMissing, "missing");
      return;
    }
    const confirmGlossary = e.target.closest("[data-confirm-glossary]");
    if (confirmGlossary) {
      confirmGlossaryTerm(confirmGlossary.dataset.confirmGlossary);
      return;
    }
    const deleteGlossary = e.target.closest("[data-delete-glossary]");
    if (deleteGlossary) {
      deleteGlossaryTerm(deleteGlossary.dataset.deleteGlossary);
      return;
    }
    const editGlossary = e.target.closest("[data-edit-glossary]");
    if (editGlossary) {
      openEditModal({ mode: "glossary", id: editGlossary.dataset.editGlossary });
      return;
    }
    if (e.target.closest("#addGlossary")) {
      openEditModal({ mode: "glossary", id: null });
      return;
    }
    if (e.target.closest("#refreshGlossary")) {
      refreshGlossary();
      return;
    }
    if (e.target.closest("#editOutline")) {
      startOutlineEdit();
      return;
    }
    if (e.target.closest("#saveOutline")) {
      saveOutlineEdit();
      return;
    }
    if (e.target.closest("#cancelOutline")) {
      outlineEditing = false;
      outlineDraft = null;
      render();
      return;
    }
    const addOutlineBtn = e.target.closest("[data-o-add]");
    if (addOutlineBtn) {
      outlineEditAdd(addOutlineBtn.dataset.oAdd);
      return;
    }
    const delOutlineBtn = e.target.closest("[data-o-del]");
    if (delOutlineBtn) {
      const [key, idx] = String(delOutlineBtn.dataset.oDel).split(":");
      outlineEditDelete(key, Number(idx));
      return;
    }
    if (e.target.closest("#uploadSrt") || e.target.closest("[data-upload-srt]")) uploadSrtFlow();
    if (e.target.closest("#dlVideo") || e.target.closest("[data-dl-audio]")) dlVideoFlow();
    if (e.target.closest("#srtConfirmCancel")) closeConfirm();
    if (e.target.closest("#srtConfirmOk")) {
      const fn = confirmAction;
      closeConfirm();
      if (fn) fn();
    }
    if (e.target.closest("#editCancel")) closeEditModal();
    if (e.target.closest("#editSave")) saveEditModal();
    if (e.target.closest("#exportDoc")) exportMarkdown();
    if (e.target.closest("#exportOutline")) exportOutlineMarkdown();
    if (e.target.closest("#exportSrt")) exportSrt();
    if (e.target.closest("#syncAll")) syncAllToCloud();
    const retryKeyBtn = e.target.closest("[data-retry-key]");
    if (retryKeyBtn) {
      retrySyncKeys([retryKeyBtn.dataset.retryKey]);
      return;
    }
    if (e.target.closest("#retryAllFailed")) {
      retrySyncKeys([...syncState.failedKeys]);
      return;
    }
    if (e.target.closest("#reloadPage")) {
      el("status").textContent = "正在刷新…";
      chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
        if (tab?.id) chrome.tabs.reload(tab.id);
      });
    }
    if (e.target.closest("#statusSettings")) {
      if (chrome.runtime.openOptionsPage) chrome.runtime.openOptionsPage();
      else chrome.tabs.create({ url: chrome.runtime.getURL("options.html") });
      return;
    }
    if (e.target.closest("#accountBtn")) {
      const card = el("accountCard");
      card.style.display = card.style.display === "none" ? "block" : "none";
    }
    const accTab = e.target.closest("[data-acctab]");
    if (accTab) {
      accMode = accTab.dataset.acctab;
      renderAccMode();
      return;
    }
    if (e.target.closest("#accSendCode")) sendLoginCode();
    if (e.target.closest("#accSubmit")) submitAccount();
    if (e.target.closest("#accLogout")) {
      handleLogoutClick();
      return;
    }
    if (e.target.closest("#logoutCancel")) {
      el("logoutMask").style.display = "none";
      return;
    }
    if (e.target.closest("#logoutKeep")) {
      el("logoutMask").style.display = "none";
      logoutAndKeep();
      return;
    }
    if (e.target.closest("#logoutSync")) {
      el("logoutMask").style.display = "none";
      logoutAfterSync();
      return;
    }
    if (e.target.closest("#mergeAccept")) {
      el("mergeMask").style.display = "none";
      const resolve = mergeResolve;
      mergeResolve = null;
      if (resolve) resolve("merge");
      return;
    }
    if (e.target.closest("#mergeDecline")) {
      el("mergeMask").style.display = "none";
      const resolve = mergeResolve;
      mergeResolve = null;
      if (resolve) resolve("decline");
      return;
    }
  });

  document.addEventListener("mouseup", (e) => {
    if (e.target.closest?.(".confirm-mask") || e.target.closest?.("#docSelBar")) return;
    const sel = window.getSelection();
    const text = sel ? sel.toString().trim() : "";
    const node = sel?.anchorNode;
    const elNode = node?.nodeType === 1 ? node : node?.parentElement;
    const docLine = elNode?.closest?.(".doc-line");
    const bodyEl = elNode?.closest?.(".doc-body");
    if (!text || !docLine || !bodyEl || docLine.dataset.docIdx === undefined || !docSegments) {
      el("docSelBar").style.display = "none";
      docSel = null;
      return;
    }
    docSel = { docIdx: Number(docLine.dataset.docIdx), text };
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    const bar = el("docSelBar");
    bar.style.left = `${Math.max(8, Math.min(window.innerWidth - 150, rect.left))}px`;
    bar.style.top = `${Math.max(8, Math.min(window.innerHeight - 40, rect.bottom + 6))}px`;
    bar.style.display = "flex";
  });
  el("docSelEdit").addEventListener("mousedown", (e) => e.preventDefault());
  el("docSelEdit").addEventListener("click", (e) => {
    e.stopPropagation();
    if (!docSel) return;
    const idx = docSel.docIdx;
    el("docSelBar").style.display = "none";
    openEditModal({ mode: "doc", index: idx });
  });
  el("docSelSub").addEventListener("mousedown", (e) => e.preventDefault());
  el("docSelSub").addEventListener("click", (e) => {
    e.stopPropagation();
    locateDocSelection();
  });
  el("editMask").addEventListener("click", (e) => {
    if (e.target === el("editMask")) closeEditModal();
  });

  el("modeBar").addEventListener("click", (e) => {
    const b = e.target.closest("[data-mode]");
    if (!b) return;
    cMode = b.dataset.mode;
    render();
  });
  el("tabBar").addEventListener("click", (e) => {
    const b = e.target.closest("[data-tab]");
    if (!b) return;
    aTab = b.dataset.tab;
    render();
  });
  el("layoutSwitch").addEventListener("click", async () => {
    layout = layout === "C" ? "A" : "C";
    await chrome.storage.local.set({ layout });
    render();
  });
  el("autoSyncToggle").addEventListener("change", (e) => {
    chrome.storage.local.set({ keban_auto_sync: e.target.checked });
    updateAutoSyncNote();
  });
  // ---------- 轮询：分集切换检测 + 播放同步 ----------
  // 按播放时间定位文稿段落；只切换 class 不重渲染，避免打断展开状态
  function updateDocHighlight(currentTime) {
    const segs = docSegments || [];
    let di = -1;
    for (let i = 0; i < segs.length; i++) {
      if (currentTime >= segs[i].start && currentTime < segs[i].end) {
        di = i;
        break;
      }
    }
    if (di === docActiveIdx) return;
    docActiveIdx = di;
    document.querySelectorAll("[data-doc-idx]").forEach((l) => {
      l.classList.toggle("active", l.dataset.docIdx === String(di));
    });
    // 高亮段落若收起则自动展开（仅 DOM 局部更新，不重渲染）
    if (di >= 0 && docExpanded[di] !== true) {
      docExpanded = Object.assign({}, docExpanded);
      docExpanded[di] = true;
      const line = document.querySelector(`[data-doc-idx="${di}"]`);
      if (line) {
        line.classList.add("expanded");
        const toggle = line.querySelector("[data-doc-toggle]");
        if (toggle) toggle.textContent = "收起";
      }
    }
  }

  setInterval(async () => {
    const info = await send({ type: "GET_PAGE_INFO" });
    if (!info?.ok) {
      pageReady = false;
      return;
    }
    if (!pageReady && lastInfo && lastInfo.bvid === info.bvid && lastInfo.cid === info.cid) pageReady = true;
    const key = `${info.bvid}:${info.cid}`;
    if (key !== lastKey) {
      lastKey = key;
      refresh();
      return;
    }
    if (!subs.length && !docSegments) return;
    const st = await send({ type: "GET_PLAYER_STATE" });
    playerState = st?.ok ? st : null;
    if (!st?.ok) return;
    let idx = -1;
    for (let i = 0; i < subs.length; i++) {
      if (subs[i].t <= st.currentTime) idx = i;
      else break;
    }
    if (idx !== activeIdx) {
      activeIdx = idx;
      const subsEl = el("subs");
      if (subsEl) subsEl.innerHTML = subsHtml();
      if (layout === "A" && aTab === "sub") render();
    }
    updateDocHighlight(st.currentTime);
  }, 800);

  // ---------- 埋点计时与刷新 ----------
  setInterval(() => {
    if (document.visibilityState !== "visible" || !pageReady || !lastInfo) return;
    if (!docSegments && !outlineNodes && !subs.length) return;
    const key = `${lastInfo.bvid}:${lastInfo.cid}`;
    if (!readChunk || readChunk.key !== key) {
      flushReadingChunk();
      readChunk = { key, bvid: lastInfo.bvid, cid: lastInfo.cid, seconds: 0, fromPublic: false };
    }
    readChunk.seconds += 1;
    readChunk.fromPublic = !!(fromPublic.document || fromPublic.outline || fromPublic.subtitle);
    if (readChunk.seconds >= READING_CHUNK_SEC) {
      flushReadingChunk();
      flushEvents();
    }
  }, 1000);
  setInterval(() => {
    if (document.visibilityState !== "visible" || !pageReady || !lastInfo || !docSegments) return;
    if (episodeFinishMarked(lastInfo.bvid, lastInfo.cid)) return;
    if (!isDocViewActive()) return;
    docVisibleSec += 1;
    if (lastParagraphVisible()) lastParaVisibleSec += 1;
    else lastParaVisibleSec = 0;
    if (lastParaVisibleSec >= 3) {
      reportEpisodeFinish("document");
      return;
    }
    const dur = playerState?.duration;
    if (docVisibleSec >= 30 && dur > 0 && playerState.currentTime / dur >= 0.9) {
      reportEpisodeFinish("video");
    }
  }, 1000);
  el("body").addEventListener(
    "scroll",
    () => {
      if (Date.now() >= ignoreScrollUntil) interactedSinceRefresh = true;
      const now = Date.now();
      if (now - lastProgressWriteAt < 5000) return;
      lastProgressWriteAt = now;
      persistProgress(snapshotProgress());
    },
    { passive: true },
  );
  setInterval(flushEvents, EVENT_FLUSH_MS);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      flushReadingChunk();
      flushEvents();
      persistProgress(snapshotProgress());
    }
  });
  window.addEventListener("pagehide", () => {
    flushReadingChunk();
    flushEvents();
    persistProgress(snapshotProgress());
  });

  // 缺少 API Key 时在头部显示「去设置」入口
  function syncStatusSettingsButton() {
    const btn = el("statusSettings");
    const statusEl = el("status");
    if (!btn || !statusEl) return;
    btn.style.display = statusEl.textContent.includes("未配置 API Key") ? "" : "none";
  }
  new MutationObserver(syncStatusSettingsButton).observe(el("status"), {
    childList: true,
    characterData: true,
    subtree: true,
  });

  // ---------- 初始化 ----------
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.keban_auto_sync) {
      el("autoSyncToggle").checked = changes.keban_auto_sync.newValue !== false;
      updateAutoSyncNote();
    }
    if (changes.keban_dirty || changes.keban_sync_failed) scheduleSyncStatusRefresh();
    if (!changes.keban_token) return;
    if (!changes.keban_token.newValue) {
      if (explicitLogout) {
        explicitLogout = false;
        return;
      }
      account.user = null;
      authExpired = true;
      el("status").textContent = "登录已过期，请重新登录";
      renderAccount();
      refreshSyncStatus();
    } else {
      authExpired = false;
      scheduleSyncStatusRefresh();
    }
  });
  (async () => {
    const saved = await chrome.storage.local.get(["layout"]);
    if (saved.layout === "A") layout = "A";
    await initAccount();
    renderAccount();
    if (account.user) await maybeAskMerge();
    refresh();
  })();
})();
