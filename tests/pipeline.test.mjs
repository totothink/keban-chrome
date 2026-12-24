// 课伴管线测试：stub 模式校验格式契约与程序侧控制；设 DEEPSEEK_API_KEY 跑真实 LLM 集成
// 用法：npm test（stub） | DEEPSEEK_API_KEY=xxx npm run test:real
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.join(__dirname, "..");
const REAL = !!process.env.DEEPSEEK_API_KEY;

// ---------- 加载扩展脚本（IIFE + window stub） ----------
const win = {};
function load(name) {
  const code = fs.readFileSync(path.join(EXT, name), "utf8");
  new Function("window", "chrome", code)(win, {});
}
load("llm.js");
load("prompts.js");
load("pipeline.js");
const P = win.kebanPipeline;

// ---------- LLM stub / 真实调用 ----------
function idsFrom(user) {
  return [...user.matchAll(/\[(s\d+)\]/g)].map((m) => m[1]);
}
function firstItemText(user) {
  const m = user.match(/\[s\d+\]\s*(.+)/);
  return m ? m[1] : "";
}
function parseArticle(user) {
  const start = user.indexOf("精读文稿：\n");
  if (start === -1) return [];
  return JSON.parse(user.slice(start + "精读文稿：\n".length, user.lastIndexOf("]") + 1));
}
const docFixture = (user, retry) => {
  const ids = idsFrom(user);
  const base = {
    paragraphs: [
      {
        paragraph_id: "p001",
        title: "测试段落一",
        content: firstItemText(user) || "内容一。",
        source_segment_ids: ids.slice(0, 2),
      },
      { paragraph_id: "p002", title: "测试段落二", content: "内容二。", source_segment_ids: ids.slice(2) },
    ],
    corrections_applied: [
      {
        source_segment_id: ids[0],
        original_text: "原词",
        corrected_text: "修正词",
        error_type: "asr_error",
        confidence: "high",
        reason: "测试",
      },
      {
        source_segment_id: ids[1],
        original_text: "低置信词",
        corrected_text: "改词",
        error_type: "proper_noun",
        confidence: "low",
        reason: "测试",
      },
    ],
    unresolved_items: [{ source_segment_ids: [ids[1]], original_text: "低置信词", confidence: "low", reason: "测试" }],
    quality_report: {
      preserves_original_order: true,
      preserves_arguments: true,
      preserves_examples: true,
      contains_external_content: false,
    },
  };
  if (!retry)
    base.paragraphs.push({ paragraph_id: "p003", title: "空引用段", content: "应被重试。", source_segment_ids: [] });
  return JSON.stringify(base);
};
const outlineFixture = (user, retry) => {
  const article = parseArticle(user);
  const ok = {
    node_id: "n001",
    title: "测试节点",
    content: "节点内容",
    node_type: "argument",
    source_type: "explicit",
    relation_to_previous: "sequence",
    paragraph_ids: [article[0].paragraph_id],
  };
  const bad = { ...ok, node_id: "n002", paragraph_ids: ["p9999"] };
  return JSON.stringify({
    one_sentence_summary: "测试一句话概括",
    course_position: { description: "unknown", source_type: "inferred", confidence: "low" },
    core_questions: [
      {
        question_id: "q001",
        question: "测试核心问题",
        importance: "primary",
        source_type: "explicit",
        paragraph_ids: [article[0].paragraph_id],
      },
    ],
    argument_structure: { structure_origin: "explicit", description: "测试结构", nodes: [retry ? ok : bad, ok] },
    key_concepts: [
      {
        concept_id: "k001",
        name: "测试概念",
        explanation: "解释",
        distinction: "区别",
        paragraph_ids: [article[1].paragraph_id],
      },
    ],
    key_judgments: [
      { judgment_id: "j001", content: "测试判断", source_type: "explicit", paragraph_ids: [article[1].paragraph_id] },
    ],
    misunderstanding_points: [
      { description: "测试误解", clarification: "辨析", paragraph_ids: [article[0].paragraph_id] },
    ],
    quality_report: { invented_structure: false, unresolved_items: [] },
  });
};
win.kebanLLM.chat = REAL
  ? async (system, user) => {
      const resp = await fetch("https://api.deepseek.com/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + process.env.DEEPSEEK_API_KEY },
        body: JSON.stringify({
          model: "deepseek-flash",
          temperature: 0.3,
          max_tokens: 16384,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        }),
      });
      if (!resp.ok) throw new Error("LLM " + resp.status + " " + (await resp.text()).slice(0, 200));
      return (await resp.json()).choices?.[0]?.message?.content || "";
    }
  : async (system, user) => {
      const retry = user.includes("重新输出完整 JSON") || user.includes("无效 paragraph_id");
      if (system.includes("任务：生成精读文稿")) return docFixture(user, retry);
      if (system.includes("任务：生成核心纲要")) return outlineFixture(user, retry);
      throw new Error("stub: 未知任务");
    };

