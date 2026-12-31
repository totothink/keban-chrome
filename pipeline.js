// 课伴内容管线（ADR 0001）：字幕清洗 → 分块 → 精读文稿 → 核心纲要 → 课程纲要
// 程序侧控制：segment_id 溯源、时间戳程序反查、引用校验、纠错分层（LLM 推断）、长视频分块
(() => {
  const FILLERS = ["那么", "当然", "就是说", "嗯", "啊", "呃", "对吧", "所以说", "然后"];
  const FILLER_RE = new RegExp("^(?:" + FILLERS.join("|") + ")+");
  const MAX_CALL_CHARS = 3000; // 阶段1（精读文稿）单次 LLM 调用输入上限（字符）；过大易截断/漏段
  const OUTLINE_MAX_CHARS = 60000; // 阶段2（分集纲要）整篇一次生成的输入上限（ADR 0013 §3.4），超过才分块
  const OVERLAP_PARAGRAPHS = 2; // 阶段2分块重叠段落数
  const FILL_CHUNK_CHARS = 1500; // 遗漏区间补全时单次补调用的输入上限
  const MAX_FILL_DEPTH = 4; // 补全仍不完整时对半拆分的最大递归深度
  const TAIL_COVER_THRESHOLD = 30; // 片尾连续未覆盖 <30 条放过（闲谈/片尾小尾巴）；其它任何遗漏都必须补齐
  const G = typeof window !== "undefined" ? window : globalThis;
  const P = G.kebanPrompts; // 提示词模板（prompts.js）

  // ---------- 字幕清洗：仅去行首语气词（纠错由 LLM 按课程上下文推断，程序不做确定性替换） ----------
  function cleanText(text) {
    return text.replace(FILLER_RE, "");
  }
  function cleanItems(items) {
    const cleaned = [];
    for (const x of items) {
      const t = cleanText(x.text);
      if (t) cleaned.push({ ...x, text: t });
    }
    return cleaned;
  }

  // 单块超过 5 句时按 3-4 句重新分自然段；只插入空行，不改动文字
  function reflowParagraphs(content) {
    const SENT_RE = /.+?(?:[。！？!?…]+[”’」』）)》\]]*|$)/gs;
    const blocks = [];
    for (const raw of String(content || "").split("\n\n")) {
      const block = raw.trim();
      if (!block) continue;
      const sents = [...block.matchAll(SENT_RE)].map((m) => m[0]).filter((s) => s.trim());
      const n = sents.length;
      if (n <= 5) {
        blocks.push(block);
        continue;
      }
      const k = Math.ceil(n / 4);
      const base = Math.floor(n / k);
      const rem = n % k;
      let pos = 0;
      for (let g = 0; g < k; g++) {
        const size = base + (g < rem ? 1 : 0);
        blocks.push(
          sents
            .slice(pos, pos + size)
            .join("")
            .trim(),
        );
        pos += size;
      }
    }
    return blocks.join("\n\n");
  }

  // ---------- segment 索引与时间反查：模型只引用 id，时间戳由程序计算 ----------
  function buildSegmentIndex(items) {
    // 字幕行自带持久 id（ADR 0021）；删行后允许编号缺口，不再按位置重排；无 id 的旧数据/测试回退顺序编号
    let max = 0;
    for (const x of items || []) {
      const m = /^s(\d+)$/.exec(x?.id || "");
      if (m) max = Math.max(max, Number(m[1]));
    }
    const out = [];
    for (const x of items || []) {
      if (!cleanText(x.text)) continue;
      let id = x.id;
      if (!id) {
        max += 1;
        id = "s" + String(max).padStart(4, "0");
      }
      out.push({ id, t: x.t, text: x.text });
    }
    return out;
  }
  function resolveTimeRange(ids, index) {
    const hits = index.filter((x) => ids.includes(x.id));
    if (!hits.length) return null;
    return { start: Math.min(...hits.map((x) => x.t)), end: Math.max(...hits.map((x) => x.t)) };
  }
  function formatItems(items) {
    return items.map((x) => `[${x.id}] ${x.text}`).join("\n");
  }

  // 按字符上限顺序切分，保持字幕顺序
  function splitItemsByChars(items, limit) {
    const out = [];
    let cur = [],
      chars = 0;
    for (const x of items) {
      const len = x.text.length;
      if (cur.length && chars + len > limit) {
        out.push(cur);
        cur = [];
        chars = 0;
      }
      cur.push(x);
      chars += len;
    }
    if (cur.length) out.push(cur);
    return out;
  }

  // ---------- 语义分块（停顿 4s 切分 + 3000 字上限；分块调用由 groupBatches 处理） ----------
  function chunk(items) {
    const blocks = [];
    let cur = [items[0]];
    for (const r of items.slice(1)) {
      if (r.t - cur[cur.length - 1].t > 4) {
        blocks.push(cur);
        cur = [r];
      } else {
        cur.push(r);
      }
    }
    blocks.push(cur);
    const out = [];
    for (const b of blocks) {
      const chars = b.reduce((s, x) => s + x.text.length, 0);
      if (chars <= 3000 || b.length <= 1) out.push(b);
      else out.push(...splitItemsByChars(b, 3000));
    }
    return out;
  }

  // 分块批次：按字符上限合并；批次之间不重叠，避免同一条字幕在两个批次里重复成段
  function groupBatches(blocks, limit) {
    const batches = [];
    let cur = [],
      curChars = 0;
    for (const b of blocks) {
      const chars = b.reduce((s, x) => s + x.text.length, 0);
      if (cur.length && curChars + chars > limit) {
        batches.push(cur);
        cur = [];
        curChars = 0;
      }
      cur.push(...b);
      curChars += chars;
    }
    if (cur.length) batches.push(cur);
    return batches;
  }

  // ---------- 提示词模板（prompts.js：CORE / DOC_SYSTEM / OUTLINE_SYSTEM） ----------

  // JSON 解析失败（输出截断/格式损坏）时重试一次，提示压缩输出
  async function chatJson(system, user, extraHint) {
    let json;
    try {
      json = G.kebanLLM.extractJson(await G.kebanLLM.chat(system, user));
    } catch {
      const hint =
        (extraHint ? extraHint + "；" : "") +
        "上一轮输出 JSON 无法解析（格式错误或截断），请重新输出合法完整的 JSON：确保属性名后冒号、逗号正确，内容保持紧凑，不要省略任何引用";
      json = G.kebanLLM.extractJson(await G.kebanLLM.chat(system, user + "\n\n" + hint));
    }
    return json;
  }

  function rejectedHint(rejected) {
    if (!rejected?.length) return "";
    const lines = rejected
      .map((r) => `- [${r.segmentId}] ${r.originalText || r.before || ""} → ${r.correctedText || r.after || ""}`)
      .join("\n");
    return `\n\n以下纠错曾被用户撤销，不得采用：\n${lines}`;
  }

  function glossaryHint(glossary) {
    if (!glossary?.length) return "";
    const lines = glossary
      .map(
        (g) =>
          `- [${g.id || ""}] ${g.term}${g.aliases?.length ? `（${g.aliases.join("、")}）` : ""}${g.explanation ? `：${g.explanation}` : ""}`,
      )
      .join("\n");
    return `\n\n本课程已确认术语（以其为准；若发现术语表有误，记入 unresolved_items，不得自行改写）：\n${lines}`;
  }

  async function callDocLLM(videoTitle, courseTitle, items, hint, rejected = [], glossary = []) {
    const json = await chatJson(
      P.DOC_SYSTEM,
      `视频标题：${videoTitle}\n\n课程名称：${courseTitle || "（未知）"}\n\n字幕内容：\n${formatItems(items)}${glossaryHint(glossary)}${rejectedHint(rejected)}${hint ? "\n\n" + hint : ""}`,
    );
    if (!Array.isArray(json.paragraphs) || !json.paragraphs.length) throw new Error("LLM 输出格式异常");
    return json;
  }

  // 段落引用校验：source_segment_ids 必须真实存在；非法/缺失字段的段落丢弃，空引用段落触发重试
  function validateParagraphs(json, index, strict) {
    const valid = new Set(index.map((x) => x.id));
    const mapped = (json.paragraphs || [])
      .map((p) => ({ ...p, source_segment_ids: (p.source_segment_ids || []).filter((id) => valid.has(id)) }))
      .filter((p) => p.title && p.content);
    const bad = mapped.filter((p) => !p.source_segment_ids.length);
    if (!strict && bad.length) return { ok: false, badCount: bad.length };
    const good = mapped.filter((p) => p.source_segment_ids.length);
    if (!good.length) throw new Error("段落引用校验失败");
    return { ok: true, paragraphs: good };
  }

  // 批次内未被任何段落引用的字幕，按连续区间返回（中段漏段、尾部缺失都能发现）
  function uncoveredRuns(batch, paragraphs) {
    const covered = new Set();
    for (const p of paragraphs) for (const id of p.source_segment_ids || []) covered.add(id);
    const runs = [];
    let cur = [];
    for (const it of batch) {
      if (covered.has(it.id)) {
        if (cur.length) {
          runs.push(cur);
          cur = [];
        }
      } else cur.push(it);
    }
    if (cur.length) runs.push(cur);
    return runs;
  }

  async function generateDocument(videoTitle, items, courseTitle, options = {}) {
    const cleaned = cleanItems(items);
    if (!cleaned.length) throw new Error("无有效字幕内容");
    const index = buildSegmentIndex(cleaned);
    const rejected = options.rejectedCorrections || [];
    const glossary = options.glossary || [];
    const totalChars = index.reduce((s, x) => s + x.text.length, 0);
    const batches = totalChars <= MAX_CALL_CHARS ? [index] : groupBatches(chunk(index), MAX_CALL_CHARS);
    const onProgress = typeof options.onProgress === "function" ? options.onProgress : null;
    if (onProgress) onProgress({ done: 0, total: batches.length });
    const results = [];

    const callValidated = async (batch, hint) => {
      let json = await callDocLLM(videoTitle, courseTitle, batch, hint, rejected, glossary);
      let v = validateParagraphs(json, index, false);
      if (!v.ok) {
        const retryHint = `${hint ? hint + "；" : ""}上一轮有 ${v.badCount} 个段落的 source_segment_ids 为空，请为每段关联真实存在的 segment_id 后重新输出完整 JSON`;
        json = await callDocLLM(videoTitle, courseTitle, batch, retryHint, rejected, glossary);
        v = validateParagraphs(json, index, true);
      }
      return { paragraphs: v.paragraphs, json };
    };

    const isOutputFailure = (e) =>
      /JSON 解析失败|LLM 输出未包含 JSON|LLM 输出格式异常|段落引用校验失败/.test(String(e?.message || e));

    const gapHint = (run, kind) => {
      const range = run.length > 1 ? `${run[0].id}–${run[run.length - 1].id}` : run[0].id;
      const where = kind === "tail" ? "该批末尾" : "以下";
      return `上一轮文稿遗漏了${where} ${run.length} 条字幕（${range}），请只根据这些字幕生成对应的精读文稿段落，并输出完整 JSON`;
    };

    // 模型输出截断/只写了一部分时：对遗漏字幕单独补生成；仍不完整就对半拆分递归
    const fill = async (run, kind, depth) => {
      if (!run.length) return;
      let pending = run;
      let tries = run.length <= 2 ? 2 : 1;
      while (pending.length && tries > 0) {
        tries--;
        let res = null;
        try {
          res = await callValidated(pending, gapHint(pending, kind));
        } catch (e) {
          if (!isOutputFailure(e)) throw e;
        }
        if (res) {
          results.push(res);
          const left = uncoveredRuns(pending, res.paragraphs);
          if (!left.length) return;
          pending = left.flat();
        }
        if (!pending.length) return;
        if (tries > 0) continue;
        if (depth >= MAX_FILL_DEPTH || pending.length <= 1) return;
        const half = Math.ceil(pending.length / 2);
        await fill(pending.slice(0, half), kind, depth + 1);
        await fill(pending.slice(half), kind, depth + 1);
        return;
      }
    };

    const fillRun = async (run, kind) => {
      for (const piece of splitItemsByChars(run, FILL_CHUNK_CHARS)) await fill(piece, kind, 0);
    };

    for (let bi = 0; bi < batches.length; bi++) {
      const batch = batches[bi];
      const isLastBatch = bi === batches.length - 1;
      let res = null;
      try {
        res = await callValidated(batch, "");
      } catch (e) {
        if (!isOutputFailure(e)) throw e;
      }
      if (!res) {
        await fillRun(batch, "mid");
      } else {
        results.push(res);
        const runs = uncoveredRuns(batch, res.paragraphs);
        for (const run of runs) {
          const isSuffix = run[run.length - 1].id === batch[batch.length - 1].id;
          if (isLastBatch && isSuffix && run.length < TAIL_COVER_THRESHOLD) continue;
          await fillRun(run, isSuffix ? "tail" : "mid");
        }
      }
      if (onProgress) onProgress({ done: bi + 1, total: batches.length });
    }

    // 完整性校验：除片尾小尾巴外不允许有字幕未被任何段落引用，避免静默保存残缺文稿
    const covered = new Set();
    for (const r of results) for (const p of r.paragraphs) for (const id of p.source_segment_ids) covered.add(id);
    const missing = index.filter((x) => !covered.has(x.id));
    if (missing.length) {
      let tailLen = 0;
      for (let i = index.length - 1; i >= 0 && !covered.has(index[i].id); i--) tailLen++;
      if (!(missing.length === tailLen && tailLen < TAIL_COVER_THRESHOLD)) {
        throw new Error(
          `文稿生成不完整：仍有 ${missing.length} 条字幕未被整理（${missing[0].id}–${missing[missing.length - 1].id}），请重试`,
        );
      }
    }
    // 合并：段落重编号、纠错只收 high、medium/low 转 unresolved、quality_report 逐项合并
    const validSet = new Set(index.map((x) => x.id));
    let n = 0;
    const segments = [];
    const correctionsApplied = [];
    const unresolved = [];
    const q = {
      preserves_original_order: true,
      preserves_arguments: true,
      preserves_examples: true,
      contains_external_content: false,
    };
    for (const r of results) {
      for (const p of r.paragraphs) {
        const t = resolveTimeRange(p.source_segment_ids, index);
        segments.push({
          paragraph_id: "p" + String(++n).padStart(3, "0"),
          title: p.title,
          content: reflowParagraphs(p.content),
          source_segment_ids: p.source_segment_ids,
          start: t ? t.start : 0,
          end: t ? t.end : 0,
        });
      }
      for (const c of r.json.corrections_applied || []) {
        if (c.confidence === "high" && c.source_segment_id && validSet.has(c.source_segment_id)) {
          correctionsApplied.push({ ...c, source: c.source === "glossary" ? "glossary" : "model" });
        } else if (c.original_text) {
          unresolved.push({
            source_segment_ids: c.source_segment_id && validSet.has(c.source_segment_id) ? [c.source_segment_id] : [],
            original_text: c.original_text,
            possible_interpretations: [],
            confidence: c.confidence === "high" ? "medium" : c.confidence || "low",
            reason: "LLM 纠错置信度不足，保留原表达待核实",
          });
        }
      }
      for (const u of r.json.unresolved_items || []) {
        if (!u.original_text) continue;
        unresolved.push({ ...u, source_segment_ids: (u.source_segment_ids || []).filter((id) => validSet.has(id)) });
      }
      const qr = r.json.quality_report || {};
      q.preserves_original_order = q.preserves_original_order && qr.preserves_original_order !== false;
      q.preserves_arguments = q.preserves_arguments && qr.preserves_arguments !== false;
      q.preserves_examples = q.preserves_examples && qr.preserves_examples !== false;
      q.contains_external_content = q.contains_external_content || !!qr.contains_external_content;
    }
    q.all_paragraphs_have_source_ids = segments.every((s) => s.source_segment_ids.length);
    const disciplineContext = [];
    const seenTerms = new Set();
    for (const r of results) {
      for (const t of r.json.discipline_context || []) {
        const term = String((t && t.term) || "").trim();
        if (!term) continue;
        const key = term.toLowerCase();
        if (seenTerms.has(key)) continue;
        seenTerms.add(key);
        disciplineContext.push({
          term,
          aliases: Array.isArray(t.aliases) ? t.aliases.map(String).filter(Boolean) : [],
          explanation: String(t.explanation || "").trim(),
          evidence: Array.isArray(t.evidence) ? t.evidence.map(String) : t.evidence ? [String(t.evidence)] : [],
        });
      }
    }
    return {
      segments,
      meta: {
        corrections_applied: correctionsApplied,
        unresolved_items: unresolved,
        quality_report: q,
        discipline_context: disciplineContext,
        prompt_version: P.PROMPT_VERSION,
      },
    };
  }

  // ---------- 阶段 2：分集纲要生成（基于精读文稿 + 课程目录，输出可走通的授课思路路线） ----------

  // 新/旧文稿统一为 {paragraph_id, title, content}；旧文稿（无 paragraph_id）程序补编号
  function normalizeDocumentForOutline(document) {
    if (!document || !document.length) return null;
    return document.map((p, i) => ({
      paragraph_id: p.paragraph_id || "p" + String(i + 1).padStart(3, "0"),
      title: p.title || "",
      content: p.content || p.body || "",
    }));
  }

  // 课程目录只给标题与顺序，▶ 标当前集；只用于定位，不把其他集内容带进大纲
  function formatOutlineCatalog(catalog, currentBvid, currentCid, videoTitle) {
    const list = Array.isArray(catalog) ? catalog : [];
    if (!list.length) return "";
    let idx = -1;
    if (currentBvid != null || currentCid != null) {
      idx = list.findIndex(
        (e) =>
          e &&
          ((currentBvid != null &&
            e.bvid === currentBvid &&
            (currentCid == null || String(e.cid) === String(currentCid))) ||
            (currentBvid == null && currentCid != null && String(e.cid) === String(currentCid))),
      );
    }
    const lines = list.map((e, i) => `${i + 1}. ${i === idx ? "▶ " : ""}${(e && e.title) || ""}`);
    const cur = idx >= 0 ? `当前集：第 ${idx + 1} 集 / 共 ${list.length} 集 · ${list[idx].title || videoTitle}\n` : "";
    return `${cur}课程目录（仅标题与顺序，▶ 为当前集）：\n${lines.join("\n")}`;
  }

  async function callOutlineLLM(videoTitle, courseTitle, article, hint, glossary = [], options = {}) {
    const catalogText = formatOutlineCatalog(options.catalog, options.currentBvid, options.currentCid, videoTitle);
    const user =
      `视频标题：${videoTitle}\n\n课程名称：${courseTitle || "（未知）"}${catalogText ? "\n\n" + catalogText : ""}` +
      `\n\n精读文稿（本集，共 ${article.length} 段）：\n${JSON.stringify(article)}${glossaryHint(glossary)}${hint ? "\n\n" + hint : ""}`;
    const json = await chatJson(P.OUTLINE_SYSTEM, user);
    if (!json || !Array.isArray(json.sections)) throw new Error("LLM 输出格式异常");
    return json;
  }

  function outlineSourceType(v) {
    return v === "explicit" || v === "inferred" ? v : "inferred";
  }

  // 程序校验（ADR 0013 §3.4）：引用有效 / 顺序单调 / 覆盖无洞；返回 { outline, problems }
  function normalizeOutline(json, article, expectedIds = null) {
    const order = new Map(article.map((p, i) => [p.paragraph_id, i]));
    const expected = expectedIds || article.map((p) => p.paragraph_id);
    const problems = [];
    let dropped = 0;
    const validIds = (raw) => {
      if (!Array.isArray(raw) || !raw.length) return null;
      const ids = [...new Set(raw.filter((id) => typeof id === "string" && order.has(id)))];
      if (ids.length !== raw.length || !ids.length) return null;
      return ids;
    };

    const cleanNode = (n) => {
      if (!n || typeof n !== "object") {
        dropped++;
        return null;
      }
      const title = typeof n.title === "string" ? n.title.trim() : "";
      const content = typeof n.content === "string" ? n.content.trim() : "";
      const pids = validIds(n.paragraph_ids);
      if (!title || !content || !pids) {
        dropped++;
        return null;
      }
      const node = {
        title,
        content,
        source_type: outlineSourceType(n.source_type),
        paragraph_ids: pids,
        children: [],
      };
      const q = typeof n.question === "string" ? n.question.trim() : "";
      if (q) node.question = q;
      const kids = Array.isArray(n.children) ? n.children : [];
      node.children = kids.map(cleanNode).filter(Boolean);
      return node;
    };

    const sections = (Array.isArray(json.sections) ? json.sections : []).map(cleanNode).filter(Boolean);
    if (!sections.length) problems.push("sections 为空");

    // 顺序单调：前序遍历，节点所引段落最小下标非递减
    let prevMin = -1;
    let monotonic = true;
    const covered = new Set();
    const walk = (ns) => {
      for (const n of ns) {
        for (const id of n.paragraph_ids) covered.add(id);
        const min = Math.min(...n.paragraph_ids.map((id) => order.get(id)));
        if (min < prevMin) monotonic = false;
        prevMin = Math.max(prevMin, min);
        walk(n.children);
      }
    };
    walk(sections);
    if (!monotonic) problems.push("节点顺序与段落顺序不一致（前序段落下标回落）");

    // 覆盖：全部节点引用 ∪ omitted_paragraphs = 当前文稿全部段落
    const omitted = [];
    for (const o of Array.isArray(json.omitted_paragraphs) ? json.omitted_paragraphs : []) {
      const pids = validIds(o && o.paragraph_ids);
      const reason = o && typeof o.reason === "string" ? o.reason.trim() : "";
      if (!pids || !reason) {
        dropped++;
        continue;
      }
      omitted.push({ paragraph_ids: pids, reason });
      for (const id of pids) covered.add(id);
    }
    const expectedSet = new Set(expected);
    const missing = expected.filter((id) => expectedSet.has(id) && !covered.has(id));
    if (missing.length) problems.push(`未覆盖段落：${missing.slice(0, 8).join("、")}`);

    let coreQuestion = null;
    const cq = json.core_question;
    if (cq && typeof cq.question === "string" && cq.question.trim()) {
      const pids = validIds(cq.paragraph_ids);
      if (pids) {
        coreQuestion = {
          question: cq.question.trim(),
          source_type: outlineSourceType(cq.source_type),
          paragraph_ids: pids,
        };
      } else dropped++;
    } else dropped++;

    let coursePosition = {
      position: "",
      role: "",
      relation_to_previous: [],
      relation_to_following: [],
      source_type: "catalog_inferred",
      paragraph_ids: [],
    };
    const cp = json.course_position;
    if (cp && typeof cp.position === "string" && cp.position.trim()) {
      const rel = (arr) =>
        Array.isArray(arr)
          ? arr.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim())
          : [];
      let sourceType = cp.source_type === "explicit" ? "explicit" : "catalog_inferred";
      let pids = sourceType === "explicit" ? validIds(cp.paragraph_ids) : [];
      if (sourceType === "explicit" && !pids) {
        sourceType = "catalog_inferred";
        pids = [];
      }
      coursePosition = {
        position: cp.position.trim(),
        role: typeof cp.role === "string" ? cp.role.trim() : "",
        relation_to_previous: rel(cp.relation_to_previous),
        relation_to_following: rel(cp.relation_to_following),
        source_type: sourceType,
        paragraph_ids: pids || [],
      };
    }

    const KINDS = new Set(["structure", "attribution", "concept", "other"]);
    const unresolved = [];
    for (const u of Array.isArray(json.unresolved) ? json.unresolved : []) {
      const pids = validIds(u && u.paragraph_ids);
      const text = u && typeof u.text === "string" ? u.text.trim() : "";
      const reason = u && typeof u.reason === "string" ? u.reason.trim() : "";
      if (!pids || !text || !reason) {
        dropped++;
        continue;
      }
      unresolved.push({
        paragraph_ids: pids,
        kind: KINDS.has(u.kind) ? u.kind : "other",
        text,
        reason,
      });
      if (unresolved.length >= 3) break;
    }

    const theme = typeof json.theme === "string" ? json.theme.trim() : "";
    if (!theme) problems.push("theme 为空");
    if (dropped) problems.push(`已丢弃 ${dropped} 个引用无效或字段缺失的条目`);

    return {
      outline: {
        theme,
        core_question: coreQuestion,
        course_position: coursePosition,
        sections,
        omitted_paragraphs: omitted,
        unresolved,
      },
      problems,
    };
  }

  // id 重编号（树前序 node_id / unresolved uid）+ unresolved 状态兜底
  function renumberOutline(json) {
    let n = 0;
    const walk = (nodes) =>
      (nodes || []).map((x) => {
        const out = { ...x, node_id: "n" + String(++n).padStart(3, "0") };
        out.children = walk(x.children || []);
        return out;
      });
    return {
      ...json,
      sections: walk(json.sections || []),
      unresolved: (json.unresolved || []).map((u, i) => ({
        ...u,
        uid: "u" + String(i + 1).padStart(3, "0"),
        status: u.status || "pending",
      })),
    };
  }

  function mergeOutlines(a, b) {
    return {
      theme: a.theme || b.theme || "",
      core_question: a.core_question || b.core_question || null,
      course_position: a.course_position || b.course_position || null,
      sections: [...(a.sections || []), ...(b.sections || [])],
      omitted_paragraphs: [...(a.omitted_paragraphs || []), ...(b.omitted_paragraphs || [])],
      unresolved: [...(a.unresolved || []), ...(b.unresolved || [])].slice(0, 3),
    };
  }

  function outlineRetryHint(problems) {
    return `上一轮存在问题，请修正后重新输出完整 JSON：${problems.slice(0, 5).join("；")}`;
  }

  async function generateOutline(videoTitle, document, courseTitle, options = {}) {
    const article = normalizeDocumentForOutline(document);
    if (!article) throw new Error("需先生成精读文稿");
    const glossary = options.glossary || [];
    const ctx = { catalog: options.catalog, currentBvid: options.currentBvid, currentCid: options.currentCid };
    const totalChars = JSON.stringify(article).length;
    const onProgress = typeof options.onProgress === "function" ? options.onProgress : null;

    if (totalChars <= OUTLINE_MAX_CHARS) {
      if (onProgress) onProgress({ done: 0, total: 1 });
      let raw = await callOutlineLLM(videoTitle, courseTitle, article, "", glossary, ctx);
      let res = normalizeOutline(raw, article);
      if (res.problems.length) {
        raw = await callOutlineLLM(videoTitle, courseTitle, article, outlineRetryHint(res.problems), glossary, ctx);
        res = normalizeOutline(raw, article);
      }
      if (onProgress) onProgress({ done: 1, total: 1 });
      return renumberOutline(res.outline);
    }

    // 超长文稿：按段落分组（组间重叠末尾 2 段）逐组生成后合并（极少触发）
    const groups = [];
    let group = [];
    let chars = 0;
    for (const p of article) {
      const c = JSON.stringify(p).length;
      if (group.length && chars + c > OUTLINE_MAX_CHARS) {
        groups.push(group);
        group = [];
        chars = 0;
      }
      group.push(p);
      chars += c;
    }
    if (group.length) groups.push(group);
    for (let i = 1; i < groups.length; i++) groups[i] = [...groups[i - 1].slice(-OVERLAP_PARAGRAPHS), ...groups[i]];
    const merged = [];
    if (onProgress) onProgress({ done: 0, total: groups.length });
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi];
      const ids = g.map((p) => p.paragraph_id);
      let raw = await callOutlineLLM(videoTitle, courseTitle, g, "", glossary, ctx);
      let res = normalizeOutline(raw, article, ids);
      if (res.problems.length) {
        raw = await callOutlineLLM(videoTitle, courseTitle, g, outlineRetryHint(res.problems), glossary, ctx);
        res = normalizeOutline(raw, article, ids);
      }
      merged.push(res.outline);
      if (onProgress) onProgress({ done: gi + 1, total: groups.length });
    }
    return renumberOutline(merged.reduce(mergeOutlines));
  }

  // ---------- 纠错落到字幕层：校验原文命中、生成 before/after 账本、支持撤销重建 ----------
  // 按字幕行自带的持久 id 查下标（已删除的 id 不命中）；无 id 的旧数据/测试回退为按非空行顺序推算
  function segmentRawIndex(items, id) {
    if (!id || !Array.isArray(items)) return -1;
    if (items.some((x) => x && x.id)) {
      const hit = items.findIndex((x) => x && x.id === id);
      return hit >= 0 && cleanText(items[hit].text || "") ? hit : -1;
    }
    let n = 0;
    for (let i = 0; i < items.length; i++) {
      if (!cleanText(items[i].text || "")) continue;
      n++;
      if ("s" + String(n).padStart(4, "0") === id) return i;
    }
    return -1;
  }

  function segmentIdForRawIndex(items, rawIndex) {
    if (rawIndex < 0 || rawIndex >= items.length) return null;
    const x = items[rawIndex];
    if (!cleanText(x.text || "")) return null;
    if (x.id && /^s\d+$/.test(x.id)) return x.id;
    let n = 0;
    for (let i = 0; i <= rawIndex; i++) {
      if (cleanText(items[i].text || "")) n++;
    }
    return "s" + String(n).padStart(4, "0");
  }

  function detectMissingIntervals(items, gapSec = 30) {
    if (!Array.isArray(items) || items.length < 2) return [];
    const gaps = [];
    if (items[0].t >= gapSec) gaps.push({ start: 0, end: items[0].t, gap: Math.round(items[0].t) });
    for (let i = 0; i + 1 < items.length; i++) {
      const gap = items[i + 1].t - items[i].t;
      if (gap >= gapSec) gaps.push({ start: items[i].t, end: items[i + 1].t, gap: Math.round(gap) });
    }
    return gaps.map((g, i) => ({ ...g, id: "g" + String(i + 1), status: "pending" }));
  }

  function matchedGlossary(entries, items) {
    if (!Array.isArray(entries) || !entries.length || !Array.isArray(items)) return [];
    const text = items
      .map((x) => String(x.text || ""))
      .join("\n")
      .toLowerCase();
    return entries.filter((e) => {
      if (!e || e.status !== "confirmed") return false;
      const terms = [e.term, ...(Array.isArray(e.aliases) ? e.aliases : [])].map((x) => String(x || "").toLowerCase());
      return terms.some((t) => t && text.includes(t));
    });
  }

  // discipline_context.evidence（segment_id 字符串）规整为 ADR 0013 §5.2 对象数组
  function normalizeGlossaryEvidence(raw, ctx = {}) {
    const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
    const out = [];
    for (const item of list) {
      if (typeof item === "string") {
        const s = item.trim();
        if (!s) continue;
        if (/^s\d+$/.test(s) && Array.isArray(ctx.items)) {
          const idx = segmentRawIndex(ctx.items, s);
          const sub = idx >= 0 ? ctx.items[idx] : null;
          if (sub) {
            const ev = {};
            if (ctx.bvid) ev.bvid = ctx.bvid;
            if (ctx.cid) ev.cid = String(ctx.cid);
            if (Number.isFinite(sub.t)) ev.t = sub.t;
            ev.quote = sub.text;
            out.push(ev);
            continue;
          }
        }
        out.push({ quote: s });
      } else if (item && typeof item === "object") {
        const ev = {};
        if (item.bvid != null) ev.bvid = String(item.bvid);
        if (item.cid != null) ev.cid = String(item.cid);
        if (item.t != null && Number.isFinite(Number(item.t))) ev.t = Number(item.t);
        if (item.quote != null) ev.quote = String(item.quote);
        if (Object.keys(ev).length) out.push(ev);
      }
    }
    return out;
  }

  function applyModelCorrections(items, corrections = [], rejected = []) {
    const next = items.map((x) => ({ ...x }));
    const records = [];
    const unresolved = [];
    for (const c of corrections) {
      const idx = segmentRawIndex(items, c.source_segment_id);
      const line = idx >= 0 ? next[idx] : null;
      const originalText = c.original_text || "";
      const correctedText = c.corrected_text || "";
      if (!line || !originalText || !correctedText || !line.text.includes(originalText)) {
        if (originalText) {
          unresolved.push({
            source_segment_ids: c.source_segment_id && line ? [c.source_segment_id] : [],
            original_text: originalText,
            possible_interpretations: [],
            confidence: "medium",
            reason: "纠错原文未在字幕行中找到，保留原样待核实",
          });
        }
        continue;
      }
      const rejectedHit = rejected.some(
        (r) =>
          r.segmentId === c.source_segment_id &&
          (r.originalText || "") === originalText &&
          (r.correctedText || "") === correctedText,
      );
      if (rejectedHit) continue;
      const before = line.text;
      const after = before.split(originalText).join(correctedText);
      if (!after || after === before) continue;
      line.text = after;
      records.push({
        segmentId: c.source_segment_id,
        before,
        after,
        originalText,
        correctedText,
        kind: c.error_type || "other",
        origin: c.source === "glossary" ? "glossary" : "model",
        status: "applied",
        confidence: c.confidence || "high",
        reason: c.reason || "",
        glossaryId: c.glossary_id || null,
        time: line.t,
        createdAt: c.createdAt || Date.now(),
      });
    }
    return { items: next, records, unresolved };
  }

  function rebuildSegmentText(baseText, records = []) {
    let text = baseText;
    for (const r of records) {
      if (r.status === "rejected") continue;
      if (r.origin === "user") {
        text = r.after;
        continue;
      }
      if (r.originalText && r.correctedText && text.includes(r.originalText)) {
        text = text.split(r.originalText).join(r.correctedText);
      } else {
        text = r.after;
      }
    }
    return text;
  }

  // ---------- SRT/VTT 字幕解析（无平台字幕时上传兜底） ----------
  function parseSubtitleText(text) {
    const lines = text.replace(/\r/g, "").split("\n");
    const items = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i].trim();
      const m = line.match(/^(\d{1,2}):(\d{2}):(\d{2})[.,](\d{3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[.,](\d{3})/);
      if (m) {
        const sec = (h, mi, s, ms) => +h * 3600 + +mi * 60 + +s + +ms / 1000;
        const start = Math.round(sec(m[1], m[2], m[3], m[4]) * 1000) / 1000;
        const end = Math.round(sec(m[5], m[6], m[7], m[8]) * 1000) / 1000;
        i++;
        const texts = [];
        while (i < lines.length && lines[i].trim() !== "") {
          const t = lines[i].trim();
          if (/^\d+$/.test(t) || /-->/.test(t)) break;
          texts.push(t.replace(/<[^>]+>/g, "")); // 去 VTT 标签
          i++;
        }
        if (texts.length) {
          const item = { t: start, text: texts.join("") };
          if (end > start) item.end = end;
          items.push(item);
        }
        continue;
      }
      i++;
    }
    return items;
  }

  G.kebanPipeline = {
    cleanText,
    reflowParagraphs,
    chunk,
    parseSubtitleText,
    buildSegmentIndex,
    resolveTimeRange,
    generateDocument,
    generateOutline,
    segmentRawIndex,
    segmentIdForRawIndex,
    detectMissingIntervals,
    matchedGlossary,
    normalizeGlossaryEvidence,
    applyModelCorrections,
    rebuildSegmentText,
  };
})();
