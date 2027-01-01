// 课伴 side panel：两个学习场景（听课 = 文稿 + 字幕流；预复习 = 只要纲要）+ 独立校对视图 + 视频字幕叠加层开关
(() => {
  let subs = [];
  let activeIdx = -1;
  let scene = "listen"; // 学习场景：listen 听课（文稿 + 字幕流）| review 预复习（只有纲要）（storage 持久化）
  let videoSubsOn = true; // 视频画面字幕叠加层开关（场景无关，storage 持久化）
  let subsNeedLogin = false; // 本集字幕需登录 B 站才能拉取（用于开关置灰提示）
  let hasApiKey = true; // 是否已配置 LLM API Key（未配置时「菜单」与小标提示）
  let lastKey = null;
  let lastPageToken = null; // content script 每次页面加载/重新注入的标识，变了说明页面刷新过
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
  let outlineEditing = false;
  let outlineDraft = null;
  let editState = null;
  let docSel = null;
  let proofreadOpen = false; // 独立校对视图（不是听课/预复习场景）
  let proofreadTab = "pending"; // 校对视图页签：pending 待处理 | done 已处理
  let pendingUnresolvedCtx = null; // 多候选选行时暂存的存疑上下文 { uid, candidate, originalText }
  let outlineUnresolvedOpen = false; // 纲要待核实默认折叠
  let notes = []; // 本集笔记（疑问 / 重点 / 想法，ADR 0018）
  let noteEditingId = null;
  let noteComposerId = null; // 划选后立即弹出的补文字输入框对应的笔记 id
  let notePopupId = null; // 点击段落高亮/笔记菜单弹出的笔记操作浮层对应的 id
  let notePopupEditing = false;
  let shots = []; // 本集画面（听课截屏，ADR 0019）
  let shotViewId = null;
  let docFont = "normal"; // 文稿字号：small | normal | large
  let followSuspended = false; // 用户手动滚动后暂停跟随，直到点「回到当前段落」或重新播放
  let wasPlaying = false; // 上一次轮询的播放状态，用于检测 暂停→播放 时恢复跟随
  let job = null; // 当前集的后台生成任务（ADR 0020）
  let pendingGenDone = false; // 生成完成时正在打字编辑：延后到编辑结束再刷新
  let pendingGenDoneText = "";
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
  let docHasPrevious = false;
  let outlineHasPrevious = false;
  let cloudUpdateInfo = null;
  let interactedSinceRefresh = false;
  let ignoreScrollUntil = 0;
  let explicitLogout = false;
  let syncStatusTimer = null;
  let syncState = {
    keys: [],
    titles: {},
    videos: {},
    pendingKeys: [],
    failedKeys: [],
    conflictKeys: [],
    hasTab: false,
  };

  const el = (id) => document.getElementById(id);
  const fmt = (s) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  let contextInvalidated = false;
  function isContextValid() {
    try {
      return !!chrome.runtime?.id;
    } catch {
      return false;
    }
  }
  function markContextInvalidated() {
    if (contextInvalidated) return;
    contextInvalidated = true;
    const statusEl = el("status");
    if (statusEl) statusEl.textContent = "扩展已更新，请刷新 B 站页面并重新打开侧边栏";
  }
  window.addEventListener("unhandledrejection", (e) => {
    if (/Extension context invalidated/i.test(String(e.reason?.message || e.reason || ""))) {
      e.preventDefault();
      markContextInvalidated();
    }
  });
  window.addEventListener("error", (e) => {
    if (/Extension context invalidated/i.test(String(e.message || ""))) {
      e.preventDefault();
      markContextInvalidated();
    }
  });
  const cloudApi = async (method, path, body, auth = true) => {
    try {
      return await chrome.runtime.sendMessage({ type: "KEBAN_API", method, path, body, auth });
    } catch (e) {
      if (/Extension context invalidated/i.test(String(e?.message || e))) markContextInvalidated();
      return { ok: false, error: e?.message || "云端请求失败" };
    }
  };
  const isOpenUnresolved = (u) => u.status !== "dismissed" && u.status !== "resolved";
  const NOTE_KINDS = {
    question: {
      label: "疑问",
      mark: "?",
      placeholder: "写下你的疑问（可选）",
      addLabel: "写下疑问",
      editLabel: "修改疑问",
    },
    keypoint: {
      label: "重点",
      mark: "★",
      placeholder: "为什么是重点？补充说明（可选）",
      addLabel: "补充说明",
      editLabel: "修改说明",
    },
    thought: {
      label: "想法",
      mark: "✎",
      placeholder: "写下你的想法（可选）",
      addLabel: "写下想法",
      editLabel: "修改想法",
    },
  };
  function noteLabel(kind) {
    return NOTE_KINDS[kind]?.label || kind;
  }
  const PLAY_RATES = [1, 1.25, 1.5, 2];
  const JOB_MODE_LABELS = {
    document: "精读文稿",
    outline: "核心纲要",
    repair: "未整理段落",
  };
  function formatRate(r) {
    return { 1: "1.0x", 1.25: "1.25x", 1.5: "1.5x", 2: "2.0x" }[r] || `${r}x`;
  }
  function applyDocFont() {
    document.body.classList.remove("doc-font-small", "doc-font-large");
    if (docFont === "small") document.body.classList.add("doc-font-small");
    if (docFont === "large") document.body.classList.add("doc-font-large");
  }
  function followAllowed() {
    return !!playerState?.playing && !followSuspended;
  }
  function hideFollowBack() {
    const b = el("followBack");
    if (b) b.style.display = "none";
  }
  function showFollowBack() {
    if (scene !== "listen" || needsStudy || !pageReady) return;
    const b = el("followBack");
    if (b) b.style.display = "block";
  }
  function resumeFollow() {
    followSuspended = false;
    hideFollowBack();
  }
  function scrollBodyToEl(node, { align = "top" } = {}) {
    if (!node) return;
    const bodyEl = el("body");
    const br = bodyEl.getBoundingClientRect();
    const er = node.getBoundingClientRect();
    const margin = 8;
    if (align === "top") {
      // 文稿段落：让段落标题落在可视区顶部附近；已在顶部区域就不动，避免跳动
      if (er.top >= br.top + margin && er.top <= br.top + br.height * 0.35) return;
      const top = bodyEl.scrollTop + (er.top - br.top) - margin;
      bodyEl.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
      return;
    }
    if (er.top >= br.top + margin && er.bottom <= br.bottom - margin) return;
    const top = bodyEl.scrollTop + (er.top - br.top) - bodyEl.clientHeight / 2 + er.height / 2;
    bodyEl.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
  }
  // 长段落（高度超过一屏）按播放进度估算段内位置，让正在听的部分保持在可视区约 1/3 处
  function followDocScroll(currentTime) {
    if (scene !== "listen" || !followAllowed() || docActiveIdx < 0 || !docSegments) return;
    const seg = docSegments[docActiveIdx];
    const line = document.querySelector(`[data-doc-idx="${docActiveIdx}"]`);
    if (!seg || !line) return;
    const bodyEl = el("body");
    const br = bodyEl.getBoundingClientRect();
    const lr = line.getBoundingClientRect();
    const viewH = bodyEl.clientHeight;
    const margin = 8;
    if (lr.height <= viewH * 0.9) {
      if (lr.top >= br.top + margin && lr.top <= br.top + br.height * 0.35) return;
      const top = bodyEl.scrollTop + (lr.top - br.top) - margin;
      bodyEl.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
      return;
    }
    const span = Math.max(1, (seg.end || 0) - (seg.start || 0));
    const frac = Math.min(1, Math.max(0, (currentTime - (seg.start || 0)) / span));
    const lineTopAbs = bodyEl.scrollTop + (lr.top - br.top);
    const target = lineTopAbs + frac * lr.height - viewH * 0.33;
    const minTop = lineTopAbs - margin;
    const maxTop = lineTopAbs + lr.height - viewH + margin;
    const clamped = Math.min(Math.max(target, minTop), Math.max(minTop, maxTop));
    if (Math.abs(clamped - bodyEl.scrollTop) < 12) return;
    bodyEl.scrollTo({ top: Math.max(0, clamped), behavior: "smooth" });
  }

  function updatePlayBar() {
    const bar = el("playBar");
    if (!bar || bar.style.display === "none") return;
    const st = playerState;
    const toggle = el("playToggle");
    if (toggle) toggle.textContent = st?.playing ? "⏸ 暂停" : "▶ 继续";
    const rateBtn = el("playRate");
    if (rateBtn) rateBtn.textContent = formatRate(st?.playbackRate || 1);
    const timeEl = el("playTime");
    if (timeEl) timeEl.textContent = st ? `${fmt(st.currentTime)} / ${fmt(st.duration || 0)}` : "--:-- / --:--";
  }

  // ---------- 埋点：阅读时长 / 命中 / 时间戳点击 / 生成（免登录匿名上报，登录关联账号） ----------
  const EVENT_FLUSH_MS = 15000;
  const READING_CHUNK_SEC = 30;
  let eventQueue = [];
  let anonIdPromise = null;
  let readChunk = null; // { key, bvid, cid, seconds, fromPublic }
  let pageReady = false;
  let needsStudy = false; // 当前这一集未确认听课：侧边栏只显示空态，不拉字幕/云端/公开库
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
    return !!docSegments && scene === "listen" && !proofreadOpen;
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

  async function autoSyncOn() {
    const { keban_auto_sync } = await chrome.storage.local.get("keban_auto_sync");
    return keban_auto_sync !== false;
  }

  function persistProgress(snap) {
    if (!snap) return;
    send({ type: "SAVE_PROGRESS", ...snap }).catch(() => {});
    if (!account.user) return;
    chrome.storage.local
      .get("keban_auto_sync")
      .then(({ keban_auto_sync }) => {
        if (keban_auto_sync === false) return;
        return cloudApi("POST", `/keban/videos/${snap.bvid}/${snap.cid}/progress`, {
          paragraph_id: snap.paragraph_id,
          at: snap.at,
        });
      })
      .catch(() => {});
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

  // ---------- 按集同步的更新 / 冲突提示条（ADR 0014） ----------
  const SYNC_TYPE_LABELS = { subtitle: "原始字幕", document: "精读文稿", outline: "分集纲要" };

  function syncTypeLabels(types) {
    return (types || []).map((t) => SYNC_TYPE_LABELS[t] || t).join("、");
  }

  function renderSyncBar() {
    const bar = el("syncBar");
    if (!bar) return;
    if (!cloudUpdateInfo) {
      bar.style.display = "none";
      bar.innerHTML = "";
      return;
    }
    bar.style.display = "flex";
    if (cloudUpdateInfo.kind === "conflict") {
      const labels = syncTypeLabels(cloudUpdateInfo.types);
      bar.innerHTML = `<div class="sync-bar-text">${labels}存在不同版本：当前设备和云端都修改了这份内容，请选择保留哪一份。</div><div class="sync-bar-actions"><button class="watch" data-sync-choice="local" type="button">使用本地版本</button><button class="watch" data-sync-choice="cloud" type="button">使用云端版本</button><button class="watch" data-sync-choice="defer" type="button">暂不处理</button></div>`;
      return;
    }
    const labels = syncTypeLabels(cloudUpdateInfo.types);
    bar.innerHTML = `<span>${labels ? labels + "有更新" : "这一集有更新"}</span><button class="watch" id="syncBarApply" type="button">切换到最新</button>`;
  }

  async function applyCloudUpdate(types) {
    if (!lastInfo) return;
    const r = await send({
      type: "APPLY_CLOUD_UPDATE",
      bvid: lastInfo.bvid,
      cid: lastInfo.cid,
      types: types || cloudUpdateInfo?.types || null,
    });
    if (r?.ok) {
      cloudUpdateInfo = null;
      renderSyncBar();
      await refresh();
      el("status").textContent = "已更新为云端最新";
    } else {
      el("status").textContent = (r && r.error) || "更新失败";
    }
  }

  async function resolveConflictFlow(choice) {
    if (!lastInfo) return;
    if (choice === "defer") {
      cloudUpdateInfo = null;
      renderSyncBar();
      el("status").textContent = "已暂缓处理，冲突仍保留";
      return;
    }
    el("status").textContent = choice === "local" ? "正在使用本地版本…" : "正在使用云端版本…";
    const r = await send({ type: "RESOLVE_CONFLICT", bvid: lastInfo.bvid, cid: lastInfo.cid, choice });
    if (!r?.ok) {
      el("status").textContent = (r && r.error) || "处理失败";
      return;
    }
    if (r.stillConflict?.length) {
      el("status").textContent = "云端又有更新，请重新确认";
      await checkCloudUpdate(lastInfo);
      await refreshSyncStatus();
      return;
    }
    if (r.failed) {
      el("status").textContent = "处理失败，请稍后重试";
      await refreshSyncStatus();
      return;
    }
    cloudUpdateInfo = null;
    renderSyncBar();
    await refresh();
    await refreshSyncStatus();
    el("status").textContent = choice === "local" ? "已使用本地版本" : "已使用云端版本";
  }

  async function checkCloudUpdate(info) {
    const bvid = info.bvid;
    const cid = info.cid;
    try {
      const r = await send({ type: "CHECK_CLOUD_UPDATE", bvid, cid });
      if (!r?.ok || r.disabled) return;
      if (!lastInfo || lastInfo.bvid !== bvid || String(lastInfo.cid) !== String(cid)) return;
      const conflicts = r.conflictTypes || [];
      const updates = r.updateTypes || [];
      if (conflicts.length) {
        cloudUpdateInfo = { kind: "conflict", types: conflicts };
        renderSyncBar();
        scheduleSyncStatusRefresh();
        return;
      }
      if (!updates.length) {
        if (cloudUpdateInfo?.kind === "update") {
          cloudUpdateInfo = null;
          renderSyncBar();
        }
        return;
      }
      if (!interactedSinceRefresh) {
        await applyCloudUpdate(updates);
        return;
      }
      cloudUpdateInfo = { kind: "update", types: updates };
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
      syncState = {
        keys: [],
        titles: {},
        videos: {},
        pendingKeys: [],
        failedKeys: [],
        conflictKeys: [],
        hasTab: false,
      };
      renderSyncStatus();
      updateSyncBadge();
      return;
    }
    const r = await sendToBilibiliTab({ type: "GET_SYNC_STATUS" });
    const keys = r?.ok && Array.isArray(r.keys) ? r.keys : [];
    const titles = r?.ok && r.titles ? r.titles : {};
    const videos = r?.ok && r.videos ? r.videos : {};
    const statusKeys = (status) => keys.filter((k) => videos[k]?.status === status);
    syncState = {
      keys,
      titles,
      videos,
      pendingKeys: statusKeys("pending"),
      failedKeys: statusKeys("failed"),
      conflictKeys: statusKeys("conflict"),
      hasTab: !!r?.ok,
    };
    renderSyncStatus();
    updateSyncBadge();
  }

  function itemErrorText(video) {
    const types = video?.types || {};
    for (const [type, info] of Object.entries(types)) {
      if (info.status === "failed" && info.error) return `${SYNC_TYPE_LABELS[type] || type}：${info.error}`;
    }
    return "同步失败";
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
    const conflictN = syncState.conflictKeys.length;
    const synced = Math.max(
      0,
      syncState.keys.length -
        new Set([...syncState.pendingKeys, ...syncState.failedKeys, ...syncState.conflictKeys]).size,
    );
    let text = `已同步 ${synced} 集`;
    if (pending) text += ` · 待同步 ${pending} 集`;
    if (conflictN) text += ` · 存在冲突 ${conflictN} 集`;
    if (failedN) text += ` · 失败 ${failedN} 集`;
    statusEl.textContent = text;
    if (!failedN && !conflictN) {
      failedEl.style.display = "none";
      failedEl.innerHTML = "";
      return;
    }
    failedEl.style.display = "block";
    const conflictRows = syncState.conflictKeys
      .map((key) => {
        const title = syncState.titles[key] || key;
        const labels = syncTypeLabels(
          Object.entries(syncState.videos[key]?.types || {})
            .filter(([, info]) => info.status === "conflict")
            .map(([type]) => type),
        );
        return `<div class="acc-fail-row"><div class="acc-fail-meta"><div class="acc-fail-title">${escHtml(title)}</div><div class="acc-fail-err">${escHtml(labels)}与云端不同 · 打开这一集处理</div></div></div>`;
      })
      .join("");
    const failedRows = syncState.failedKeys
      .map((key) => {
        const title = syncState.titles[key] || key;
        const err = itemErrorText(syncState.videos[key]);
        return `<div class="acc-fail-row"><div class="acc-fail-meta"><div class="acc-fail-title">${escHtml(title)}</div><div class="acc-fail-err">${escHtml(err)}</div></div><button class="watch" data-retry-key="${escHtml(key)}" type="button">重试</button></div>`;
      })
      .join("");
    const head = failedN
      ? `<div class="acc-fail-head"><span>同步失败</span><button class="watch" id="retryAllFailed" type="button">重试全部</button></div>`
      : "";
    failedEl.innerHTML = `${head}${failedRows}${conflictRows}`;
  }

  function updateSyncBadge() {
    const badge = el("syncBadge");
    if (!badge) return;
    const key = lastInfo ? `${lastInfo.bvid}:${lastInfo.cid}` : null;
    const status = key ? syncState.videos?.[key]?.status : null;
    const show = !!(account.user && key && status && status !== "synced");
    badge.style.display = show ? "" : "none";
    if (show) badge.textContent = status === "conflict" ? "有冲突" : "未同步";
  }

  function openSettingsPage() {
    if (chrome.runtime.openOptionsPage) chrome.runtime.openOptionsPage();
    else chrome.tabs.create({ url: chrome.runtime.getURL("options.html") });
  }

  function openMenu() {
    showMenuList();
    el("accountCard").style.display = "block";
    el("menuBtn").classList.add("open");
  }

  function closeMenu() {
    el("accountCard").style.display = "none";
    el("menuBtn").classList.remove("open");
  }

  function showMenuList() {
    el("menuList").style.display = "block";
    el("accountView").style.display = "none";
  }

  function showAccountView() {
    el("menuList").style.display = "none";
    el("accountView").style.display = "block";
    el("accountViewTitle").textContent = account.user ? "账户" : "登录";
  }

  function updateMenuIndicators() {
    const dot = el("menuDot");
    const badge = el("menuSettingsBadge");
    if (dot) dot.style.display = hasApiKey ? "none" : "block";
    if (badge) badge.style.display = hasApiKey ? "none" : "inline-block";
  }

  function noApiKeyHintHtml() {
    return hasApiKey
      ? ""
      : `<div class="key-hint"><button class="link-btn" data-open-settings type="button">未配置 API Key，点此去设置</button></div>`;
  }

  function updateAutoSyncNote() {
    const note = el("autoSyncNote");
    if (!note) return;
    note.style.display = el("autoSyncToggle").checked ? "none" : "block";
  }

  async function retrySyncKeys(keys) {
    if (!keys.length) return { ok: true, fail: 0 };
    el("status").textContent = "正在同步未同步内容…";
    const r = await sendToBilibiliTab({ type: "SYNC_KEYS", keys });
    if (!r?.ok) el("status").textContent = r?.error || "同步失败";
    else if (r.conflict)
      el("status").textContent = `仍有 ${r.failed} 集未同步（其中 ${r.conflict} 集存在冲突，请打开那一集处理）`;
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
    if (account.user && (await autoSyncOn())) {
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

  // 发给 tab 的 content script；未注入时请 background 自动注入后重试一次
  async function sendToTab(tabId, msg, { tryInject = true } = {}) {
    if (!isContextValid()) {
      markContextInvalidated();
      return null;
    }
    try {
      return await chrome.tabs.sendMessage(tabId, { ...msg, _fromBg: true });
    } catch {
      if (!tryInject) return null;
      try {
        const ensured = await chrome.runtime.sendMessage({ type: "KEBAN_ENSURE_CONTENT_SCRIPT", tabId });
        if (ensured?.ok) return await chrome.tabs.sendMessage(tabId, { ...msg, _fromBg: true });
      } catch {
        /* 扩展上下文失效或注入失败：忽略 */
      }
      return null;
    }
  }

  // 定向发送到当前 tab 的 content script（不走广播，避免多标签页干扰）
  async function send(msg) {
    let tab;
    try {
      [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    } catch {
      markContextInvalidated();
      return { ok: false, error: "扩展已更新，请刷新 B 站页面并重新打开侧边栏" };
    }
    if (!tab?.id) return { ok: false, error: "没有活动的标签页" };
    const r = await sendToTab(tab.id, msg, { tryInject: (tab.url || "").includes("bilibili.com") });
    return r ?? { ok: false, error: "内容脚本未注入，请刷新 B 站页面" };
  }

  // 本地数据存在扩展 origin 的 IndexedDB 里，经任意一个 B 站标签页的 content script 读取
  async function sendToBilibiliTab(msg) {
    const tabs = (await chrome.tabs.query({})).filter((t) => t.id && (t.url || "").includes("bilibili.com"));
    if (!tabs.length) return { ok: false, error: "请先打开任意 B 站页面后重试" };
    tabs.sort((a, b) => Number(b.active) - Number(a.active));
    for (const tab of tabs) {
      const r = await sendToTab(tab.id, msg);
      if (r) return r;
    }
    return { ok: false, error: "内容脚本未注入，请刷新已打开的 B 站页面后重试" };
  }

  // ---------- 数据刷新 ----------
  async function refresh() {
    hideNoteComposer();
    hideNotePopup();
    hideShotView();
    followSuspended = false;
    hideFollowBack();
    wasPlaying = false;
    flushReadingChunk();
    persistProgress(snapshotProgress());
    const prevKeyForView = lastInfo ? `${lastInfo.bvid}:${lastInfo.cid}` : null;
    const info = await send({ type: "GET_PAGE_INFO" });
    if (prevKeyForView && info?.ok && prevKeyForView !== `${info.bvid}:${info.cid}`) proofreadOpen = false;
    docActiveIdx = -1; // 换视频后重置段落高亮
    docExpanded = {}; // 换视频后重置段落展开状态
    fromPublic = { subtitle: false, document: false, outline: false };
    subsFromCloud = false;
    pageReady = false;
    playerState = null;
    docVisibleSec = 0;
    lastParaVisibleSec = 0;
    pendingRestoreProgress = null;
    restoredProgressKey = null;
    docHasPrevious = false;
    outlineHasPrevious = false;
    cloudUpdateInfo = null;
    interactedSinceRefresh = false;
    renderSyncBar();
    if (info?.ok) {
      lastInfo = info;
      if (info.pageToken) lastPageToken = info.pageToken;
      el("reloadPage").style.display = "none";
      el("video").textContent = `${info.part} · ${info.title}`;
      el("status").textContent = "已识别";
      el("status").title = "";
      const study = await send({ type: "GET_STUDY_STATE", bvid: info.bvid, cid: info.cid });
      if (study?.ok && !study.confirmed) {
        needsStudy = true;
        proofreadOpen = false;
        pageReady = false;
        subs = [];
        subsNeedLogin = false;
        notes = [];
        shots = [];
        job = null;
        noteEditingId = null;
        docSegments = null;
        outlineNodes = null;
        corrections = [];
        unresolved = [];
        qualityStatus = "ready";
        suspects = [];
        docStale = false;
        docStaleIgnored = false;
        outlineStale = false;
        docUnconfirmed = false;
        docManuallyEdited = false;
        outlineManuallyEdited = false;
        outlineEditing = false;
        outlineDraft = null;
        el("status").textContent = "未开始听课";
        el("status").title = "";
        render();
        updateSyncBadge();
        scheduleSyncStatusRefresh();
        return;
      }
      needsStudy = false;
      const r = await send({ type: "GET_SUBTITLES", bvid: info.bvid, cid: info.cid });
      if (r?.ok && r.subtitles?.length) {
        subs = r.subtitles;
        subsNeedLogin = false;
        fromPublic.subtitle = !!r.fromPublic;
        subsFromCloud = !!r.fromCloud;
        qualityStatus = r.qualityStatus || "ready";
        suspects = Array.isArray(r.suspects) ? r.suspects : [];
        el("status").textContent = r.fromCloud ? "字幕就绪（云端）" : "字幕就绪";
      } else if (r?.ok) {
        subs = [];
        subsNeedLogin = !!r.needLogin;
        fromPublic.subtitle = false;
        qualityStatus = "ready";
        suspects = [];
        el("status").textContent = r.needLogin ? "字幕需登录" : "无字幕";
      } else {
        subs = [];
        subsNeedLogin = false;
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
      docHasPrevious = !!d?.hasPrevious;
      corrections = d?.ok && Array.isArray(d.corrections) ? d.corrections : [];
      unresolved = d?.ok && Array.isArray(d.unresolved) ? d.unresolved : [];
      const o = await send({ type: "GET_OUTLINE", bvid: info.bvid, cid: info.cid });
      outlineNodes = o?.ok ? normalizeOutlineShape(o.nodes) : null;
      fromPublic.outline = !!o?.fromPublic;
      outlineStale = !!o?.stale;
      outlineManuallyEdited = !!o?.manuallyEdited;
      outlineHasPrevious = !!o?.hasPrevious;
      outlineEditing = false;
      outlineDraft = null;
      const nt = await send({ type: "GET_NOTES", bvid: info.bvid, cid: info.cid });
      notes = nt?.ok && Array.isArray(nt.notes) ? nt.notes : [];
      noteEditingId = null;
      const sh = await send({ type: "GET_SHOTS", bvid: info.bvid, cid: info.cid });
      shots = sh?.ok && Array.isArray(sh.shots) ? sh.shots : [];
      const jb = await send({ type: "GET_JOB", bvid: info.bvid, cid: info.cid });
      job = jb?.ok ? jb.job : null;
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
      needsStudy = false;
      proofreadOpen = false;
      el("status").textContent = info?.error || "未识别";
      el("status").title = info?.error || "";
      el("video").textContent = "未识别视频";
      el("reloadPage").style.display = "";
      subs = [];
      subsNeedLogin = false;
      notes = [];
      shots = [];
      job = null;
      noteEditingId = null;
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
        <button class="watch" data-del-sub="${i}" type="button">删除</button>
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
      <div class="sub-tip">字幕有缺失？下载音频 → 用转录工具（可人工校对）生成 SRT/VTT → 上传替换。替换后会清除已有纠错记录，文稿/纲要需重新生成，请及时更新以免引用错位。</div>
      <div id="dlLinks"></div>`;
    return hasSubs ? `${header}${suspectsHtml()}${lines}${tools}` : `${header}${tools}`;
  }

  const escHtml = (v) =>
    String(v ?? "").replace(
      /[&<>"']/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
    );

  function segTime(segmentId, fallbackTime) {
    if (Number.isFinite(fallbackTime)) return fallbackTime;
    if (!segmentId) return null;
    const hit = subs.find((s) => s && s.id === segmentId);
    return hit ? hit.t : null;
  }

  function seekVideoBtn(time) {
    if (!Number.isFinite(time)) return "";
    return `<button class="watch" data-seek-video="${time}" type="button">定位视频</button>`;
  }

  function unresolvedKind(u) {
    return u && (u.kind === "glossary" || u.kind === "concept") ? u.kind : "asr";
  }
  function unresolvedKindLabel(u) {
    return { asr: "字幕", glossary: "术语表", concept: "概念" }[unresolvedKind(u)];
  }
  function unresolvedItemHtml(u) {
    const kind = unresolvedKind(u);
    const t = segTime(u.source_segment_ids?.[0], u.time);
    const interps =
      kind === "asr" && Array.isArray(u.possible_interpretations)
        ? u.possible_interpretations.filter((x) => typeof x === "string" && x.trim())
        : [];
    const chips = interps.length
      ? `<div class="corr-interps">可能：${interps
          .map(
            (x) =>
              `<button class="watch" data-pick-interp="${escHtml(u.uid)}" data-interp="${escHtml(x)}" type="button">${escHtml(x)}</button>`,
          )
          .join(" ")}</div>`
      : "";
    const actions =
      kind === "asr"
        ? `<button class="watch" data-edit-unresolved="${escHtml(u.uid)}" type="button">改字</button><button class="watch" data-dismiss-unresolved="${escHtml(u.uid)}" type="button">保留原样</button>`
        : `<button class="watch" data-dismiss-unresolved="${escHtml(u.uid)}" type="button">保留原样</button>`;
    return `<div class="corr-item">
        <div class="corr-line"><span class="corr-tag unresolved">待核实 · ${unresolvedKindLabel(u)}</span>${t !== null ? `<span class="corr-time">${fmt(t)}</span>` : ""}${seekVideoBtn(t)}</div>
        <div class="corr-text">${escHtml(u.original_text)}</div>
        ${u.reason ? `<div class="corr-reason">${escHtml(u.reason)}</div>` : ""}
        ${chips}
        <div class="corr-actions">${actions}</div>
      </div>`;
  }
  function handledUnresolvedHtml(u) {
    const handled = u.status === "resolved";
    const t = segTime(u.source_segment_ids?.[0], u.time);
    return `<div class="corr-item">
        <div class="corr-line"><span class="corr-tag ${handled ? "ok" : "pending"}">${handled ? "已修改" : "保留原样"}</span><span>${unresolvedKindLabel(u)}</span>${t !== null ? `<span class="corr-time">${fmt(t)}</span>` : ""}${seekVideoBtn(t)}</div>
        <div class="corr-text">${escHtml(u.original_text)}</div>
        ${u.reason ? `<div class="corr-reason">${escHtml(u.reason)}</div>` : ""}
        <div class="corr-actions"><button class="watch" data-reopen-unresolved="${escHtml(u.uid)}" type="button">重新打开</button></div>
      </div>`;
  }

  function outlineUnresolvedList() {
    const list = Array.isArray(outlineNodes?.unresolved) ? outlineNodes.unresolved : [];
    return list.map((u, i) => ({ ...u, uid: u.uid || "u" + String(i + 1).padStart(3, "0") }));
  }
  function isOpenOutlineUnresolved(u) {
    return u.status !== "resolved" && u.status !== "dismissed";
  }
  function outlineUnresolvedKindLabel(u) {
    return { structure: "结构", attribution: "出处", concept: "概念", other: "其他" }[u.kind] || "其他";
  }
  function outlineUnresolvedItemHtml(u) {
    const t = timeOf(u.paragraph_ids);
    return `<div class="corr-item">
        <div class="corr-line"><span class="corr-tag unresolved">纲要待核实 · ${outlineUnresolvedKindLabel(u)}</span>${t ? `<span class="corr-time">${fmt(t.time)}</span>` : ""}${t ? `<button class="watch" data-t="${t.time}" type="button">观看</button>` : ""}</div>
        <div class="corr-text">${escHtml(u.text || "")}</div>
        ${u.reason ? `<div class="corr-reason">${escHtml(u.reason)}</div>` : ""}
        <div class="corr-actions"><button class="watch" data-outline-edit type="button">编辑纲要</button><button class="watch" data-resolve-outline-unresolved="${escHtml(u.uid)}" type="button">已核实</button></div>
      </div>`;
  }
  function handledOutlineUnresolvedHtml(u) {
    const handled = u.status === "resolved";
    const t = timeOf(u.paragraph_ids);
    return `<div class="corr-item">
        <div class="corr-line"><span class="corr-tag ${handled ? "ok" : "pending"}">${handled ? "已核实" : "保留原样"}</span><span>纲要 · ${outlineUnresolvedKindLabel(u)}</span>${t ? `<span class="corr-time">${fmt(t.time)}</span>` : ""}${t ? `<button class="watch" data-t="${t.time}" type="button">观看</button>` : ""}</div>
        <div class="corr-text">${escHtml(u.text || "")}</div>
        ${u.reason ? `<div class="corr-reason">${escHtml(u.reason)}</div>` : ""}
        <div class="corr-actions"><button class="watch" data-reopen-outline-unresolved="${escHtml(u.uid)}" type="button">重新打开</button></div>
      </div>`;
  }

  function correctionsHtml(tab = "pending") {
    const active = corrections
      .filter((c) => c.status === "applied" || c.status === "confirmed")
      .map((c) => ({ c, t: segTime(c.segmentId, c.time) }))
      .sort((a, b) => {
        const ta = Number.isFinite(a.t) ? a.t : Infinity;
        const tb = Number.isFinite(b.t) ? b.t : Infinity;
        if (ta !== tb) return ta - tb;
        return (Number(a.c.id) || 0) - (Number(b.c.id) || 0);
      })
      .map((x) => x.c);
    const corrItemHtml = (c) => {
      const confirmed = c.status === "confirmed";
      const t = segTime(c.segmentId, c.time);
      const source = c.origin === "glossary" ? "术语表" : c.origin === "user" ? "手动" : "模型";
      return `<div class="corr-item">
        <div class="corr-line"><span class="corr-tag ${confirmed ? "ok" : "pending"}">${confirmed ? "已确认" : "待确认"}</span>${t !== null ? `<span class="corr-time">${fmt(t)}</span>` : ""}${seekVideoBtn(t)}<span class="corr-source">${source}</span></div>
        <div class="corr-text"><span class="corr-before">${escHtml(c.before)}</span> → <span class="corr-after">${escHtml(c.after)}</span></div>
        ${c.reason ? `<div class="corr-reason">${escHtml(c.reason)}</div>` : ""}
        <div class="corr-actions">${confirmed ? "" : `<button class="watch" data-confirm-corr="${c.id}" type="button">确认</button>`}<button class="watch" data-edit-corr="${c.id}" type="button">改字</button><button class="watch" data-reject-corr="${c.id}" type="button">撤销</button></div>
      </div>`;
    };
    const unresolvedOpen = unresolved.filter(isOpenUnresolved);
    const unresolvedHandled = unresolved.filter((u) => !isOpenUnresolved(u));
    if (tab === "done") {
      const doneCorr = active.filter((c) => c.status === "confirmed");
      const body = `${doneCorr.map(corrItemHtml).join("")}${unresolvedHandled.map(handledUnresolvedHtml).join("")}`;
      return body || '<div class="empty">暂无已处理记录</div>';
    }
    const pendingCorr = active.filter((c) => c.status === "applied");
    const tip = pendingCorr.length
      ? '<div class="sub-tip">AI 已自动修改本地字幕，确认无误点确认，改错点撤销</div>'
      : "";
    const body = `${pendingCorr.map(corrItemHtml).join("")}${unresolvedOpen.map(unresolvedItemHtml).join("")}`;
    return body ? `${tip}${body}` : '<div class="empty">待处理已清空，可切到「已处理」查看或撤回</div>';
  }

  // 仅在 docSegments 存在时调用（无文稿的生成引导在 render() 的听课分支）
  function docSegmentsHtml() {
    return `
      <div class="card-meta">AI 整理 · 点击「观看」定位 · 「展开」看全文${fromPublic.document ? " · 来源：公开版" : ""}${docStale && !docStaleIgnored ? ' <span class="stale-mark">待更新</span>' : ""}${docUnconfirmed ? ' <span class="stale-mark">基于未确认字幕</span>' : ""}${docManuallyEdited ? ' <span class="stale-mark">已手动修改</span>' : ""}
        <button class="btn" id="regenContent" data-gen="doc" type="button">重新生成文稿</button>
        ${docHasPrevious ? '<button class="btn" id="restorePrevious" type="button">恢复上一版</button>' : ""}
        <button class="btn" id="exportDoc" type="button">导出 Markdown</button>
      </div>
      ${docStale && !docStaleIgnored ? `<div class="stale-hint"><span>现在的文稿基于旧字幕生成，请及时重新生成，否则引用定位可能错位</span><button class="watch" id="staleRegen" data-gen="doc" type="button">重新生成</button><button class="watch" id="ignoreDocStale" type="button">忽略</button></div>` : ""}
      ${docSegments
        .map((d, i) => {
          const open = docExpanded[i] === true;
          return `
        <div class="doc-line${open ? " expanded" : ""}${i === docActiveIdx ? " active" : ""}${d.fallback ? " fallback" : ""}" data-doc-idx="${i}">
          <div class="doc-title">${d.title}${d.fallback ? ' <span class="stale-mark">未整理</span>' : ""} <button class="watch" data-dt="${d.start}" type="button">观看</button> <button class="watch" data-doc-toggle="${i}" type="button">${open ? "收起" : "展开"}</button> <button class="watch" data-edit-doc="${i}" type="button">编辑</button>${d.fallback ? ` <button class="watch" data-repair-doc="${i}" type="button">重新整理</button> <button class="watch" data-delete-doc="${i}" type="button">删除</button>` : ""}${docNoteMarksHtml(d.paragraph_id)}</div>
          <div class="card-meta">${fmt(d.start)}–${fmt(d.end)}</div>
          <div class="card-body doc-body">${renderDocBody(d)}</div>
        </div>`;
        })
        .join("")}
      ${proofreadEntryHtml()}`;
  }

  function proofreadEntryHtml() {
    if (!corrections.length && !unresolved.length) return "";
    const pendingCorr = corrections.filter((c) => c.status === "applied").length;
    const openUnresolved = unresolved.filter(isOpenUnresolved).length;
    const parts = [];
    if (pendingCorr) parts.push(`${pendingCorr} 条待确认`);
    if (openUnresolved) parts.push(`${openUnresolved} 处待核实`);
    const label = parts.length ? `纠错与存疑 · ${parts.join(" · ")}` : "纠错与存疑";
    return `<div class="corr-entry"><button class="watch" data-open-proofread type="button">${label} ›</button></div>`;
  }

  function proofreadViewHtml() {
    const pendingCount =
      corrections.filter((c) => c.status === "applied").length + unresolved.filter(isOpenUnresolved).length;
    const doneCount =
      corrections.filter((c) => c.status === "confirmed").length +
      unresolved.filter((u) => !isOpenUnresolved(u)).length;
    const tab = proofreadTab === "done" ? "done" : "pending";
    return `<div class="proofread-head">
        <div class="proofread-bar">
          <button class="btn" id="proofreadBack" type="button">← 返回</button>
          <span class="proofread-title">校对 · 纠错与存疑</span>
        </div>
        <div class="proofread-tabs">
          <button class="proofread-tab${tab === "pending" ? " active" : ""}" data-proofread-tab="pending" type="button">待处理 ${pendingCount}</button>
          <button class="proofread-tab${tab === "done" ? " active" : ""}" data-proofread-tab="done" type="button">已处理 ${doneCount}</button>
        </div>
      </div>
      <div class="card">${correctionsHtml(tab)}</div>`;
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
      if (d.fallback) lines.push("", "> 未整理：本段为原始字幕，尚未经 AI 整理");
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
    if (s.theme) lines.push("## 本集主题", "", s.theme, "");
    if (s.core_question?.question) {
      lines.push(
        "## 本集核心问题",
        "",
        `- ${s.core_question.question}${timeRange(s.core_question.paragraph_ids)}${srcLabel(s.core_question.source_type)}`,
        "",
      );
    }
    if (s.sections?.length) {
      lines.push("## 授课思路", "");
      const walk = (nodes, prefix) => {
        nodes.forEach((n, i) => {
          const num = prefix ? `${prefix}.${i + 1}` : `${i + 1}`;
          lines.push(`### ${num}. ${n.title}${timeRange(n.paragraph_ids)}${srcLabel(n.source_type)}`);
          if (n.question) lines.push(`> ${n.question}`);
          if (n.content) {
            lines.push("");
            n.content.split("\n").forEach((t) => t.trim() && lines.push(t.trim()));
          }
          lines.push("");
          walk(n.children || [], num);
        });
      };
      walk(s.sections, "");
    }
    if (s.unresolved?.length) {
      lines.push("## 纲要待核实", "");
      s.unresolved.forEach((u) => {
        lines.push(`- ${u.text}${timeRange(u.paragraph_ids)}——${u.reason || ""}`);
      });
      lines.push("");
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

  // 纲要结构归一：新结构（theme / sections 树）直接用；旧扁平结构转成新结构（ADR 0013 §3.5）
  function normalizeOutlineShape(o) {
    if (!o || typeof o !== "object" || Array.isArray(o)) return null;
    if (Array.isArray(o.sections)) return o;
    if (!("argument_structure" in o) && !("one_sentence_summary" in o)) return null;
    const cqs = Array.isArray(o.core_questions) ? o.core_questions : [];
    const primary = cqs.find((q) => q && q.importance === "primary") || cqs[0];
    const pos = o.course_position || {};
    return {
      theme: o.one_sentence_summary || "",
      core_question: primary
        ? {
            question: primary.question || "",
            source_type: primary.source_type === "explicit" ? "explicit" : "inferred",
            paragraph_ids: Array.isArray(primary.paragraph_ids) ? primary.paragraph_ids : [],
          }
        : null,
      course_position: {
        position: pos.description && pos.description !== "unknown" ? pos.description : "",
        role: "",
        relation_to_previous: Array.isArray(pos.relation_to_previous) ? pos.relation_to_previous : [],
        relation_to_following: Array.isArray(pos.relation_to_following) ? pos.relation_to_following : [],
        source_type: pos.source_type === "explicit" ? "explicit" : "catalog_inferred",
        paragraph_ids: [],
      },
      sections: (o.argument_structure?.nodes || []).map((n) => ({
        title: n.title || "",
        content: n.content || "",
        source_type: n.source_type === "explicit" ? "explicit" : "inferred",
        paragraph_ids: Array.isArray(n.paragraph_ids) ? n.paragraph_ids : [],
        children: [],
      })),
      omitted_paragraphs: [],
      unresolved: [],
    };
  }

  // 新格式核心纲要：本集主题 + 核心问题 + 授课思路树（可展开/收起），时间由 paragraph_ids 反查精读文稿段落
  function outlineTimeHtml(ids) {
    const t = timeOf(ids);
    return t
      ? `<div class="card-meta">${fmt(t.time)}–${fmt(t.end)} <button class="watch" data-t="${t.time}" type="button">观看</button></div>`
      : "";
  }

  function outlineNodeHtml(n) {
    const kids = Array.isArray(n.children) ? n.children : [];
    return `<details class="outline-node" open>
      <summary>
        <span class="doc-title">${escHtml(n.title || "")}${srcMark(n.source_type)}</span>
        ${n.question ? `<span class="outline-q">${escHtml(n.question)}</span>` : ""}
      </summary>
      <div class="outline-node-body">
        ${n.content ? `<div class="card-body">${escHtml(n.content)}</div>` : ""}
        ${outlineTimeHtml(n.paragraph_ids)}
        ${kids.length ? `<div class="outline-children">${kids.map((c) => outlineNodeHtml(c)).join("")}</div>` : ""}
      </div>
    </details>`;
  }

  function outlineStructuredHtml(s) {
    const parts = [];
    parts.push(
      `<div class="doc-line"><div class="doc-title">本集主题</div><div class="card-body">${escHtml(s.theme || "")}</div></div>`,
    );
    const q = s.core_question;
    if (q?.question) {
      parts.push(`<div class="chapter-title">本集核心问题</div>
        <div class="doc-line"><div class="doc-title">${escHtml(q.question)}${srcMark(q.source_type)}</div>${outlineTimeHtml(q.paragraph_ids)}</div>`);
    }
    if (s.sections?.length) {
      parts.push(`<div class="chapter-title">授课思路</div>${s.sections.map((n) => outlineNodeHtml(n)).join("")}`);
    }
    const allUnresolved = outlineUnresolvedList();
    const openUnresolved = allUnresolved.filter(isOpenOutlineUnresolved);
    const doneUnresolved = allUnresolved.filter((u) => !isOpenOutlineUnresolved(u));
    if (allUnresolved.length) {
      const items = outlineUnresolvedOpen
        ? `<div class="fold-body">${openUnresolved.map(outlineUnresolvedItemHtml).join("")}${doneUnresolved.map(handledOutlineUnresolvedHtml).join("")}</div>`
        : "";
      const label = openUnresolved.length
        ? `纲要待核实 ${openUnresolved.length} 条`
        : `纲要已核实 ${doneUnresolved.length} 条`;
      parts.push(
        `<div class="outline-unresolved"><button class="outline-unresolved-head fold-toggle" id="outlineUnresolvedToggle" type="button"><span>${label}</span><span class="fold-arrow">${outlineUnresolvedOpen ? "▾" : "▸"}</span></button>${items}</div>`,
      );
    }
    return parts.join("");
  }

  function outlineNodeAt(root, path) {
    if (path === "" || path == null) return null;
    const idx = String(path).split(".").map(Number);
    let list = root.sections || [];
    let node = null;
    for (let i = 0; i < idx.length; i++) {
      node = list[idx[i]];
      if (!node) return null;
      if (i < idx.length - 1) list = node.children || [];
    }
    return node;
  }

  function outlineTextInput(path, prop, value, placeholder = "", multiline = false) {
    const attrs = `data-o-node="${path}" data-o-prop="${prop}"`;
    if (multiline) {
      return `<textarea class="outline-input" ${attrs} rows="2" placeholder="${escHtml(placeholder)}">${escHtml(value)}</textarea>`;
    }
    return `<input class="outline-input" ${attrs} value="${escHtml(value)}" placeholder="${escHtml(placeholder)}">`;
  }

  function outlineSourceSelect(path, prop, value) {
    return `<select class="outline-select" data-o-node="${path}" data-o-prop="${prop}">
      <option value="explicit"${value !== "inferred" ? " selected" : ""}>老师明确说出</option>
      <option value="inferred"${value === "inferred" ? " selected" : ""}>整理者归纳</option>
    </select>`;
  }

  function outlineEditNodeHtml(n, path) {
    const kids = Array.isArray(n.children) ? n.children : [];
    return `<div class="outline-edit-node">
      <div class="outline-edit-item">
        ${outlineTextInput(path, "title", n.title || "", "标题")}
        ${outlineTextInput(path, "question", n.question || "", "问题（可选，content 要能回答它）")}
        ${outlineTextInput(path, "content", n.content || "", "内容", true)}
        <div class="outline-edit-row">
          ${outlineSourceSelect(path, "source_type", n.source_type)}
          <button class="watch" data-o-add="${path}" type="button">+ 子节点</button>
          <button class="watch" data-o-del="${path}" type="button">删除</button>
        </div>
      </div>
      ${kids.map((c, i) => outlineEditNodeHtml(c, `${path}.${i}`)).join("")}
    </div>`;
  }

  function outlineEditHtml(d) {
    const cq = d.core_question || {};
    const pos = d.course_position || {};
    return [
      `<div class="outline-edit-section"><div class="outline-edit-title">本集主题</div><textarea class="outline-input" data-o-field="theme" rows="2">${escHtml(d.theme || "")}</textarea></div>`,
      `<div class="outline-edit-section"><div class="outline-edit-title">本集核心问题</div>
        <input class="outline-input" data-o-cq="question" value="${escHtml(cq.question || "")}">
        <div class="outline-edit-row"><select class="outline-select" data-o-cq="source_type">
          <option value="explicit"${cq.source_type !== "inferred" ? " selected" : ""}>老师明确说出</option>
          <option value="inferred"${cq.source_type === "inferred" ? " selected" : ""}>整理者归纳</option>
        </select></div></div>`,
      `<div class="outline-edit-section"><div class="outline-edit-title">课程位置</div>
        <input class="outline-input" data-o-pos="position" value="${escHtml(pos.position || "")}" placeholder="本集在课程里的位置">
        <input class="outline-input" data-o-pos="role" value="${escHtml(pos.role || "")}" placeholder="本集在课程里的作用"></div>`,
      `<div class="outline-edit-section"><div class="outline-edit-title">授课思路</div>
        ${(d.sections || []).map((n, i) => outlineEditNodeHtml(n, String(i))).join("")}
        <button class="btn" data-o-add="" type="button">+ 添加主要部分</button></div>`,
    ].join("");
  }

  function syncOutlineDraftFromDom() {
    if (!outlineDraft) return;
    const themeEl = document.querySelector('[data-o-field="theme"]');
    if (themeEl) outlineDraft.theme = themeEl.value;
    const cqQ = document.querySelector('[data-o-cq="question"]');
    const cqS = document.querySelector('[data-o-cq="source_type"]');
    if (cqQ || cqS) {
      outlineDraft.core_question = {
        question: cqQ ? cqQ.value : outlineDraft.core_question?.question || "",
        source_type: cqS ? cqS.value : outlineDraft.core_question?.source_type || "inferred",
        paragraph_ids: outlineDraft.core_question?.paragraph_ids || [],
      };
    }
    document.querySelectorAll("[data-o-pos]").forEach((inp) => {
      outlineDraft.course_position = { ...(outlineDraft.course_position || {}), [inp.dataset.oPos]: inp.value.trim() };
    });
    document.querySelectorAll("[data-o-node][data-o-prop]").forEach((inp) => {
      const node = outlineNodeAt(outlineDraft, inp.dataset.oNode);
      if (node) node[inp.dataset.oProp] = inp.value;
    });
  }

  function outlineHtml() {
    if (!outlineNodes)
      return `
      <div class="gen-area">
        <div class="empty">该视频尚未生成核心纲要</div>
        <button class="btn" id="genContent" data-gen="${docSegments ? "outline" : "all"}" type="button">${docSegments ? "生成核心纲要" : "生成精读文稿与核心纲要"}</button>
        ${noApiKeyHintHtml()}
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
      <div class="card-meta">AI 提炼 · 点击「观看」定位${fromPublic.outline ? " · 来源：公开版" : ""}${outlineStale ? ' <span class="stale-mark">待更新</span>' : ""}${outlineManuallyEdited ? ' <span class="stale-mark">已手动修改</span>' : ""} <button class="btn" id="editOutline" type="button">编辑</button> <button class="btn" id="regenContent" data-gen="outline" type="button">重新生成纲要</button> ${outlineHasPrevious ? '<button class="btn" id="restorePrevious" type="button">恢复上一版</button>' : ""} <button class="btn" id="exportOutline" type="button">导出 Markdown</button></div>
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
  function docNoteMarksHtml(paragraphId) {
    if (!paragraphId) return "";
    const counts = {};
    for (const n of notes) {
      if (n.paragraphId === paragraphId) counts[n.kind] = (counts[n.kind] || 0) + 1;
    }
    const parts = Object.entries(counts).map(
      ([kind, c]) => `<span class="${kind}">${NOTE_KINDS[kind]?.mark || ""}${c > 1 ? " " + c : ""}</span>`,
    );
    return parts.length ? `<span class="note-para-marks">${parts.join("")}</span>` : "";
  }

  function renderDocBody(seg) {
    const raw = String(seg.body || seg.content || "");
    const list = notes.filter((n) => n.paragraphId && n.paragraphId === seg.paragraph_id && n.quote);
    if (!list.length) return escHtml(raw);
    const ranges = [];
    for (const n of list) {
      let s = Number.isInteger(n.quoteStart) ? n.quoteStart : -1;
      let e = Number.isInteger(n.quoteEnd) ? n.quoteEnd : -1;
      if (!(s >= 0 && e <= raw.length && e > s && raw.slice(s, e) === n.quote)) {
        s = raw.indexOf(n.quote);
        e = s >= 0 ? s + n.quote.length : -1;
      }
      if (s >= 0 && e > s) ranges.push({ s, e, kind: n.kind, id: n.id });
    }
    if (!ranges.length) return escHtml(raw);
    ranges.sort((a, b) => a.s - b.s || b.e - a.e);
    let html = "";
    let pos = 0;
    for (const r of ranges) {
      if (r.s < pos) continue;
      html += escHtml(raw.slice(pos, r.s));
      html += `<mark class="doc-mark ${r.kind}" data-note-id="${r.id}">${escHtml(raw.slice(r.s, r.e))}</mark>`;
      pos = r.e;
    }
    return html + escHtml(raw.slice(pos));
  }

  function notesCardHtml() {
    if (!notes.length) return "";
    const items = notes
      .map((n) => {
        const meta = NOTE_KINDS[n.kind] || { label: n.kind, mark: "" };
        const editing = noteEditingId === n.id;
        const resolved = n.kind === "question" && n.status === "resolved";
        const paraTitle =
          n.paragraphTitle || (docSegments || []).find((d) => d.paragraph_id === n.paragraphId)?.title || "";
        const textHtml = editing
          ? `<div class="note-edit-row"><textarea id="noteEditInput" rows="2" placeholder="${escHtml(meta.placeholder || "补充文字（可选）")}">${escHtml(n.text || "")}</textarea><button class="btn" data-note-save="${n.id}" type="button">保存</button><button class="btn" data-note-cancel="${n.id}" type="button">取消</button></div>`
          : n.text
            ? `<div class="note-text">${escHtml(n.text)}</div>`
            : "";
        const actions = editing
          ? ""
          : `<div class="note-actions">
              ${n.kind === "question" ? `<button data-note-resolve="${n.id}" type="button">${resolved ? "重新打开" : "标为已解决"}</button>` : ""}
              <button data-note-edit="${n.id}" type="button">${n.text ? meta.editLabel : meta.addLabel}</button>
              <button data-note-menu="${n.id}" type="button" title="更多">⋯</button>
              ${resolved ? '<span class="note-muted">已解决</span>' : ""}
            </div>`;
        return `<div class="note-item${resolved ? " resolved" : ""}">
          <div class="note-head">
            <span class="note-badge ${n.kind}">${meta.mark} ${meta.label}</span>
            <button class="note-time" data-t="${Number(n.time) || 0}" type="button">${fmt(Number(n.time) || 0)}</button>
            ${paraTitle ? `<span class="note-para">${escHtml(paraTitle)}</span>` : ""}
          </div>
          ${n.quote ? `<div class="note-quote">${escHtml(n.quote)}</div>` : ""}
          ${textHtml}${actions}
        </div>`;
      })
      .join("");
    return `<div class="card" id="notesCard"><div class="card-head">本集笔记 <span class="card-meta" style="margin:0;font-weight:400">${notes.length} 条</span></div>${items}</div>`;
  }

  function hideNoteComposer() {
    noteComposerId = null;
    const box = el("noteComposer");
    if (box) box.style.display = "none";
  }

  function showNoteComposer(id, kind, rect) {
    noteComposerId = id;
    el("noteComposerTitle").textContent = `记为${noteLabel(kind)}`;
    const input = el("noteComposerInput");
    input.value = "";
    input.placeholder = NOTE_KINDS[kind]?.placeholder || "补充文字（可选）";
    input.dataset.paused = "";
    const box = el("noteComposer");
    box.style.display = "block";
    box.style.left = `${Math.max(8, Math.min(window.innerWidth - 248, rect.left))}px`;
    box.style.top = `${Math.max(8, Math.min(window.innerHeight - 150, rect.bottom + 6))}px`;
  }

  async function saveComposerText() {
    if (!noteComposerId) return;
    const id = noteComposerId;
    const text = el("noteComposerInput").value.trim();
    hideNoteComposer();
    if (!text) return;
    const r = await send({ type: "UPDATE_NOTE", id, patch: { text } });
    if (r?.ok) {
      notes = Array.isArray(r.notes) ? r.notes : notes;
      render();
    } else {
      el("status").textContent = (r && r.error) || "保存失败";
    }
  }

  function hideNotePopup() {
    notePopupId = null;
    notePopupEditing = false;
    const box = el("notePopup");
    if (box) box.style.display = "none";
  }

  function positionNotePopup(rect) {
    const box = el("notePopup");
    box.style.display = "block";
    const h = box.offsetHeight || 120;
    const top = rect.top - h - 8 >= 8 ? rect.top - h - 8 : Math.min(window.innerHeight - h - 8, rect.bottom + 8);
    box.style.left = `${Math.max(8, Math.min(window.innerWidth - 248, rect.left))}px`;
    box.style.top = `${Math.max(8, top)}px`;
  }

  function renderNotePopup() {
    const n = notes.find((x) => x.id === notePopupId);
    if (!n) {
      hideNotePopup();
      return;
    }
    const meta = NOTE_KINDS[n.kind] || {
      label: n.kind,
      mark: "",
      placeholder: "补充文字（可选）",
      addLabel: "补充",
      editLabel: "修改",
    };
    const badge = el("notePopupBadge");
    badge.className = `note-badge ${n.kind}`;
    badge.textContent = `${meta.mark} ${meta.label}`;
    const timeBtn = el("notePopupTime");
    timeBtn.textContent = fmt(Number(n.time) || 0);
    timeBtn.dataset.t = String(Number(n.time) || 0);
    const quoteEl = el("notePopupQuote");
    quoteEl.textContent = n.quote || "";
    quoteEl.style.display = n.quote ? "block" : "none";
    const textEl = el("notePopupText");
    textEl.textContent = n.text || "（还没补充文字）";
    textEl.className = n.text ? "note-text" : "note-text note-empty-text";
    const resolved = n.kind === "question" && n.status === "resolved";
    const resolveBtn = el("notePopupResolve");
    resolveBtn.style.display = n.kind === "question" ? "" : "none";
    resolveBtn.textContent = resolved ? "重新打开" : "标为已解决";
    el("notePopupEditBtn").textContent = n.text ? meta.editLabel : meta.addLabel;
    const editing = notePopupEditing;
    el("notePopupEditBox").style.display = editing ? "block" : "none";
    el("notePopupActions").style.display = editing ? "none" : "flex";
    textEl.style.display = editing ? "none" : "block";
    if (editing) {
      const input = el("notePopupInput");
      input.placeholder = meta.placeholder || "补充文字（可选）";
      input.value = n.text || "";
    }
  }

  function showNotePopup(id, rect) {
    if (!notes.some((x) => x.id === id)) return;
    hideNoteComposer();
    hideNotePopup();
    notePopupId = id;
    notePopupEditing = false;
    renderNotePopup();
    positionNotePopup(rect);
  }

  async function updateNoteAndRender(id, patch, { hidePopup = false } = {}) {
    const r = await send({ type: "UPDATE_NOTE", id, patch });
    if (!r?.ok) {
      el("status").textContent = (r && r.error) || "保存失败";
      return;
    }
    notes = Array.isArray(r.notes) ? r.notes : notes;
    render();
    if (hidePopup) hideNotePopup();
    else renderNotePopup();
  }

  async function deleteNoteAndRender(id) {
    const r = await send({ type: "DELETE_NOTE", id });
    if (!r?.ok) {
      el("status").textContent = (r && r.error) || "删除失败";
      return;
    }
    notes = Array.isArray(r.notes) ? r.notes : notes;
    hideNotePopup();
    el("status").textContent = "已删除";
    render();
  }

  function shotsCardHtml() {
    if (!shots.length) return "";
    const items = shots
      .map(
        (s) =>
          `<button class="shot-item" data-shot-view="${s.id}" type="button" title="查看画面"><img src="${s.image}" alt="" /><span class="shot-time">${fmt(Number(s.time) || 0)}</span></button>`,
      )
      .join("");
    return `<div class="card" id="shotsCard"><div class="card-head">本集画面 <span class="card-meta" style="margin:0;font-weight:400">${shots.length} 张</span></div><div class="shot-grid">${items}</div></div>`;
  }

  function hideShotView() {
    shotViewId = null;
    const mask = el("shotView");
    if (mask) mask.style.display = "none";
  }

  function showShotView(id) {
    const s = shots.find((x) => x.id === id);
    if (!s) return;
    shotViewId = id;
    el("shotViewImg").src = s.image;
    el("shotViewMeta").textContent = `${fmt(Number(s.time) || 0)}${s.paragraphTitle ? " · " + s.paragraphTitle : ""}`;
    el("shotView").style.display = "flex";
  }

  async function deleteShotById(id) {
    const r = await send({ type: "DELETE_SHOT", id });
    if (r?.ok) {
      shots = Array.isArray(r.shots) ? r.shots : shots;
      hideShotView();
      render();
    } else {
      el("status").textContent = (r && r.error) || "删除失败";
    }
  }

  async function takeShot() {
    el("status").textContent = "正在截取画面…";
    const r = await send({ type: "TAKE_SHOT" });
    if (!r?.ok) {
      el("status").textContent = (r && r.error) || "截屏失败";
      return;
    }
    shots = Array.isArray(r.shots) ? r.shots : shots;
    el("status").textContent = "已截下当前画面";
    render();
  }

  async function saveNoteFromSelection(kind) {
    if (!docSel || !docSegments) return;
    const seg = docSegments[docSel.docIdx];
    const { text: quote, start, end, rect } = docSel;
    el("docSelBar").style.display = "none";
    docSel = null;
    window.getSelection()?.removeAllRanges();
    const r = await send({
      type: "SAVE_NOTE",
      note: {
        kind,
        quote,
        quoteStart: Number.isInteger(start) ? start : null,
        quoteEnd: Number.isInteger(end) ? end : null,
        paragraphId: seg?.paragraph_id || null,
        paragraphTitle: seg?.title || null,
        time: Number(seg?.start) || 0,
      },
    });
    if (r?.ok) {
      notes = Array.isArray(r.notes) ? r.notes : notes;
      el("status").textContent = `已记为${noteLabel(kind)}`;
      render();
      // 重点多数是纯高亮划线，不弹输入框（碍事）；疑问/想法更常需要当场写，仍弹输入框
      if (r.id != null && rect && kind !== "keypoint") showNoteComposer(r.id, kind, rect);
    } else {
      el("status").textContent = (r && r.error) || "记录失败";
    }
  }

  async function saveNoteText(id) {
    const ta = el("noteEditInput");
    const text = ta ? ta.value.trim() : "";
    const r = await send({ type: "UPDATE_NOTE", id, patch: { text } });
    noteEditingId = null;
    if (r?.ok) notes = Array.isArray(r.notes) ? r.notes : notes;
    else el("status").textContent = (r && r.error) || "保存失败";
    render();
  }

  async function toggleNoteResolved(id) {
    const n = notes.find((x) => x.id === id);
    if (!n) return;
    const r = await send({ type: "UPDATE_NOTE", id, patch: { status: n.status === "resolved" ? "open" : "resolved" } });
    if (r?.ok) {
      notes = Array.isArray(r.notes) ? r.notes : notes;
      render();
    }
  }

  function updateSceneBar() {
    document.querySelectorAll("#sceneSeg .tab").forEach((t) => t.classList.toggle("active", t.dataset.scene === scene));
    const btn = el("videoSubToggle");
    const label = el("videoSubLabel");
    if (!btn || !label) return;
    const available = subs.length > 0;
    btn.classList.toggle("disabled", !available);
    btn.classList.toggle("on", available && videoSubsOn);
    if (!available) {
      label.textContent = "视频字幕 · 无字幕";
      btn.title = subsNeedLogin
        ? "本集字幕需登录 B 站后获取，或在听课里上传 SRT/VTT"
        : "本集暂无字幕，可在听课里上传 SRT/VTT 后使用";
    } else {
      label.textContent = videoSubsOn ? "视频字幕 · 开" : "视频字幕 · 关";
      btn.title = "控制叠加在视频画面上的字幕层";
    }
  }

  function render() {
    const body = el("body");
    const selBar = el("docSelBar");
    if (selBar) selBar.style.display = "none";
    if (needsStudy) {
      hideFollowBack();
      el("sceneBar").style.display = "none";
      el("playBar").style.display = "flex";
      updatePlayBar();
      body.innerHTML = `
        <div class="card">
          <div class="card-head">开始听课</div>
          <div class="card-body">这门课还没开始听课。点工具栏「课伴」图标，或点下方按钮开始；开始后课伴会获取这一集的字幕并记入本机课程内容，同一门课的其他分集以后打开也会直接加载。<br />已登录且自动同步开启时，云端已有这一集的内容会自动载入。</div>
          <div class="gen-area"><button class="acc-submit" id="startStudy" type="button">开始听课</button></div>
        </div>`;
      return;
    }
    el("sceneBar").style.display = proofreadOpen ? "none" : "flex";
    el("playBar").style.display = pageReady ? "flex" : "none";
    updatePlayBar();
    updateSceneBar();
    if (proofreadOpen) {
      hideFollowBack();
      el("body").innerHTML = proofreadViewHtml();
      fitExpandButtons();
      applyPendingProgress();
      return;
    }
    if (scene === "review") {
      hideFollowBack();
      const outlineJob = jobForOutline();
      const outlineCard =
        !outlineNodes && outlineJob
          ? `<div class="card"><div class="card-head">核心纲要</div>${jobProgressCardHtml()}</div>`
          : `<div class="card"><div class="card-head">核心纲要</div>${outlineNodes ? jobBannerHtml() : ""}${outlineHtml()}</div>`;
      body.innerHTML = `${outlineCard}${notesCardHtml()}${shotsCardHtml()}`;
    } else {
      let docCard;
      if (docSegments) {
        docCard = `<div class="card-head">精读文稿 <button class="btn" id="docFontBtn" type="button" title="文稿字号（小 / 中 / 大）">字号</button></div>${jobBannerHtml()}${docSegmentsHtml()}`;
      } else if (job) {
        docCard = `<div class="card-head">精读文稿</div>${jobProgressCardHtml()}`;
      } else {
        docCard = `
            <div class="card-head">精读文稿 <button class="btn" id="genContent" data-gen="document" type="button">生成</button></div>
            <div class="card-meta">由 AI 从字幕整理 · 点击「观看」定位</div>
            <div class="card-body">点击「生成」整理当前视频的授课实录；生成并确认后再生成核心纲要。</div>
            ${noApiKeyHintHtml()}`;
      }
      body.innerHTML = `
          <div class="card" id="docCard">${docCard}</div>
          ${notesCardHtml()}
          ${shotsCardHtml()}
          <div id="subs">${subsHtml()}</div>`;
    }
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
      closeMenu();
      el("accHint").textContent = "";
      el("accPassword").value = "";
      el("accCode").value = "";
      renderAccount();
      await refresh();
    } catch (e) {
      el("accHint").textContent = e.message;
    } finally {
      submit.disabled = false;
      submit.textContent = orig;
    }
  }

  function renderAccount() {
    updateMenuIndicators();
    el("menuAccountLabel").textContent = account.user ? "账户" : "登录";
    el("menuAccountSub").textContent = account.user ? account.user.email || "" : "";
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

  function pendingSyncKeys() {
    if (!syncState.hasTab) return [];
    return Array.from(new Set([...syncState.pendingKeys, ...syncState.failedKeys, ...syncState.conflictKeys]));
  }

  async function handleLogoutClick() {
    if (!account.user) return;
    await refreshSyncStatus();
    const pending = pendingSyncKeys();
    if (!pending.length) return logoutAndClear();
    el("logoutTitle").textContent = `还有 ${pending.length} 集未同步`;
    el("logoutText").textContent =
      "退出登录默认会清掉本机的课程内容，只保留 API Key 等设置。\n\n选择「传完再退」会先上传未同步内容；选择「仍然退出、保留本机内容」会保留本机数据，以后登录任意账号，这些内容会归到该账号名下。";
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
      : r?.conflict
        ? `仍有 ${r.failed || keys.length} 集未同步（其中 ${r.conflict} 集存在冲突，请打开那一集处理）`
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
    closeMenu();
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
      "keban_synced_user",
      "keban_synced_users",
      "keban_clear_pending",
    ]);
    if (!r?.ok) await chrome.storage.local.set({ keban_clear_pending: true });
    account.user = null;
    authExpired = false;
    closeMenu();
    lastInfo = null;
    subs = [];
    docSegments = null;
    outlineNodes = null;
    corrections = [];
    unresolved = [];
    docStale = false;
    docStaleIgnored = false;
    outlineStale = false;
    docHasPrevious = false;
    outlineHasPrevious = false;
    renderAccount();
    await refresh();
    el("status").textContent = "已退出登录，本机课程内容已清除";
  }

  // 全量同步：把本地待同步的资料逐集上传（与自动同步共用同一套基准版本判断）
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
      let ok = 0;
      let fail = 0;
      let conflict = 0;
      let unauthorized = false;
      for (const [i, key] of keys.entries()) {
        btn.textContent = `正在同步 ${i + 1}/${keys.length}…`;
        el("status").textContent = `正在同步 ${i + 1}/${keys.length}…`;
        const res = await sendToBilibiliTab({ type: "SYNC_KEYS", keys: [key], reportSeries: i === 0 });
        if (res?.unauthorized) {
          unauthorized = true;
          break;
        }
        if (res?.ok && !res.failed) {
          ok++;
        } else {
          fail++;
          if (res?.conflict) conflict++;
        }
      }
      if (unauthorized) {
        el("status").textContent = "登录已过期，请重新登录";
      } else {
        let msg = `同步完成：成功 ${ok} 集`;
        if (fail) msg += `，失败 ${fail} 集`;
        if (conflict) msg += `（${conflict} 集存在冲突，请打开那一集处理）`;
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

  // ---------- 后台生成（ADR 0020）：点生成只启动任务，进度与结果由 job 事件驱动 ----------
  async function startGeneration(mode, { snapshot = true, paragraphId = null } = {}) {
    if (job?.status === "running") return;
    const r = await send({ type: "START_GENERATION", mode, snapshot, paragraphId });
    if (r?.ok) {
      const key = lastInfo ? `${lastInfo.bvid}:${lastInfo.cid}` : "";
      job = r.job || { videoKey: key, mode, status: "running", phase: "prep", percent: 2, message: "准备中…" };
      el("status").textContent = "已开始后台生成，可以继续听课、记笔记";
      render();
    } else {
      el("status").textContent = (r && r.error) || "生成启动失败";
      if (r?.job) {
        job = r.job;
        render();
      }
    }
  }

  function generateDocument() {
    if (job?.status === "running") return;
    if (docManuallyEdited && docSegments) {
      openConfirm({
        title: "覆盖手动修改",
        text: "重新生成将覆盖你手动修改的精读文稿，是否继续？",
        okText: "继续生成",
        onOk: () => startGeneration("document"),
      });
      return;
    }
    return startGeneration("document");
  }

  function generateOutline() {
    if (job?.status === "running") return;
    if (!docSegments) {
      el("status").textContent = "需先生成精读文稿";
      return;
    }
    if (outlineManuallyEdited && outlineNodes) {
      openConfirm({
        title: "覆盖手动修改",
        text: "重新生成纲要将覆盖你手动修改的核心纲要，是否继续？",
        okText: "继续生成",
        onOk: () => startGeneration("outline", { snapshot: true }),
      });
      return;
    }
    return startGeneration("outline", { snapshot: true });
  }

  function isTypingInPanel() {
    const a = document.activeElement;
    return !!(a && (a.tagName === "TEXTAREA" || a.tagName === "INPUT"));
  }

  function onGenerationDone(mode) {
    job = null;
    const text = mode === "repair" ? "未整理段落已重新整理" : mode === "outline" ? "核心纲要已生成" : "文稿已生成";
    pendingGenDoneText = text;
    if (isTypingInPanel()) {
      pendingGenDone = true;
      el("status").textContent = `${text}（完成编辑后刷新）`;
      return;
    }
    pendingGenDone = false;
    refresh().then(() => {
      el("status").textContent = text;
    });
  }

  function updateJobProgress(next) {
    job = next;
    const pct = `${next.percent || 0}%`;
    const msg = next.message || "";
    document.querySelectorAll("[data-job-percent]").forEach((n) => (n.textContent = pct));
    document.querySelectorAll("[data-job-msg]").forEach((n) => (n.textContent = msg));
    document.querySelectorAll("[data-job-bar]").forEach((n) => (n.style.width = pct));
    if (!document.querySelector("[data-job-percent]") && !isTypingInPanel()) render();
  }

  function jobProgressCardHtml() {
    if (!job) return "";
    if (job.status === "running") {
      const pct = Math.max(0, Math.min(100, Number(job.percent) || 0));
      return `<div class="job-progress">
        <div class="job-row"><span>正在后台生成${escHtml(JOB_MODE_LABELS[job.mode] || "内容")}</span><span class="job-pct" data-job-percent>${pct}%</span></div>
        <div class="gen-bar"><i data-job-bar style="width: ${pct}%"></i></div>
        <div class="job-step" data-job-msg>${escHtml(job.message || "准备中…")}</div>
        <div class="job-note">可以继续听课、记笔记；生成完成后会自动出现在这里，不用停在这一页等。</div>
      </div>`;
    }
    return `<div class="job-progress failed">
      <div class="job-row"><span>生成失败</span></div>
      <div class="job-step">${escHtml(job.error || "未知错误")}</div>
      <div class="job-actions"><button class="btn" id="jobRetry" type="button">重试</button></div>
    </div>`;
  }

  // 旧稿存在时（重新生成 / 上次失败）显示的置顶小条
  function jobBannerHtml() {
    if (!job) return "";
    if (job.status === "running") {
      const pct = Math.max(0, Math.min(100, Number(job.percent) || 0));
      return `<div class="job-banner">
        <span class="job-banner-title">⟳ 重新生成中</span>
        <span class="job-pct" data-job-percent>${pct}%</span>
        <span class="job-banner-msg" data-job-msg>${escHtml(job.message || "")}</span>
        <span class="gen-bar job-banner-bar"><i data-job-bar style="width: ${pct}%"></i></span>
      </div>`;
    }
    return `<div class="job-banner failed"><span>上次生成失败：${escHtml(job.error || "未知错误")}</span><button class="btn" id="jobRetry" type="button">重试</button></div>`;
  }

  function jobForOutline() {
    return job && job.mode === "outline" ? job : null;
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
      corrections = corrections.map((c) =>
        c.id === Number(id) || String(c.id) === String(id) ? { ...c, status: "confirmed" } : c,
      );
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
      if (r.docSynced && Array.isArray(r.segments)) docSegments = r.segments;
      docStale = !r.docSynced && !!docSegments;
      docStaleIgnored = false;
      el("status").textContent = r.docSynced
        ? "已恢复原文，文稿已同步"
        : docStale
          ? "已恢复原文，文稿待重新生成"
          : "已撤销纠错";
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
      unresolved = r.unresolved || unresolved;
      el("status").textContent =
        status === "resolved" ? "已标记为已修改" : status === "pending" ? "已重新打开待核实" : "已保留原样";
      render();
    } else {
      el("status").textContent = (r && r.error) || "操作失败";
    }
  }

  async function resolveOutlineUnresolved(uid, status) {
    const r = await send({ type: "RESOLVE_OUTLINE_UNRESOLVED", uid, status });
    if (r?.ok) {
      outlineNodes = normalizeOutlineShape(r.nodes) || outlineNodes;
      el("status").textContent = status === "pending" ? "已重新打开纲要待核实" : "已标记纲要待核实为已核实";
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

  function applyCandidateToText(text, original, candidate) {
    const orig = String(original || "").trim();
    const cand = String(candidate || "").trim();
    if (!cand) return text;
    if (orig && text.includes(orig)) return text.replace(orig, cand);
    return text;
  }

  async function locateUnresolved(uid, candidate = null) {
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
    if (candidates.length === 1) {
      const idx = candidates[0].index;
      const prefill = candidate ? applyCandidateToText(subs[idx].text, u.original_text, candidate) : null;
      openEditModal({ mode: "sub", index: idx, prefill, unresolvedUid: uid });
    } else if (candidates.length > 1) {
      pendingUnresolvedCtx = { uid, candidate, originalText: u.original_text || "" };
      openEditModal({ mode: "candidates", candidates, query: u.original_text || "" });
    } else el("status").textContent = "未在字幕中找到对应行，可直接编辑文稿";
  }

  function editCorrectionSubtitle(cid) {
    const c = corrections.find((x) => String(x.id) === String(cid));
    if (!c) return;
    let idx = subs.findIndex((s) => s && s.id === c.segmentId);
    if (idx < 0 && Number.isFinite(c.time)) {
      let bestDiff = Infinity;
      subs.forEach((s, i) => {
        const d = Math.abs(s.t - c.time);
        if (d < bestDiff) {
          bestDiff = d;
          idx = i;
        }
      });
      if (bestDiff > 10) idx = -1;
    }
    if (idx < 0) {
      el("status").textContent = "未找到对应字幕行";
      return;
    }
    openEditModal({ mode: "sub", index: idx });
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
      el("editMeta").textContent = `${fmt(s.t)} · 清空内容保存需确认后删除该字幕行`;
      el("editField1").style.display = "";
      el("editInput").value = state.prefill != null ? state.prefill : s.text;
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
    } else if (state.mode === "sub") {
      el("editInput").focus();
      el("editInput").select();
    }
  }

  function closeEditModal() {
    editState = null;
    pendingUnresolvedCtx = null;
    el("editMask").style.display = "none";
  }

  async function saveEditModal() {
    if (!editState) return;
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
    if (editState.mode === "sub") {
      if (subs[editState.index] && text === subs[editState.index].text) {
        closeEditModal();
        el("status").textContent = "未修改";
        return;
      }
      if (!text) {
        const index = editState.index;
        closeEditModal();
        confirmDeleteSubtitle(index);
        return;
      }
      const unresolvedUid = editState.unresolvedUid || null;
      const r = await send({ type: "EDIT_SUBTITLE_LINE", index: editState.index, text });
      if (r?.ok) {
        if (Array.isArray(r.subtitles)) subs = r.subtitles;
        if (Array.isArray(r.corrections)) corrections = r.corrections;
        const deleted = r.removedId !== undefined;
        if (deleted) activeIdx = -1;
        if (!deleted && r.docSynced && Array.isArray(r.segments)) docSegments = r.segments;
        docStale = !deleted && !r.docSynced && !!(r.docStale || docSegments);
        docStaleIgnored = false;
        if (r.outlineStale) outlineStale = true;
        let handledNote = "";
        if (!deleted && unresolvedUid) {
          const rr = await send({ type: "RESOLVE_UNRESOLVED", uid: unresolvedUid, status: "resolved" });
          if (rr?.ok) {
            unresolved = rr.unresolved || unresolved;
            handledNote = "，存疑已标为已修改";
          }
        }
        closeEditModal();
        let msg;
        if (deleted) msg = docStale ? "字幕行已删除，文稿待重新生成" : "字幕行已删除";
        else if (r.docSynced) msg = "字幕已修改，文稿已同步";
        else if (Array.isArray(r.unsyncedTitles) && r.unsyncedTitles.length) {
          msg = `字幕已修改；文稿段落「${r.unsyncedTitles[0]}」未自动同步，可点该段编辑`;
        } else msg = docStale ? "字幕已修改，文稿待重新生成" : "字幕已修改";
        el("status").textContent = msg + handledNote;
        render();
      } else {
        el("status").textContent = (r && r.error) || "保存失败";
      }
    }
  }

  function confirmDeleteSubtitle(index) {
    const s = subs[index];
    if (!s) return;
    const one = String(s.text || "")
      .replace(/\s+/g, " ")
      .trim();
    const preview = one.length > 60 ? one.slice(0, 60) + "…" : one;
    openConfirm({
      title: "删除字幕行",
      text: [
        `${fmt(s.t)}  ${preview}`,
        "删除后该行编号不复用；对应的纠错记录会一并清除，已有文稿/纲要将标记待更新。",
      ].join("\n"),
      okText: "确认删除",
      onOk: () => {
        const cur = s.id ? subs.findIndex((x) => x && x.id === s.id) : index;
        deleteSubtitleLine(cur >= 0 ? cur : index);
      },
    });
  }

  async function deleteSubtitleLine(index) {
    const r = await send({ type: "DELETE_SUBTITLE_LINE", index });
    if (r?.ok) {
      if (Array.isArray(r.subtitles)) subs = r.subtitles;
      if (Array.isArray(r.corrections)) corrections = r.corrections;
      if (r.outlineStale) outlineStale = true;
      activeIdx = -1;
      docStale = !!(r.docStale || docSegments);
      docStaleIgnored = false;
      el("status").textContent = docStale ? "字幕行已删除，文稿待重新生成" : "字幕行已删除";
      render();
    } else {
      el("status").textContent = (r && r.error) || "删除失败";
    }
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

  function startOutlineEdit() {
    if (!outlineNodes) return;
    outlineDraft = JSON.parse(JSON.stringify(outlineNodes));
    outlineEditing = true;
    render();
  }

  function outlineEditAdd(path) {
    syncOutlineDraftFromDom();
    if (!outlineDraft) return;
    const blank = { title: "新节点", content: "", source_type: "inferred", paragraph_ids: [], children: [] };
    if (!path) {
      outlineDraft.sections = [...(outlineDraft.sections || []), blank];
    } else {
      const node = outlineNodeAt(outlineDraft, path);
      if (!node) return;
      node.children = [...(node.children || []), blank];
    }
    render();
  }

  function outlineEditDelete(path) {
    syncOutlineDraftFromDom();
    if (!outlineDraft || !path) return;
    const parts = String(path).split(".").map(Number);
    const idx = parts.pop();
    const list = parts.length ? outlineNodeAt(outlineDraft, parts.join("."))?.children : outlineDraft.sections;
    if (!Array.isArray(list)) return;
    list.splice(idx, 1);
    render();
  }

  async function saveOutlineEdit() {
    if (!outlineDraft) return;
    syncOutlineDraftFromDom();
    const r = await send({ type: "SAVE_OUTLINE", nodes: outlineDraft });
    if (r?.ok) {
      outlineNodes = normalizeOutlineShape(r.nodes);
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
        if (outlineNodes) outlineStale = true;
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
        lines.push("· 已有文稿/纲要将标记待更新，请及时重新生成，否则引用定位可能错位");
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
    if (e.target.closest("#proofreadBack")) {
      proofreadOpen = false;
      render();
      return;
    }
    if (e.target.closest("[data-open-proofread]")) {
      proofreadOpen = true;
      proofreadTab = "pending";
      render();
      return;
    }
    const proofreadTabBtn = e.target.closest("[data-proofread-tab]");
    if (proofreadTabBtn) {
      proofreadTab = proofreadTabBtn.dataset.proofreadTab === "done" ? "done" : "pending";
      render();
      return;
    }
    if (e.target.closest("#outlineUnresolvedToggle")) {
      outlineUnresolvedOpen = !outlineUnresolvedOpen;
      render();
      return;
    }
    if (e.target.closest("#jobRetry")) {
      startGeneration(job?.mode || "document", { snapshot: true, paragraphId: job?.paragraphId || null });
      return;
    }
    if (e.target.closest("#docFontBtn")) {
      const order = ["small", "normal", "large"];
      docFont = order[(order.indexOf(docFont) + 1) % order.length];
      chrome.storage.local.set({ keban_doc_font: docFont });
      applyDocFont();
      el("status").textContent = `文稿字号：${{ small: "小", normal: "中", large: "大" }[docFont]}`;
      return;
    }
    const shotBtn = e.target.closest("[data-shot-view]");
    if (shotBtn) {
      showShotView(Number(shotBtn.dataset.shotView));
      return;
    }
    const noteMenuBtn = e.target.closest("[data-note-menu]");
    if (noteMenuBtn) {
      showNotePopup(Number(noteMenuBtn.dataset.noteMenu), noteMenuBtn.getBoundingClientRect());
      return;
    }
    const docMark = e.target.closest("mark.doc-mark[data-note-id]");
    if (docMark) {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        showNotePopup(Number(docMark.dataset.noteId), docMark.getBoundingClientRect());
        return;
      }
    }
    const noteEditBtn = e.target.closest("[data-note-edit]");
    if (noteEditBtn) {
      noteEditingId = Number(noteEditBtn.dataset.noteEdit);
      send({ type: "PAUSE_VIDEO" });
      render();
      el("noteEditInput")?.focus();
      return;
    }
    if (e.target.closest("[data-note-cancel]")) {
      noteEditingId = null;
      render();
      return;
    }
    const noteSaveBtn = e.target.closest("[data-note-save]");
    if (noteSaveBtn) {
      saveNoteText(Number(noteSaveBtn.dataset.noteSave));
      return;
    }
    const noteResolveBtn = e.target.closest("[data-note-resolve]");
    if (noteResolveBtn) {
      toggleNoteResolved(Number(noteResolveBtn.dataset.noteResolve));
      return;
    }
    if (e.target.closest("#startStudy")) {
      el("status").textContent = "正在开始听课…";
      (async () => {
        const r = await send({ type: "CONFIRM_STUDY" });
        if (!r?.ok) {
          el("status").textContent = r?.error || "开始听课失败";
          return;
        }
        needsStudy = false;
        await refresh();
      })();
      return;
    }
    if (e.target.closest("#menuAccount")) {
      showAccountView();
      return;
    }
    if (e.target.closest("#accountBack")) {
      showMenuList();
      return;
    }
    if (e.target.closest("#menuLibrary")) {
      closeMenu();
      chrome.tabs.create({ url: chrome.runtime.getURL("library.html") });
      return;
    }
    if (e.target.closest("#menuSettings") || e.target.closest("[data-open-settings]")) {
      closeMenu();
      openSettingsPage();
      return;
    }
    if (e.target.closest("#status") && el("status").textContent.includes("未配置 API Key")) {
      openSettingsPage();
      return;
    }
    // 显性观看（不冒泡干扰文本选中）
    const tBtn = e.target.closest("[data-t]");
    if (tBtn) {
      track("seek_click", {
        payload: {
          kind: tBtn.closest("#subs")
            ? "subtitle"
            : tBtn.closest("#notesCard") || tBtn.closest("#notePopup")
              ? "note"
              : "outline",
        },
      });
      resumeFollow();
      send({ type: "SEEK_TO", time: Number(tBtn.dataset.t) });
      return;
    }
    const dwt = e.target.closest("[data-dt]");
    if (dwt) {
      track("seek_click", { payload: { kind: "document" } });
      resumeFollow();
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
      const mode = btn.dataset.gen || (docSegments ? "outline" : "document");
      track("generate_click", {
        payload: {
          type: "content",
          action: btn.id === "regenContent" || btn.id === "staleRegen" ? "regenerate" : "generate",
        },
      });
      if (mode === "outline") generateOutline();
      else generateDocument();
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
    const syncChoiceBtn = e.target.closest("[data-sync-choice]");
    if (syncChoiceBtn) {
      resolveConflictFlow(syncChoiceBtn.dataset.syncChoice);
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
    const editCorrBtn = e.target.closest("[data-edit-corr]");
    if (editCorrBtn) {
      editCorrectionSubtitle(editCorrBtn.dataset.editCorr);
      return;
    }
    const editUnresolvedBtn = e.target.closest("[data-edit-unresolved]");
    if (editUnresolvedBtn) {
      locateUnresolved(editUnresolvedBtn.dataset.editUnresolved);
      return;
    }
    const pickInterpBtn = e.target.closest("[data-pick-interp]");
    if (pickInterpBtn) {
      locateUnresolved(pickInterpBtn.dataset.pickInterp, pickInterpBtn.dataset.interp);
      return;
    }
    const reopenBtn = e.target.closest("[data-reopen-unresolved]");
    if (reopenBtn) {
      resolveUnresolved(reopenBtn.dataset.reopenUnresolved, "pending");
      return;
    }
    const seekBtn = e.target.closest("[data-seek-video]");
    if (seekBtn) {
      send({ type: "SEEK_TO", time: Number(seekBtn.dataset.seekVideo) });
      return;
    }
    const dismissBtn = e.target.closest("[data-dismiss-unresolved]");
    if (dismissBtn) {
      resolveUnresolved(dismissBtn.dataset.dismissUnresolved, "dismissed");
      return;
    }
    const resolveOutlineBtn = e.target.closest("[data-resolve-outline-unresolved]");
    if (resolveOutlineBtn) {
      resolveOutlineUnresolved(resolveOutlineBtn.dataset.resolveOutlineUnresolved, "resolved");
      return;
    }
    const reopenOutlineBtn = e.target.closest("[data-reopen-outline-unresolved]");
    if (reopenOutlineBtn) {
      resolveOutlineUnresolved(reopenOutlineBtn.dataset.reopenOutlineUnresolved, "pending");
      return;
    }
    if (e.target.closest("[data-outline-edit]")) {
      proofreadOpen = false;
      scene = "review";
      chrome.storage.local.set({ keban_scene: scene });
      startOutlineEdit();
      return;
    }
    const editSubBtn = e.target.closest("[data-edit-sub]");
    if (editSubBtn) {
      openEditModal({ mode: "sub", index: Number(editSubBtn.dataset.editSub) });
      return;
    }
    const delSubBtn = e.target.closest("[data-del-sub]");
    if (delSubBtn) {
      confirmDeleteSubtitle(Number(delSubBtn.dataset.delSub));
      return;
    }
    const editDocBtn = e.target.closest("[data-edit-doc]");
    if (editDocBtn) {
      openEditModal({ mode: "doc", index: Number(editDocBtn.dataset.editDoc) });
      return;
    }
    const repairDocBtn = e.target.closest("[data-repair-doc]");
    if (repairDocBtn) {
      const seg = (docSegments || [])[Number(repairDocBtn.dataset.repairDoc)];
      if (seg) startGeneration("repair", { snapshot: false, paragraphId: seg.paragraph_id });
      return;
    }
    const deleteDocBtn = e.target.closest("[data-delete-doc]");
    if (deleteDocBtn) {
      const seg = (docSegments || [])[Number(deleteDocBtn.dataset.deleteDoc)];
      if (!seg) return;
      openConfirm({
        title: "删除未整理段落",
        text: "从文稿中移除这段未整理字幕？只删段落，不删字幕行；纲要会标待更新。",
        okText: "删除",
        onOk: async () => {
          const r = await send({ type: "DELETE_DOC_SEGMENT", paragraphId: seg.paragraph_id });
          if (r?.ok) {
            if (Array.isArray(r.segments)) docSegments = r.segments;
            if (outlineNodes) outlineStale = true;
            el("status").textContent = "已删除未整理段落";
            render();
          } else {
            el("status").textContent = (r && r.error) || "删除失败";
          }
        },
      });
      return;
    }
    const pickSubBtn = e.target.closest("[data-pick-sub]");
    if (pickSubBtn) {
      const index = Number(pickSubBtn.dataset.pickSub);
      const ctx = pendingUnresolvedCtx;
      pendingUnresolvedCtx = null;
      const prefill =
        ctx && ctx.candidate
          ? applyCandidateToText((subs[index] && subs[index].text) || "", ctx.originalText, ctx.candidate)
          : null;
      openEditModal({ mode: "sub", index, prefill, unresolvedUid: ctx ? ctx.uid : null });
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
      outlineEditAdd(addOutlineBtn.dataset.oAdd || "");
      return;
    }
    const delOutlineBtn = e.target.closest("[data-o-del]");
    if (delOutlineBtn) {
      outlineEditDelete(delOutlineBtn.dataset.oDel || "");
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
    if (e.target.closest("#menuBtn")) {
      if (el("accountCard").style.display === "none") openMenu();
      else closeMenu();
      return;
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
    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    const pre = document.createRange();
    pre.selectNodeContents(bodyEl);
    pre.setEnd(range.startContainer, range.startOffset);
    const rawSel = range.toString();
    const lead = rawSel.indexOf(text);
    const start = pre.toString().length + (lead >= 0 ? lead : 0);
    docSel = {
      docIdx: Number(docLine.dataset.docIdx),
      text,
      start,
      end: start + text.length,
      rect: { left: rect.left, bottom: rect.bottom },
    };
    const bar = el("docSelBar");
    bar.style.left = `${Math.max(8, Math.min(window.innerWidth - 230, rect.left))}px`;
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
  for (const [id, kind] of [
    ["docSelQuestion", "question"],
    ["docSelKeypoint", "keypoint"],
    ["docSelThought", "thought"],
  ]) {
    el(id).addEventListener("mousedown", (e) => e.preventDefault());
    el(id).addEventListener("click", (e) => {
      e.stopPropagation();
      saveNoteFromSelection(kind);
    });
  }
  el("noteComposerInput").addEventListener("focus", () => {
    if (el("noteComposerInput").dataset.paused) return;
    el("noteComposerInput").dataset.paused = "1";
    send({ type: "PAUSE_VIDEO" });
  });
  el("noteComposerInput").addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      hideNoteComposer();
    } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      saveComposerText();
    }
  });
  el("noteComposerSkip").addEventListener("click", () => hideNoteComposer());
  el("noteComposerSave").addEventListener("click", () => saveComposerText());
  el("notePopupClose").addEventListener("click", () => hideNotePopup());
  el("notePopupDel").addEventListener("click", () => {
    if (notePopupId != null) deleteNoteAndRender(notePopupId);
  });
  el("notePopupResolve").addEventListener("click", () => {
    const n = notes.find((x) => x.id === notePopupId);
    if (n) updateNoteAndRender(n.id, { status: n.status === "resolved" ? "open" : "resolved" });
  });
  el("notePopupEditBtn").addEventListener("click", () => {
    notePopupEditing = true;
    renderNotePopup();
    const input = el("notePopupInput");
    input.dataset.paused = "";
    input.focus();
  });
  el("notePopupCancelEdit").addEventListener("click", () => {
    notePopupEditing = false;
    renderNotePopup();
  });
  el("notePopupSave").addEventListener("click", () => {
    if (notePopupId == null) return;
    const text = el("notePopupInput").value.trim();
    updateNoteAndRender(notePopupId, { text }, { hidePopup: true });
  });
  el("playToggle").addEventListener("click", async () => {
    const r = await send({ type: "TOGGLE_PLAY" });
    if (r?.ok && playerState) {
      playerState.playing = !!r.playing;
      if (r.playing) resumeFollow();
      updatePlayBar();
    }
  });
  el("playBack5").addEventListener("click", () => {
    const t = Math.max(0, (playerState?.currentTime || 0) - 5);
    send({ type: "SEEK_TO", time: t });
  });
  el("playReplay").addEventListener("click", () => {
    const t = playerState?.currentTime || 0;
    let start = null;
    const seg = (docSegments || []).find((d) => t >= d.start && t < d.end);
    if (seg) start = seg.start;
    else {
      for (let i = subs.length - 1; i >= 0; i--) {
        if (subs[i].t <= t) {
          start = subs[i].t;
          break;
        }
      }
    }
    if (start == null) start = Math.max(0, t - 5);
    send({ type: "SEEK_TO", time: start });
  });
  el("playRate").addEventListener("click", async () => {
    const cur = playerState?.playbackRate || 1;
    const next = PLAY_RATES[(PLAY_RATES.indexOf(cur) + 1) % PLAY_RATES.length];
    const r = await send({ type: "SET_PLAY_RATE", rate: next });
    if (r?.ok && playerState) {
      playerState.playbackRate = next;
      updatePlayBar();
    }
  });
  el("playShot").addEventListener("click", () => takeShot());
  el("shotViewClose").addEventListener("click", () => hideShotView());
  el("shotView").addEventListener("click", (e) => {
    if (e.target === el("shotView")) hideShotView();
  });
  el("shotViewDel").addEventListener("click", () => {
    if (shotViewId != null) deleteShotById(shotViewId);
  });
  el("shotViewSeek").addEventListener("click", () => {
    const s = shots.find((x) => x.id === shotViewId);
    if (s) send({ type: "SEEK_TO", time: Number(s.time) || 0 });
    hideShotView();
  });
  for (const evt of ["wheel", "touchmove"]) {
    el("body").addEventListener(
      evt,
      () => {
        if (!pageReady || scene !== "listen") return;
        followSuspended = true;
        showFollowBack();
      },
      { passive: true },
    );
  }
  el("followBack").addEventListener("click", () => {
    resumeFollow();
    const segs = docSegments || [];
    let di = docActiveIdx;
    if (di < 0) {
      const t = playerState?.currentTime || 0;
      di = segs.findIndex((d) => t >= d.start && t < d.end);
    }
    if (di >= 0) {
      const line = document.querySelector(`[data-doc-idx="${di}"]`);
      if (line) scrollBodyToEl(line);
      return;
    }
    const subLine = document.querySelector("#subs .line.active");
    if (subLine) scrollBodyToEl(subLine, { align: "center" });
  });
  el("notePopupInput").addEventListener("focus", () => {
    const input = el("notePopupInput");
    if (input.dataset.paused) return;
    input.dataset.paused = "1";
    send({ type: "PAUSE_VIDEO" });
  });
  el("editMask").addEventListener("click", (e) => {
    if (e.target === el("editMask")) closeEditModal();
  });

  el("sceneSeg").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-scene]");
    if (!b || b.dataset.scene === scene) return;
    scene = b.dataset.scene;
    await chrome.storage.local.set({ keban_scene: scene });
    render();
  });
  el("videoSubToggle").addEventListener("click", async () => {
    if (!subs.length) {
      el("status").textContent = subsNeedLogin
        ? "本集字幕需登录 B 站后获取，或在听课里上传 SRT/VTT"
        : "本集暂无字幕，可在听课里上传 SRT/VTT 后使用";
      return;
    }
    videoSubsOn = !videoSubsOn;
    await chrome.storage.local.set({ keban_video_subs: videoSubsOn });
    updateSceneBar();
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
    if (di !== docActiveIdx) {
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
    if (di >= 0) followDocScroll(currentTime);
  }

  setInterval(async () => {
    if (!isContextValid()) {
      markContextInvalidated();
      return;
    }
    const info = await send({ type: "GET_PAGE_INFO" });
    if (!info?.ok) {
      pageReady = false;
      return;
    }
    // 页面刷新（或内容脚本重新注入）后字幕/内容在页面侧的缓存已清空，必须重新 refresh 才能恢复叠加层
    if (info.pageToken && info.pageToken !== lastPageToken) {
      lastPageToken = info.pageToken;
      refresh();
      return;
    }
    if (!pageReady && lastInfo && lastInfo.bvid === info.bvid && lastInfo.cid === info.cid) pageReady = true;
    const key = `${info.bvid}:${info.cid}`;
    if (key !== lastKey) {
      lastKey = key;
      refresh();
      return;
    }
    if (!pageReady && !needsStudy) return;
    const st = await send({ type: "GET_PLAYER_STATE" });
    playerState = st?.ok ? st : null;
    if (st?.ok) {
      if (st.playing && !wasPlaying) resumeFollow();
      wasPlaying = !!st.playing;
    }
    updatePlayBar();
    if (!pageReady || !st?.ok) return;
    if (!subs.length && !docSegments) return;
    let idx = -1;
    for (let i = 0; i < subs.length; i++) {
      if (subs[i].t <= st.currentTime) idx = i;
      else break;
    }
    if (idx !== activeIdx) {
      activeIdx = idx;
      const subsEl = el("subs");
      if (subsEl) subsEl.innerHTML = subsHtml();
      if (!docSegments && scene === "listen" && followAllowed()) {
        scrollBodyToEl(subsEl?.querySelector(".line.active"), { align: "center" });
      }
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

  // 点击菜单面板外收起
  document.addEventListener("click", (e) => {
    const card = el("accountCard");
    if (!card || card.style.display === "none") return;
    if (e.target.closest("#accountCard") || e.target.closest("#menuBtn")) return;
    closeMenu();
  });
  // 点击笔记浮层外收起
  document.addEventListener("click", (e) => {
    if (!notePopupId) return;
    if (e.target.closest("#notePopup") || e.target.closest("mark.doc-mark") || e.target.closest("[data-note-menu]"))
      return;
    hideNotePopup();
  });

  // 状态栏出现「未配置 API Key」时整行可点直接去设置
  function syncStatusLinkState() {
    const statusEl = el("status");
    if (!statusEl) return;
    statusEl.classList.toggle("status-link", statusEl.textContent.includes("未配置 API Key"));
  }
  new MutationObserver(syncStatusLinkState).observe(el("status"), {
    childList: true,
    characterData: true,
    subtree: true,
  });

  // ---------- 初始化 ----------
  // content script 记完听课（点工具栏图标触发）后通知刷新（面板已打开时）；后台生成任务进度/完成/失败
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "KEBAN_REFRESH_PANEL") refresh();
    const currentKey = lastInfo ? `${lastInfo.bvid}:${lastInfo.cid}` : null;
    if (msg?.type === "KEBAN_GEN_PROGRESS" && msg.job && msg.job.videoKey === currentKey) {
      updateJobProgress(msg.job);
    } else if (msg?.type === "KEBAN_GEN_FAILED" && msg.videoKey === currentKey) {
      job = msg.job || { videoKey: msg.videoKey, status: "failed", error: "生成失败" };
      if (!isTypingInPanel()) render();
    } else if (msg?.type === "KEBAN_GEN_DONE" && msg.videoKey === currentKey) {
      onGenerationDone(msg.mode);
    }
  });
  document.addEventListener("focusout", () => {
    if (!pendingGenDone) return;
    setTimeout(() => {
      if (!pendingGenDone || isTypingInPanel()) return;
      pendingGenDone = false;
      refresh().then(() => {
        el("status").textContent = pendingGenDoneText;
      });
    }, 150);
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.llmKey) {
      hasApiKey = !!changes.llmKey.newValue;
      updateMenuIndicators();
      render();
    }
    if (changes.keban_auto_sync) {
      el("autoSyncToggle").checked = changes.keban_auto_sync.newValue !== false;
      updateAutoSyncNote();
    }
    if (changes.keban_dirty) scheduleSyncStatusRefresh();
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
  // 网络恢复：刷新同步状态；自动同步开启时由页面脚本的 online 监听补传
  window.addEventListener("online", () => {
    refreshSyncStatus();
  });
  (async () => {
    const saved = await chrome.storage.local.get(["keban_scene", "keban_video_subs", "llmKey", "keban_doc_font"]);
    if (saved.keban_scene === "review") scene = "review";
    if (saved.keban_video_subs === false) videoSubsOn = false;
    if (["small", "normal", "large"].includes(saved.keban_doc_font)) docFont = saved.keban_doc_font;
    hasApiKey = !!saved.llmKey;
    applyDocFont();
    await initAccount();
    renderAccount();
    refresh();
  })();
})();