// ---------- 测试数据 ----------
// 自包含测试字幕，不依赖仓库外的本地 fixture
const items = Array.from({ length: 40 }, (_, i) => ({ t: i * 3, text: `第 ${i + 1} 句测试字幕内容` }));
const bigItems = Array.from({ length: 600 }, (_, i) => ({ t: i, text: "这是用来触发分块调用的句子内容，".repeat(3) })); // ~12000 字
const bigArticle = Array.from({ length: 80 }, (_, i) => ({
  paragraph_id: "p" + String(i + 1).padStart(3, "0"),
  title: `段${i + 1}`,
  content: "段落正文内容，".repeat(40),
})); // JSON ~13000 字
const COURSE = "《共产党宣言》导读";
const stubOnly = (cond, name) => {
  if (!REAL) assert(cond, name);
}; // fixture 专属断言仅 stub 模式

// ---------- 测试 ----------
test("JSON 提取兜底（格式瑕疵/多余闭合/截断）", () => {
  assert.equal(win.kebanLLM.extractJson('{"a" "b", "c": [1, 2,], d: 3}').a, "b"); // 缺冒号/尾逗号/未引号键
  assert.equal(win.kebanLLM.extractJson('{"a":1} }').a, 1); // 多余闭合
  assert.deepEqual(win.kebanLLM.extractJson('{"a":1,"b":['), { a: 1, b: [] }); // 截断补全
  assert.equal(win.kebanLLM.extractJson('```json\n{"a": 1}\n``` 解释文字').a, 1); // 代码围栏 + 尾随文本
});

test("精读文稿生成（单次调用）", async () => {
  const doc = await P.generateDocument("测试视频", items, COURSE);
  assert.ok(doc.segments.length >= 2, "segments ≥ 2");
  const idCount = items.length;
  for (const s of doc.segments) {
    assert.match(s.paragraph_id, /^p\d{3}$/);
    assert.ok(s.title && s.content, "title/content 非空");
    assert.ok(s.source_segment_ids.length, "source_segment_ids 非空");
    assert.ok(
      s.source_segment_ids.every((id) => /^s\d{4}$/.test(id) && +id.slice(1) <= idCount),
      "引用存在且 ≤ 输入条数",
    );
    assert.ok(Number.isFinite(s.start) && Number.isFinite(s.end) && s.end >= s.start, "start/end 为程序反查数字");
  }
  assert.ok(
    doc.meta.corrections_applied.every((c) => c.confidence === "high" && c.source === "model"),
    "corrections 全 high 且 source=model",
  );
  stubOnly(doc.meta.corrections_applied.length >= 1, "corrections ≥ 1（llm high）");
  stubOnly(
    doc.meta.unresolved_items.some((u) => u.original_text === "低置信词"),
    "low 置信纠错转入 unresolved",
  );
  assert.equal(doc.meta.quality_report.all_paragraphs_have_source_ids, true, "quality_report 全段有引用");
});

