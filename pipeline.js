// 课伴内容管线（ADR 0001）：字幕清洗 → 分块 → 精读文稿 → 核心纲要 → 课程纲要
// 程序侧控制：segment_id 溯源、时间戳程序反查、引用校验、纠错分层（LLM 推断）、长视频分块
(() => {
  const FILLERS = ["那么", "当然", "就是说", "嗯", "啊", "呃", "对吧", "所以说", "然后"];
  const FILLER_RE = new RegExp("^(?:" + FILLERS.join("|") + ")+");
  const UNIT_MAX_CHARS = 1500; // 阶段1（精读文稿）单单元输入上限（字符），分单元生成；过大易截断/漏段
  const UNIT_MIN_FILL_RATIO = 0.6; // 长块内选切点时只在窗口后半段找最大停顿
  const CONTEXT_ITEMS = 10; // 传给下一单元的前文字幕条数上限（仅供衔接，不可引用）
  const CONTEXT_CHARS = 150; // 前文字符上限
  const MAX_SPLIT_DEPTH = 4; // 单元仍有遗漏时对半拆分的最大深度，超过则程序兜底
  const TAIL_COVER_THRESHOLD = 30; // 片尾连续未覆盖 <30 条放过（闲谈/片尾小尾巴）；其它任何遗漏都必须补齐
  const SKIP_MAX_ITEMS = 5; // 模型可声明略过的非讲授连续字幕条数上限
  const SKIP_MAX_CHARS = 60; // 单段可略过的非讲授字幕字数上限
  const SKIP_MAX_RATIO = 0.1; // 单次输入中可略过字幕的总字数占比上限
  const FALLBACK_TITLE = "原始字幕（未整理）";
  const OUTLINE_MAX_CHARS = 60000; // 阶段2（分集纲要）整篇一次生成的输入上限（ADR 0013 §3.4），超过才分块
  const OVERLAP_PARAGRAPHS = 2; // 阶段2分块重叠段落数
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

  // ---------- 生成单元：停顿 4s 切块，超限的长块在窗口后半段的最大停顿处切开，再按字数合并 ----------
  function splitAtLongestPause(block, limit) {
    const out = [];
    let rest = block;
    while (rest.length) {
      let total = 0;
      for (const x of rest) total += x.text.length;
      if (total <= limit) {
        out.push(rest);
        break;
      }
      let acc = 0;
      let cut = 0;
      let bestAt = 0;
      let bestGap = -1;
      for (let i = 0; i < rest.length; i++) {
        acc += rest[i].text.length;
        if (acc > limit) break;
        cut = i + 1;
        if (acc >= limit * UNIT_MIN_FILL_RATIO) {
          const gap = i + 1 < rest.length ? rest[i + 1].t - rest[i].t : 0;
          if (gap > bestGap) {
            bestGap = gap;
            bestAt = i + 1;
          }
        }
      }
      const at = bestAt || cut || 1;
      out.push(rest.slice(0, at));
      rest = rest.slice(at);
    }
    return out;
  }

  function planUnits(items) {
    if (!items.length) return [];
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
    const units = [];
    let unit = [];
    let chars = 0;
    for (const piece of blocks.flatMap((b) => splitAtLongestPause(b, UNIT_MAX_CHARS))) {
      const c = piece.reduce((s, x) => s + x.text.length, 0);
      if (unit.length && chars + c > UNIT_MAX_CHARS) {
        units.push(unit);
        unit = [];
        chars = 0;
      }
      unit.push(...piece);
      chars += c;
    }
    if (unit.length) units.push(unit);
    return units;
  }

  // 上一单元末尾字幕，只作下一单元的衔接参考，不携带 id、不可引用
  function tailContext(unit) {
    const lines = [];
    let chars = 0;
    for (let i = unit.length - 1; i >= 0 && lines.length < CONTEXT_ITEMS && chars < CONTEXT_CHARS; i--) {
      lines.unshift(unit[i].text);
      chars += unit[i].text.length;
    }
    return lines.join("\n");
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

  async function callDocLLM(videoTitle, courseTitle, items, hint, rejected = [], glossary = [], context = "") {
    const ctxBlock = context
      ? `\n\n前文（上一单元末尾字幕，仅供衔接参考，不得引用、不要重复整理；若本单元开头是它的直接续写，第一段加 "continues_previous": true，且只写续写部分）：\n${context}`
      : "";
    const json = await chatJson(
      P.DOC_SYSTEM,
      `视频标题：${videoTitle}\n\n课程名称：${courseTitle || "（未知）"}${ctxBlock}\n\n字幕内容：\n${formatItems(items)}${glossaryHint(glossary)}${rejectedHint(rejected)}${hint ? "\n\n" + hint : ""}`,
    );
    if (!json || (!Array.isArray(json.paragraphs) && !Array.isArray(json.skipped_segment_ids))) {
      throw new Error("LLM 输出格式异常");
    }
    return json;
  }

  async function extractAnnotations(videoTitle, index, courseTitle, rejected = [], glossary = []) {
    try {
      const json = await chatJson(
        P.EXTRACT_SYSTEM,
        `视频标题：${videoTitle}\n\n课程名称：${courseTitle || "（未知）"}\n\n字幕内容：\n${formatItems(index)}${glossaryHint(glossary)}${rejectedHint(rejected)}`,
      );
      return json || {};
    } catch {
      return {};
    }
  }

  // 模型声明的「非讲授、可略过」字幕：只接受本次输入内的短小连续段（≤5 条且 ≤60 字），总字数占比 ≤10%
  function acceptedSkipped(span, rawIds) {
    if (!Array.isArray(rawIds) || !rawIds.length) return new Set();
    const valid = new Set(span.map((x) => x.id));
    const picked = new Set(rawIds.filter((id) => valid.has(id)));
    if (!picked.size) return new Set();
    const runs = [];
    let cur = [];
    for (const it of span) {
      if (picked.has(it.id)) cur.push(it);
      else if (cur.length) {
        runs.push(cur);
        cur = [];
      }
    }
    if (cur.length) runs.push(cur);
    const budget = Math.floor(span.reduce((sum, x) => sum + x.text.length, 0) * SKIP_MAX_RATIO);
    const accepted = new Set();
    let used = 0;
    for (const run of runs) {
      const chars = run.reduce((sum, x) => sum + x.text.length, 0);
      if (run.length > SKIP_MAX_ITEMS || chars > SKIP_MAX_CHARS) continue;
      if (used + chars > budget) continue;
      used += chars;
      for (const it of run) accepted.add(it.id);
    }
    return accepted;
  }

  // 批次内未被任何段落引用的字幕（已声明略过的非讲授字幕不算遗漏），按连续区间返回
  function uncoveredRuns(batch, paragraphs, skipped = null) {
    const covered = new Set(skipped || []);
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
    const units = planUnits(index);
    const onProgress = typeof options.onProgress === "function" ? options.onProgress : null;
    const totalSteps = units.length + (options.skipExtraction ? 0 : 1); // 各单元 + 1 次全片纠错/术语提取
    if (onProgress) onProgress({ done: 0, total: totalSteps });
    const results = [];

    const isOutputFailure = (e) =>
      /JSON 解析失败|LLM 输出未包含 JSON|LLM 输出格式异常|段落引用校验失败/.test(String(e?.message || e));

    const callValidated = async (subset, hint, context = "") => {
      const attempt = async (promptHint) => {
        const json = await callDocLLM(videoTitle, courseTitle, subset, promptHint, rejected, glossary, context);
        const valid = new Set(subset.map((x) => x.id));
        const mapped = (Array.isArray(json.paragraphs) ? json.paragraphs : [])
          .map((p) => ({ ...p, source_segment_ids: (p.source_segment_ids || []).filter((id) => valid.has(id)) }))
          .filter((p) => p.title && p.content);
        const bad = mapped.filter((p) => !p.source_segment_ids.length);
        const good = mapped.filter((p) => p.source_segment_ids.length);
        const skipped = acceptedSkipped(subset, json.skipped_segment_ids);
        const covered = new Set([...skipped, ...good.flatMap((p) => p.source_segment_ids)]);
        return {
          json,
          paragraphs: good,
          badCount: bad.length,
          skipped,
          complete: subset.every((x) => covered.has(x.id)),
        };
      };
      let res = await attempt(hint);
      if (res.badCount) {
        const retryHint = `${hint ? hint + "；" : ""}上一轮有 ${res.badCount} 个段落的 source_segment_ids 为空，请为每段关联本单元真实存在的 segment_id 后重新输出完整 JSON`;
        res = await attempt(retryHint);
      }
      if (!res.paragraphs.length && !res.complete) throw new Error("段落引用校验失败");
      return { paragraphs: res.paragraphs, json: res.json, skipped: res.skipped };
    };

    const gapHint = (run) => {
      const range = run.length > 1 ? `${run[0].id}–${run[run.length - 1].id}` : run[0].id;
      return `上一轮文稿遗漏了以下 ${run.length} 条字幕（${range}），请只根据这些字幕生成对应的精读文稿段落，并输出完整 JSON`;
    };

    const fallbackResult = (run) => ({
      paragraphs: [
        {
          title: FALLBACK_TITLE,
          content: run.map((x) => x.text).join(""),
          source_segment_ids: run.map((x) => x.id),
          fallback: true,
        },
      ],
      json: {},
    });

    // 对区间做一次生成；仍有遗漏就对遗漏区间对半拆小重试，拆到最小/超深度仍失败则程序兜底，保证全覆盖
    const processSpan = async (span, hint, depth, opts = {}) => {
      if (!span.length) return;
      let res = null;
      try {
        res = await callValidated(span, hint, opts.context || "");
      } catch (e) {
        if (!isOutputFailure(e)) throw e;
      }
      if (res) results.push(res);
      const left = res ? uncoveredRuns(span, res.paragraphs, res.skipped) : [span];
      for (const run of left) {
        const isDocTail =
          depth === 0 &&
          opts.allowTailSkip &&
          run[run.length - 1].id === span[span.length - 1].id &&
          run.length < TAIL_COVER_THRESHOLD;
        if (isDocTail) continue;
        if (run.length <= 1 || depth >= MAX_SPLIT_DEPTH) {
          results.push(fallbackResult(run));
          continue;
        }
        const half = Math.ceil(run.length / 2);
        await processSpan(run.slice(0, half), gapHint(run.slice(0, half)), depth + 1);
        await processSpan(run.slice(half), gapHint(run.slice(half)), depth + 1);
      }
    };

    for (let ui = 0; ui < units.length; ui++) {
      await processSpan(units[ui], "", 0, {
        context: ui > 0 ? tailContext(units[ui - 1]) : "",
        allowTailSkip: ui === units.length - 1,
      });
      if (onProgress) onProgress({ done: ui + 1, total: totalSteps });
    }

    const annotations = options.skipExtraction
      ? {}
      : await extractAnnotations(videoTitle, index, courseTitle, rejected, glossary);
    if (!options.skipExtraction && onProgress) onProgress({ done: totalSteps, total: totalSteps });

    // 完整性校验：除片尾小尾巴与模型声明的非讲授短句外不允许有字幕未被任何段落引用（兜底段应保证恒成立）
    const covered = new Set();
    for (const r of results) {
      for (const p of r.paragraphs) for (const id of p.source_segment_ids) covered.add(id);
      for (const id of r.skipped || []) covered.add(id);
    }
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

    // 段落按字幕顺序排列：补全/兜底段落晚于同单元后段产出，不能按 results 顺序拼
    const pos = new Map(index.map((x, i) => [x.id, i]));
    const ordered = results
      .flatMap((r) => r.paragraphs)
      .map((p, i) => ({ p, i, at: Math.min(Infinity, ...p.source_segment_ids.map((id) => pos.get(id))) }))
      .sort((a, b) => a.at - b.at || a.i - b.i)
      .map((x) => x.p);

    // 边界衔接：单元首段声明续写前文时与上一段合并（标题沿用前段、引用与时间取并集）
    const unitStarts = new Set(units.map((u) => u[0].id));
    const merged = [];
    for (const p of ordered) {
      const firstId = p.source_segment_ids.reduce(
        (best, id) => (pos.get(id) < pos.get(best) ? id : best),
        p.source_segment_ids[0],
      );
      const prev = merged[merged.length - 1];
      if (p.continues_previous === true && prev && !prev.fallback && unitStarts.has(firstId)) {
        // 前段以完整句收尾才分段，半句话直接续接，避免合并后句子被空行断开
        const glue = /[。！？!?…][”’」』）)\]】]*$/.test(prev.content.trimEnd()) ? "\n\n" : "";
        prev.content = `${prev.content}${glue}${p.content}`;
        prev.source_segment_ids = [...prev.source_segment_ids, ...p.source_segment_ids];
        continue;
      }
      merged.push({ ...p });
    }

    // 合并：段落重编号；纠错只收 high、medium/low 转 unresolved
    const validSet = new Set(index.map((x) => x.id));
    let n = 0;
    const segments = [];
    for (const p of merged) {
      const t = resolveTimeRange(p.source_segment_ids, index);
      const seg = {
        paragraph_id: "p" + String(++n).padStart(3, "0"),
        title: p.title,
        content: p.fallback ? p.content : reflowParagraphs(p.content),
        source_segment_ids: p.source_segment_ids,
        start: t ? t.start : 0,
        end: t ? t.end : 0,
      };
      if (p.fallback) seg.fallback = true;
      segments.push(seg);
    }
    const correctionsApplied = [];
    const unresolved = [];
    for (const c of annotations.corrections_applied || []) {
      if (c.confidence === "high" && c.source_segment_id && validSet.has(c.source_segment_id)) {
        correctionsApplied.push({ ...c, source: c.source === "glossary" ? "glossary" : "model" });
      } else if (c.original_text) {
        unresolved.push({
          source_segment_ids: c.source_segment_id && validSet.has(c.source_segment_id) ? [c.source_segment_id] : [],
          original_text: c.original_text,
          possible_interpretations: [],
          confidence: c.confidence === "high" ? "medium" : c.confidence || "low",
          reason: "LLM 纠错置信度不足，保留原表达待核实",
          kind: "asr",
        });
      }
    }
    for (const u of annotations.unresolved_items || []) {
      if (!u.original_text) continue;
      const kind = ["asr", "glossary", "concept"].includes(u.kind) ? u.kind : "asr";
      unresolved.push({
        ...u,
        kind,
        glossary_id: kind === "glossary" ? u.glossary_id || null : null,
        source_segment_ids: (u.source_segment_ids || []).filter((id) => validSet.has(id)),
      });
    }
    const q = {
      preserves_original_order: true,
      preserves_arguments: true,
      preserves_examples: true,
      contains_external_content: false,
    };
    q.all_paragraphs_have_source_ids = segments.every((s) => s.source_segment_ids.length);
    const disciplineContext = [];
    const seenTerms = new Set();
    for (const t of annotations.discipline_context || []) {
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

  // 只重新整理指定字幕区间（「未整理」兜底段的单段重试）；不触发纠错/术语提取
  async function regenerateSegment(videoTitle, items, courseTitle, targetIds, options = {}) {
    const wanted = new Set(targetIds || []);
    const subset = (items || []).filter((x) => x && wanted.has(x.id));
    if (!subset.length) throw new Error("未找到对应字幕");
    const { segments, meta } = await generateDocument(videoTitle, subset, courseTitle, {
      ...options,
      skipExtraction: true,
    });
    return { segments, meta };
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
            kind: "asr",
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

  // 把字幕行文本变更同步到引用它的文稿段落：整行替换；once 的局部替换仅在段落中唯一出现时才做（避免误伤同词）
  function syncDocumentSegments(segments, segmentId, replacements) {
    const list = (replacements || []).filter((r) => r && r.from && r.to && r.from !== r.to);
    if (!Array.isArray(segments) || !segmentId || !list.length) return null;
    let changed = false;
    const out = segments.map((s) => {
      if (!Array.isArray(s.source_segment_ids) || !s.source_segment_ids.includes(segmentId)) return s;
      let content = String(s.content ?? s.body ?? "");
      let hit = false;
      for (const r of list) {
        if (!content.includes(r.from)) continue;
        if (r.once && content.split(r.from).length !== 2) continue;
        content = content.split(r.from).join(r.to);
        hit = true;
        if (!r.once) break;
      }
      if (!hit) return s;
      changed = true;
      const next = { ...s, content };
      delete next.body;
      return next;
    });
    return changed ? out : null;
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
    planUnits,
    parseSubtitleText,
    buildSegmentIndex,
    resolveTimeRange,
    generateDocument,
    regenerateSegment,
    generateOutline,
    segmentRawIndex,
    segmentIdForRawIndex,
    detectMissingIntervals,
    matchedGlossary,
    normalizeGlossaryEvidence,
    applyModelCorrections,
    rebuildSegmentText,
    syncDocumentSegments,
  };
})();
