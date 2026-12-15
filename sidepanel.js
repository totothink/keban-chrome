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
  let docExpanded = {};
  let docActiveIdx = -1; // 播放时间命中的文稿段落索引（-1 表示不在任何段落内）

  const el = (id) => document.getElementById(id);
  const fmt = (s) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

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

  // ---------- 数据刷新 ----------
  async function refresh() {
    const info = await send({ type: "GET_PAGE_INFO" });
    docActiveIdx = -1; // 换视频后重置段落高亮
    if (info?.ok) {
      lastInfo = info;
      el("reloadPage").style.display = "none";
      el("video").textContent = `${info.part} · ${info.title}`;
      el("status").textContent = "已识别";
      el("status").title = "";
      const r = await send({ type: "GET_SUBTITLES", bvid: info.bvid, cid: info.cid });
      if (r?.ok && r.subtitles?.length) {
        subs = r.subtitles;
        el("status").textContent = "字幕就绪";
      } else if (r?.ok) {
        subs = [];
        el("status").textContent = r.needLogin ? "字幕需登录" : "无字幕";
      } else {
        subs = [];
        el("status").textContent = r?.error || "获取字幕失败";
      }
      const d = await send({ type: "GET_DOCUMENT", bvid: info.bvid, cid: info.cid });
      docSegments = d?.ok && d.segments?.length ? d.segments : null;
      const o = await send({ type: "GET_OUTLINE", bvid: info.bvid, cid: info.cid });
      outlineNodes =
        o?.ok && o.nodes && (Array.isArray(o.nodes) ? o.nodes.length : !!o.nodes.argument_structure) ? o.nodes : null;
    } else {
      el("status").textContent = info?.error || "未识别";
      el("status").title = info?.error || "";
      el("video").textContent = "未识别视频";
      el("reloadPage").style.display = "";
      subs = [];
      docSegments = null;
      outlineNodes = null;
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
    if (!subs.length)
      return `
      <div class="empty">该视频无平台字幕</div>
      <div class="gen-area">
        <button class="btn" id="uploadSrt" type="button">上传 SRT/VTT</button>
        <button class="btn" id="dlVideo" type="button">下载音频（转字幕）</button>
      </div>
      <div id="dlLinks"></div>`;
    return `
      <div class="card-meta">共 ${subs.length} 条 <button class="btn" id="exportSrt" type="button">导出 SRT</button></div>
      ${subs
        .map(
          (s, i) =>
            `<div class="line${i === activeIdx ? " active" : ""}">
        <span class="time">${fmt(s.t)}</span><span class="text">${s.text}</span>
        <button class="watch" data-t="${s.t}" type="button">看点</button>
      </div>`,
        )
        .join("")}`;
  }

  function docSegmentsHtml() {
    if (!docSegments)
      return `
      <div class="gen-area">
        <div class="empty">该视频尚未生成精读文稿</div>
        <button class="btn" id="genDoc" type="button">生成精读文稿</button>
      </div>`;
    return `
      <div class="card-meta">AI 整理 · 点击「观看」定位 · 「展开」看全文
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
      <div class="card-meta">AI 提炼 · 点击「观看」定位 <button class="btn" id="regenOutline" type="button">重新生成</button> <button class="btn" id="exportOutline" type="button">导出 Markdown</button></div>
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
      <div class="card-meta">AI 提炼 · 点击「观看」定位 <button class="btn" id="regenOutline" type="button">重新生成</button> <button class="btn" id="exportOutline" type="button">导出 Markdown</button></div>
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

  // ---------- 动作 ----------
  let busy = false; // 生成期间防重复点击
  const hasOutline = (n) => n && (Array.isArray(n) ? n.length : !!n.argument_structure);
  async function generateDoc() {
    if (busy) return;
    busy = true;
    el("status").textContent = "正在生成精读文稿（AI 整理中）…";
    try {
      const r = await send({ type: "GENERATE_DOCUMENT" });
      if (r?.ok && r.segments?.length) {
        docSegments = r.segments;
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
        el("status").textContent = "核心纲要已生成";
      } else {
        el("status").textContent = (r && r.error) || "生成失败";
      }
    } finally {
      busy = false;
      render();
    }
  }
  async function uploadSrtFlow() {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".srt,.vtt";
    input.onchange = async () => {
      const f = input.files && input.files[0];
      if (!f) return;
      try {
        const text = await f.text();
        const r = await send({ type: "UPLOAD_SUBTITLE", content: text });
        if (r?.ok && r.subtitles?.length) {
          subs = r.subtitles;
          activeIdx = -1;
          el("status").textContent = "字幕就绪（用户上传）";
          render();
        } else {
          el("status").textContent = (r && r.error) || "上传失败";
        }
      } catch (e) {
        el("status").textContent = "上传失败: " + e.message;
      }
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
  // 委托挂 document：头部刷新按钮等元素在 #body 内容容器之外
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
    if (e.target.closest("#exportDoc")) exportMarkdown();
    if (e.target.closest("#exportOutline")) exportOutlineMarkdown();
    if (e.target.closest("#exportSrt")) exportSrt();
    if (e.target.closest("#reloadPage")) {
      el("status").textContent = "正在刷新…";
      chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
        if (tab?.id) chrome.tabs.reload(tab.id);
      });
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
    refresh();
  })();
})();