test("精读文稿尾部补全（模型漏掉末尾字幕时单独补生成）", async () => {
  const orig = win.kebanLLM.chat;
  const tailItems = Array.from({ length: 120 }, (_, i) => ({ t: i * 2, text: "测试句子" + i }));
  win.kebanLLM.chat = async (system, user) => {
    const ids = idsFrom(user);
    if (user.includes("遗漏了该批末尾")) {
      return JSON.stringify({
        paragraphs: [{ paragraph_id: "p999", title: "尾部段", content: "尾部内容", source_segment_ids: ids }],
        corrections_applied: [],
        unresolved_items: [],
        quality_report: {
          preserves_original_order: true,
          preserves_arguments: true,
          preserves_examples: true,
          contains_external_content: false,
        },
      });
    }
    return JSON.stringify({
      paragraphs: [
        { paragraph_id: "p001", title: "前半段", content: "内容", source_segment_ids: ids.slice(0, Math.floor(ids.length / 2)) },
      ],
      corrections_applied: [],
      unresolved_items: [],
      quality_report: {
        preserves_original_order: true,
        preserves_arguments: true,
        preserves_examples: true,
        contains_external_content: false,
      },
    });
  };
  try {
    const doc = await P.generateDocument("测试", tailItems, "测试课程");
    win.kebanLLM.chat = orig;
    const lastId = "s" + String(tailItems.length).padStart(4, "0");
    const covered = new Set(doc.segments.flatMap((s) => s.source_segment_ids));
    assert.ok(covered.has(lastId), `最后一条字幕 ${lastId} 已被覆盖`);
    assert.ok(doc.segments.length >= 2, "补全后 ≥ 2 段");
  } finally {
    win.kebanLLM.chat = orig;
  }
});

test("片尾小尾巴不触发尾部补全", async () => {
  const orig = win.kebanLLM.chat;
  const smallItems = Array.from({ length: 100 }, (_, i) => ({ t: i * 2, text: "测试句子" + i }));
  win.kebanLLM.chat = async (system, user) => {
    const ids = idsFrom(user);
    if (user.includes("遗漏了该批末尾")) {
      throw new Error("stub: 不应触发补全调用");
    }
    return JSON.stringify({
      paragraphs: [
        { paragraph_id: "p001", title: "前半段", content: "内容", source_segment_ids: ids.slice(0, ids.length - 5) },
      ],
      corrections_applied: [],
      unresolved_items: [],
      quality_report: {
        preserves_original_order: true,
        preserves_arguments: true,
        preserves_examples: true,
        contains_external_content: false,
      },
    });
  };
  try {
    const doc = await P.generateDocument("测试", smallItems, "测试课程");
    win.kebanLLM.chat = orig;
    assert.equal(doc.segments.length, 1, "尾部 5 条字幕未触发补全");
    assert.ok(!doc.segments.some((s) => s.title === "尾部段"), "无补全段落");
  } finally {
    win.kebanLLM.chat = orig;
  }
});

test("长视频分块（多批次调用 + 拼接）", async () => {
  const doc = await P.generateDocument("测试", bigItems, "测试课程");
  stubOnly(doc.segments.length >= 4, "分块输出 ≥ 4 段"); // 真实模式占位输入下分段数量不定
  assert.ok(
    doc.segments.every((s) => s.source_segment_ids.length),
    "分块段落引用有效",
  );
});

