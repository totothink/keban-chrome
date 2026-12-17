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
  let outlineStale = false;
  let docExpanded = {};
  let docActiveIdx = -1; // 播放时间命中的文稿段落索引（-1 表示不在任何段落内）
  const account = { user: null }; // 登录态（token 存 chrome.storage.local）
  let accMode = "code"; // 验证码登录（默认）| 密码登录
  let accCountdown = 0;
  let accTimer = null;
  let fromPublic = { subtitle: false, document: false, outline: false }; // 数据是否来自公开版拉取

  const el = (id) => document.getElementById(id);
  const fmt = (s) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  const cloudApi = (method, path, body, auth = true) =>
    chrome.runtime.sendMessage({ type: "KEBAN_API", method, path, body, auth });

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
    const info = await send({ type: "GET_PAGE_INFO" });
    docActiveIdx = -1; // 换视频后重置段落高亮
    fromPublic = { subtitle: false, document: false, outline: false };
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
        el("status").textContent = r.fromCloud ? "字幕就绪（云端）" : "字幕就绪";
      } else if (r?.ok) {
        subs = [];
        fromPublic.subtitle = false;
        el("status").textContent = r.needLogin ? "字幕需登录" : "无字幕";
      } else {
        subs = [];
        fromPublic.subtitle = false;
        el("status").textContent = r?.error || "获取字幕失败";
      }
      const d = await send({ type: "GET_DOCUMENT", bvid: info.bvid, cid: info.cid });
      docSegments = d?.ok && d.segments?.length ? d.segments : null;
      fromPublic.document = !!d?.fromPublic;
      docStale = !!d?.stale;
      const o = await send({ type: "GET_OUTLINE", bvid: info.bvid, cid: info.cid });
      outlineNodes =
        o?.ok && o.nodes && (Array.isArray(o.nodes) ? o.nodes.length : !!o.nodes.argument_structure) ? o.nodes : null;
      fromPublic.outline = !!o?.fromPublic;
      outlineStale = !!o?.stale;
    } else {
      el("status").textContent = info?.error || "未识别";
      el("status").title = info?.error || "";
      el("video").textContent = "未识别视频";
      el("reloadPage").style.display = "";
      subs = [];
      docSegments = null;
      outlineNodes = null;
      docStale = false;
      outlineStale = false;
    }
    render();
  }

  // ---------- 共用片段 ----------
  // 来源标记：explicit/老师明确表达 不显示；inferred/AI提炼/AI推断 显示（兼容旧数据）
  const SRC_MARKS = { inferred: "△ 推断", AI提炼: "〇 提炼", AI推断: "△ 推断" };
  const srcMark = (s) =>
    SRC_MARKS[s] ? ` <span style="font-size:10px;color:#9499a0;font-weight:400">${SRC_MARKS[s]}</span>` : "";
  // markdown 导出用纯文本来源标记
  const SRC_LABELS = { inferred: "（推断）", AI提炼: "（提炼）", AI推断: "（推断）" };
  const srcLabel = (s) => SRC_LABELS[s] || "";
  const legacyMark = (p) =>
    p.paragraph_id ? "" : ' <span style="font-size:10px;color:#9499a0;font-weight:400">旧版</span>';

  // 由 paragraph_ids 反查精读文稿段落得到时间区间
  const timeOf = (ids) => {
    if (!ids?.length) return null;
    const list = (docSegments || []).filter((p) => ids.includes(p.paragraph_id));
    if (!list.length) return null;
    return { time: Math.min(...list.map((p) => p.start)), end: Math.max(...list.map((p) => p.end)) };
  };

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
      <div class="sub-tip">字幕有缺失？下载音频 → 用转录工具（可人工校对）生成 SRT/VTT → 上传替换。替换会生成新字幕版本，已有文稿/纲要需重新生成。</div>
      <div id="dlLinks"></div>`;
    return hasSubs ? `${header}${lines}${tools}` : `${header}${tools}`;
  }

  function docSegmentsHtml() {
    if (!docSegments)
      return `
      <div class="gen-area">
        <div class="empty">该视频尚未生成精读文稿</div>
        <button class="btn" id="genDoc" type="button">生成精读文稿</button>
      </div>`;
    return `
      <div class="card-meta">AI 整理 · 点击「观看」定位 · 「展开」看全文${fromPublic.document ? " · 来源：公开版" : ""}${docStale ? ' <span class="stale-mark">待更新</span>' : ""}
        <button class="btn" id="regenDoc" type="button">重新生成</button>
        <button class="btn" id="exportDoc" type="button">导出 Markdown</button>
      </div>
      ${docSegments
        .map((d, i) => {
          const open = docExpanded[i] === true;
          return `
        <div class="doc-line${open ? " expanded" : ""}${i === docActiveIdx ? " active" : ""}" data-doc-idx="${i}">
          <div class="doc-title">${d.title}${legacyMark(d)} <button class="watch" data-dt="${d.start}" type="button">观看</button> <button class="watch" data-doc-toggle="${i}" type="button">${open ? "收起" : "展开"}</button></div>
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
    if (Array.isArray(outlineNodes)) {
      // 旧数据兼容
      outlineNodes.forEach((n) => {
        lines.push(
          `## ${n.title}${n.time !== undefined ? ` \`(${fmt(n.time)}–${fmt(n.end || n.time)})\`` : ""}${srcLabel(n.source)}`,
        );
        lines.push("");
        (n.content || "").split("\n").forEach((p) => p.trim() && lines.push(p.trim()));
        lines.push("");
      });
    } else {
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
    }
    const md = lines.join("\n");
    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${(info.part || "keban-outline").replace(/[\\/:*?"<>|]/g, "_")}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  }

  // 字幕无 end 字段，结束时间取下一条起始；最后一条默认 +5s
  function exportSrt() {
    if (!subs.length) return;
    const info = lastInfo || {};
    const srtTime = (sec) => {
      const h = Math.floor(sec / 3600);
      const m = Math.floor((sec % 3600) / 60);
      const s = Math.floor(sec % 60);
      const ms = Math.round((sec % 1) * 1000);
      return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
    };
    const blocks = subs.map((x, i) => {
      const end = i + 1 < subs.length ? subs[i + 1].t : x.t + 5;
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

  function outlineLegacyHtml(nodes) {
    return `
      <div class="card-meta">AI 提炼 · 点击「观看」定位${fromPublic.outline ? " · 来源：公开版" : ""}${outlineStale ? ' <span class="stale-mark">待更新</span>' : ""} <button class="btn" id="regenOutline" type="button">重新生成</button> <button class="btn" id="exportOutline" type="button">导出 Markdown</button></div>
      ${nodes
        .map(
          (n) => `
        <div class="doc-line">
          <div class="doc-title">${n.title}${srcMark(n.source)}</div>
          <div class="card-body">${n.content || ""}</div>
          <div class="card-meta">${fmt(n.time)}–${fmt(n.end || n.time)} <button class="watch" data-t="${n.time}" type="button">观看</button></div>
        </div>`,
        )
        .join("")}`;
  }

  function outlineHtml() {
    if (!outlineNodes)
      return `
      <div class="gen-area">
        <div class="empty">该视频尚未生成核心纲要</div>
        <button class="btn" id="genOutline" type="button">生成核心纲要</button>
      </div>`;
    if (Array.isArray(outlineNodes)) return outlineLegacyHtml(outlineNodes); // 旧数据兼容
    return `
      <div class="card-meta">AI 提炼 · 点击「观看」定位${fromPublic.outline ? " · 来源：公开版" : ""}${outlineStale ? ' <span class="stale-mark">待更新</span>' : ""} <button class="btn" id="regenOutline" type="button">重新生成</button> <button class="btn" id="exportOutline" type="button">导出 Markdown</button></div>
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
            <div class="card-head">精读文稿 <button class="btn" id="genDoc" type="button">生成</button></div>
            <div class="card-meta">由 AI 从字幕整理 · 点击「观看」定位</div>
            <div class="card-body">点击「生成」整理当前视频的授课实录。</div>`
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
  }

  // ---------- 云端：登录 + 上传（ADR 0007） ----------
  async function saveAccount(resp) {
    if (resp?.data?.token) {
      await chrome.storage.local.set({ keban_token: resp.data.token, keban_user: resp.data.user });
      account.user = resp.data.user;
    }
  }

  async function initAccount() {
    const { keban_token, keban_user } = await chrome.storage.local.get(["keban_token", "keban_user"]);
    account.user = keban_token ? keban_user || { email: "已登录" } : null;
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
    });
    render();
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
      let ok = 0;
      let fail = 0;
      for (const [i, key] of keys.entries()) {
        const rec = r.videos[key];
        const contents = {};
        if (rec.subtitle?.items?.length) contents.subtitle = { items: rec.subtitle.items, source: rec.subtitle.source || "platform_ai" };
        if (rec.document?.segments?.length) contents.document = { segments: rec.document.segments, meta: rec.document.meta || {} };
        if (rec.outline?.nodes) contents.outline = { nodes: rec.outline.nodes };
        if (!Object.keys(contents).length) continue;
        const [bvid, cid] = key.split(":");
        const title = rec.subtitle?.title || rec.document?.title || rec.outline?.title || null;
        const sameBvid = lastInfo && lastInfo.bvid === bvid;
        const pg = sameBvid ? (lastInfo.pages || []).find((x) => String(x.cid) === String(cid)) : null;
        const page = sameBvid ? pg?.page || (lastInfo.cid === cid ? lastInfo.page : null) : null;
        const series_id = sameBvid ? lastInfo.seriesId || null : null;
        const course_title = sameBvid ? lastInfo.courseTitle || null : null;
        const sort_order = sameBvid && lastInfo.cid === cid ? lastInfo.sortOrder ?? null : null;
        const cover_url = sameBvid ? lastInfo.cover || null : null;
        el("status").textContent = `正在同步 ${i + 1}/${keys.length}…`;
        const res = await cloudApi("POST", `/keban/videos/${bvid}/${cid}`, {
          version: Date.now(),
          title,
          page,
          series_id,
          course_title,
          sort_order,
          cover_url,
          contents,
          confirm: true,
        });
        if (res?.ok && res.status === 200) ok++;
        else fail++;
      }
      el("status").textContent = `同步完成：成功 ${ok} 个${fail ? `，失败 ${fail} 个` : ""}`;
    } finally {
      syncing = false;
      btn.disabled = false;
    }
  }

  // ---------- 动作 ----------
  let busy = false; // 生成期间防重复点击
  let syncing = false; // 全量同步期间防重复点击
  const hasOutline = (n) => n && (Array.isArray(n) ? n.length : !!n.argument_structure);
  async function generateDoc() {
    if (busy) return;
    busy = true;
    el("status").textContent = "正在生成精读文稿（AI 整理中）…";
    try {
      const r = await send({ type: "GENERATE_DOCUMENT" });
      if (r?.ok && r.segments?.length) {
        docSegments = r.segments;
        docStale = false;
        el("status").textContent = "精读文稿已生成";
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
    busy = true;
    el("status").textContent = "正在生成核心纲要…";
    try {
      const r = await send({ type: "GENERATE_OUTLINE" });
      if (r?.ok && hasOutline(r.nodes)) {
        outlineNodes = r.nodes;
        outlineStale = false;
        el("status").textContent = "核心纲要已生成";
      } else {
        el("status").textContent = (r && r.error) || "生成失败";
      }
    } finally {
      busy = false;
      render();
    }
  }
  let pendingSrt = null; // 待确认替换的字幕文本

  function closeSrtConfirm() {
    pendingSrt = null;
    el("srtConfirm").style.display = "none";
  }

  async function submitSrtText(text) {
    try {
      const r = await send({ type: "UPLOAD_SUBTITLE", content: text });
      if (r?.ok && r.subtitles?.length) {
        subs = r.subtitles;
        activeIdx = -1;
        docStale = !!docSegments;
        outlineStale = !!outlineNodes;
        fromPublic.subtitle = false;
        el("status").textContent =
          docStale || outlineStale ? "字幕已替换（新版本），文稿/纲要待重新生成" : "字幕就绪（用户上传）";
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
      const one = String(t || "").replace(/\s+/g, " ").trim();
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
      pendingSrt = text;
      const replacing = subs.length > 0;
      el("srtConfirmTitle").textContent = replacing ? "替换字幕" : "上传字幕";
      el("srtConfirmOk").textContent = replacing ? "确认替换" : "确认上传";
      const lines = [
        replacing ? `将用「${f.name}」替换当前 ${subs.length} 条字幕：` : `将用「${f.name}」上传字幕：`,
        `· 新字幕共 ${items.length} 条，开头内容预览：`,
        srtPreviewText(items),
      ];
      if (replacing) {
        lines.push("· 保存为新字幕版本（旧版本保留在本地）");
        lines.push("· 已有精读文稿/核心纲要将标记待更新，需重新生成");
        lines.push("· 登录状态下会自动同步并覆盖云端最新字幕");
      }
      el("srtConfirmText").textContent = lines.join("\n");
      el("srtConfirm").style.display = "flex";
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
    // 显性观看（不冒泡干扰文本选中）
    const tBtn = e.target.closest("[data-t]");
    if (tBtn) {
      send({ type: "SEEK_TO", time: Number(tBtn.dataset.t) });
      return;
    }
    const dwt = e.target.closest("[data-dt]");
    if (dwt) {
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
    if (e.target.closest("#genDoc") || e.target.closest("#regenDoc")) generateDoc();
    if (e.target.closest("#genOutline") || e.target.closest("#regenOutline")) generateOutline();
    if (e.target.closest("#uploadSrt")) uploadSrtFlow();
    if (e.target.closest("#dlVideo")) dlVideoFlow();
    if (e.target.closest("#srtConfirmCancel")) closeSrtConfirm();
    if (e.target.closest("#srtConfirmOk")) {
      const text = pendingSrt;
      closeSrtConfirm();
      if (text) submitSrtText(text);
    }
    if (e.target.closest("#exportDoc")) exportMarkdown();
    if (e.target.closest("#exportOutline")) exportOutlineMarkdown();
    if (e.target.closest("#exportSrt")) exportSrt();
    if (e.target.closest("#syncAll")) syncAllToCloud();
    if (e.target.closest("#reloadPage")) {
      el("status").textContent = "正在刷新…";
      chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
        if (tab?.id) chrome.tabs.reload(tab.id);
      });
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
      chrome.storage.local.remove(["keban_token", "keban_user"]);
      account.user = null;
      el("accountCard").style.display = "none";
      renderAccount();
    }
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
    if (!info?.ok) return;
    const key = `${info.bvid}:${info.cid}`;
    if (key !== lastKey) {
      lastKey = key;
      refresh();
      return;
    }
    if (!subs.length && !docSegments) return;
    const st = await send({ type: "GET_PLAYER_STATE" });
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

  // ---------- 初始化 ----------
  (async () => {
    const saved = await chrome.storage.local.get(["layout"]);
    if (saved.layout === "A") layout = "A";
    await initAccount();
    renderAccount();
    refresh();
  })();
})();