test("核心纲要（基于精读文稿，新结构）", async () => {
  const doc = await P.generateDocument("测试视频", items, COURSE);
  const outline = await P.generateOutline("测试视频", doc.segments, COURSE);
  assert.ok(outline.one_sentence_summary, "one_sentence_summary 非空");
  assert.ok(
    outline.core_questions.every((q) => /^q\d{3}$/.test(q.question_id)),
    "core_questions id 重编号",
  );
  stubOnly(
    outline.core_questions.length === 1 && outline.core_questions[0].question_id === "q001",
    "core_questions 重编号 q001",
  );
  assert.ok(
    outline.argument_structure.nodes.every((n) => /^n\d{3}$/.test(n.node_id)),
    "node_id 重编号 n001..",
  );
  stubOnly(outline.argument_structure.nodes.length === 2, "无效引用节点已丢弃（2 保留）");
  const docIds = new Set(doc.segments.map((s) => s.paragraph_id));
  assert.ok(
    outline.argument_structure.nodes.every((n) => n.paragraph_ids.every((id) => docIds.has(id))),
    "paragraph_ids 全部存在",
  );
  assert.ok(
    outline.key_concepts.every((k) => /^k\d{3}$/.test(k.concept_id)),
    "key_concepts id 重编号",
  );
  assert.ok(
    outline.key_judgments.every((j) => /^j\d{3}$/.test(j.judgment_id)),
    "key_judgments id 重编号",
  );
  assert.ok(Array.isArray(outline.misunderstanding_points), "misunderstanding_points 数组");
});

test("长文稿分块（核心纲要合并）", async () => {
  const outline = await P.generateOutline("测试", bigArticle, "测试课程");
  assert.ok(Array.isArray(outline.argument_structure.nodes), "分块纲要结构完整");
  stubOnly(outline.argument_structure.nodes.length >= 2, "分块纲要节点合并 ≥ 2"); // 真实模式占位输入模型可能合法拒绝
  stubOnly(outline.core_questions.length >= 1, "分块核心问题保留");
});

test("核心纲要注入命中的课程术语", async () => {
  const doc = await P.generateDocument("测试视频", items, COURSE);
  const orig = win.kebanLLM.chat;
  let captured = "";
  const outlineJson = {
    one_sentence_summary: "测试概括",
    course_position: { description: "unknown", source_type: "inferred", confidence: "low" },
    core_questions: [
      { question_id: "q001", question: "问题", importance: "primary", source_type: "explicit", paragraph_ids: ["p001"] },
    ],
    argument_structure: {
      structure_origin: "inferred",
      description: "结构",
      nodes: [
        {
          node_id: "n001",
          title: "节点",
          content: "内容",
          node_type: "argument",
          source_type: "explicit",
          relation_to_previous: "sequence",
          paragraph_ids: ["p001"],
        },
      ],
    },
    key_concepts: [],
    key_judgments: [],
    misunderstanding_points: [],
    quality_report: { invented_structure: false, unresolved_items: [] },
  };
  win.kebanLLM.chat = async (system, user) => {
    captured = user;
    return JSON.stringify(outlineJson);
  };
  try {
    const glossary = [{ id: "g1", term: "黑格尔", aliases: ["黑格"], explanation: "哲学家", status: "confirmed" }];
    await P.generateOutline("测试视频", doc.segments, COURSE, { glossary });
    assert.ok(captured.includes("本课程已确认术语"));
    assert.ok(captured.includes("- [g1] 黑格尔（黑格）：哲学家"));
  } finally {
    win.kebanLLM.chat = orig;
  }
});

test("discipline_context.evidence 规整为对象数组", () => {
  const rawItems = [
    { t: 0, text: "那么" },
    { t: 5, text: "黑格尔法哲学批判" },
    { t: 10, text: "莱茵报" },
  ];
  const out = P.normalizeGlossaryEvidence(
    ["s0001", "随手记的引文", { bvid: "BV1", cid: 2, t: 3, quote: "q", extra: 1 }],
    { bvid: "BV1", cid: "11", items: rawItems },
  );
  assert.deepEqual(out, [
    { bvid: "BV1", cid: "11", t: 5, quote: "黑格尔法哲学批判" },
    { quote: "随手记的引文" },
    { bvid: "BV1", cid: "2", t: 3, quote: "q" },
  ]);
});

test("无文稿时不再生成纲要", async () => {
  await assert.rejects(() => P.generateOutline("测试视频", null, COURSE), /需先生成精读文稿/);
});

test("模型纠错落到字幕层（命中校验 / 账本 / 未命中转存疑）", () => {
  const src = [
    { t: 0, text: "黑格尔法哲学批判" },
    { t: 5, text: "莱茵豹上发表" },
    { t: 10, text: "第三个词不存在" },
  ];
  const corrections = [
    {
      source_segment_id: "s0002",
      original_text: "莱茵豹",
      corrected_text: "莱茵报",
      error_type: "proper_noun",
      confidence: "high",
      reason: "上下文",
      source: "model",
    },
    {
      source_segment_id: "s0003",
      original_text: "不存在的原词",
      corrected_text: "新词",
      error_type: "asr_error",
      confidence: "high",
      reason: "测试",
      source: "model",
    },
  ];
  const applied = P.applyModelCorrections(src, corrections, []);
  assert.equal(applied.items[1].text, "莱茵报上发表");
  assert.equal(src[1].text, "莱茵豹上发表", "不修改原数组");
  assert.equal(applied.records.length, 1);
  assert.equal(applied.records[0].segmentId, "s0002");
  assert.equal(applied.records[0].before, "莱茵豹上发表");
  assert.equal(applied.records[0].after, "莱茵报上发表");
  assert.equal(applied.records[0].origin, "model");
  assert.equal(applied.unresolved.length, 1, "原文未命中转存疑");
  assert.equal(applied.unresolved[0].original_text, "不存在的原词");
});

test("segment_id 按清洗后编号映射回原始字幕行（跳过纯语气词行）", () => {
  const raw = [
    { t: 0, text: "那么" },
    { t: 5, text: "莱茵豹上发表" },
  ];
  assert.equal(P.segmentRawIndex(raw, "s0001"), 1);
  const applied = P.applyModelCorrections(
    raw,
    [{ source_segment_id: "s0001", original_text: "莱茵豹", corrected_text: "莱茵报", source: "model" }],
    [],
  );
  assert.equal(applied.items[0].text, "那么");
  assert.equal(applied.items[1].text, "莱茵报上发表");
  assert.equal(applied.records[0].time, 5);
});

test("漏句疑似区间与术语表匹配", () => {
  const items = [
    { t: 0, text: "第一节" },
    { t: 5, text: "莱茵报上发表" },
    { t: 50, text: "下一段" },
  ];
  const gaps = P.detectMissingIntervals(items, 30);
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].start, 5);
  assert.equal(gaps[0].end, 50);
  assert.equal(gaps[0].status, "pending");
  assert.equal(P.segmentIdForRawIndex(items, 1), "s0002");

  const glossary = [
    { id: "g1", term: "莱茵报", aliases: ["莱茵豹"], status: "confirmed", source: "course_public" },
    { id: "g2", term: "黑格尔", status: "suggested", source: "model" },
  ];
  const matched = P.matchedGlossary(glossary, items);
  assert.deepEqual(
    matched.map((x) => x.id),
    ["g1"],
  );
});

test("纠错撤销后按账本重建字幕行", () => {
  const records = [
    { segmentId: "s0002", before: "莱茵豹上发表", after: "莱茵报上发表", originalText: "莱茵豹", correctedText: "莱茵报", origin: "model", status: "applied" },
    { segmentId: "s0002", before: "莱茵报上发表", after: "莱茵报上刊登", originalText: "发表", correctedText: "刊登", origin: "model", status: "applied" },
  ];
  assert.equal(P.rebuildSegmentText(records[0].before, records), "莱茵报上刊登");
  const rejected = [{ ...records[0], status: "rejected" }, records[1]];
  assert.equal(P.rebuildSegmentText(rejected[0].before, rejected), "莱茵豹上刊登");
  const rejectedBoth = rejected.map((r) => ({ ...r, status: "rejected" }));
  assert.equal(P.rebuildSegmentText(rejectedBoth[0].before, rejectedBoth), "莱茵豹上发表");
});
