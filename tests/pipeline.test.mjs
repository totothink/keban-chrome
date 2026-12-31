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
  const m = user.match(/精读文稿（本集，共 \d+ 段）：\n/);
  if (!m) return [];
  const start = m.index + m[0].length;
  return JSON.parse(user.slice(start, user.lastIndexOf("]") + 1));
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
  const first = article[0].paragraph_id;
  const last = article[article.length - 1].paragraph_id;
  const good = {
    title: "测试节点一",
    question: "这一步回答什么？",
    content: "节点内容一",
    source_type: "explicit",
    paragraph_ids: [first],
    children: [],
  };
  const second = {
    title: "测试节点二",
    content: "节点内容二",
    source_type: "inferred",
    paragraph_ids: [last],
    children: [],
  };
  const bad = {
    ...good,
    children: [
      { title: "无效引用子节点", content: "应被丢弃", source_type: "inferred", paragraph_ids: ["p9999"], children: [] },
    ],
  };
  return JSON.stringify({
    theme: "测试主题",
    core_question: { question: "测试核心问题", source_type: "explicit", paragraph_ids: [first] },
    course_position: {
      position: "课程第 1 集",
      role: "测试作用",
      relation_to_previous: [],
      relation_to_following: [],
      source_type: "catalog_inferred",
      paragraph_ids: [],
    },
    sections: retry ? [good, second] : [bad],
    omitted_paragraphs: [],
    unresolved: [],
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
      if (system.includes("任务：生成分集纲要")) return outlineFixture(user, retry);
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

test("模型只输出部分字幕时按遗漏区间补齐，不再静默丢段", async () => {
  const orig = win.kebanLLM.chat;
  const midItems = Array.from({ length: 450 }, (_, i) => ({ t: i * 2, text: `第${i + 1}段测试字幕` }));
  win.kebanLLM.chat = async (system, user) => {
    const ids = idsFrom(user);
    // 模拟输出截断：超过 50 条只写前 30 条，短输入才完整覆盖
    const sliced = ids.length > 50 ? ids.slice(0, 30) : ids;
    return JSON.stringify({
      paragraphs: [{ paragraph_id: "p001", title: "段", content: "内容", source_segment_ids: sliced }],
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
    const doc = await P.generateDocument("测试", midItems, "测试课程");
    const covered = new Set(doc.segments.flatMap((seg) => seg.source_segment_ids));
    assert.equal(covered.size, 450, "全部 450 条字幕都被覆盖");
  } finally {
    win.kebanLLM.chat = orig;
  }
});

test("遗漏无法补齐时生成失败，不保存残缺文稿", async () => {
  const orig = win.kebanLLM.chat;
  win.kebanLLM.chat = async () => "not json";
  try {
    await assert.rejects(() => P.generateDocument("测试", items, "测试课程"), /文稿生成不完整/);
  } finally {
    win.kebanLLM.chat = orig;
  }
});

test("分集纲要（基于精读文稿 + 课程目录，树结构）", async () => {
  const doc = await P.generateDocument("测试视频", items, COURSE);
  const outline = await P.generateOutline("测试视频", doc.segments, COURSE);
  assert.ok(outline.theme, "theme 非空");
  assert.ok(outline.core_question?.question && outline.core_question.source_type, "core_question 存在");
  assert.ok(Array.isArray(outline.sections) && outline.sections.length, "sections 非空");
  assert.ok(
    outline.sections.every((n) => /^n\d{3}$/.test(n.node_id)),
    "node_id 前序重编号 n001..",
  );
  stubOnly(outline.sections.length === 2, "无效引用子节点被丢弃并重试（2 个顶层节点保留）");
  const docIds = new Set(doc.segments.map((s) => s.paragraph_id));
  const nodes = [];
  const walk = (ns) =>
    ns.forEach((n) => {
      nodes.push(n);
      walk(n.children || []);
    });
  walk(outline.sections);
  assert.ok(
    nodes.every((n) => n.paragraph_ids.length && n.paragraph_ids.every((id) => docIds.has(id))),
    "paragraph_ids 全部存在",
  );
  assert.ok(nodes.every((n) => Array.isArray(n.children)), "children 为数组");
  assert.ok(outline.course_position && outline.course_position.source_type === "catalog_inferred");
  assert.ok(Array.isArray(outline.omitted_paragraphs) && Array.isArray(outline.unresolved));
});

test("分集纲要注入课程目录并标记当前集", async () => {
  const doc = await P.generateDocument("测试视频", items, COURSE);
  const orig = win.kebanLLM.chat;
  let captured = "";
  const article = doc.segments.map((s) => ({ paragraph_id: s.paragraph_id }));
  win.kebanLLM.chat = async (system, user) => {
    captured = user;
    return JSON.stringify({
      theme: "主题",
      core_question: { question: "问题", source_type: "explicit", paragraph_ids: [article[0].paragraph_id] },
      course_position: {
        position: "第 2 集",
        role: "作用",
        relation_to_previous: [],
        relation_to_following: [],
        source_type: "catalog_inferred",
        paragraph_ids: [],
      },
      sections: article.map((p, i) => ({
        title: "节点" + (i + 1),
        content: "内容" + (i + 1),
        source_type: "inferred",
        paragraph_ids: [p.paragraph_id],
        children: [],
      })),
      omitted_paragraphs: [],
      unresolved: [],
    });
  };
  try {
    const catalog = [
      { bvid: "BV1", cid: "1", title: "第1集 导言" },
      { bvid: "BV1", cid: "2", title: "第2集 主题" },
      { bvid: "BV1", cid: "3", title: "第3集 收尾" },
    ];
    await P.generateOutline("第2集 主题", doc.segments, COURSE, { catalog, currentBvid: "BV1", currentCid: "2" });
    assert.ok(captured.includes("当前集：第 2 集 / 共 3 集 · 第2集 主题"));
    assert.ok(captured.includes("1. 第1集 导言"));
    assert.ok(captured.includes("2. ▶ 第2集 主题"));
    assert.ok(captured.includes("3. 第3集 收尾"));
  } finally {
    win.kebanLLM.chat = orig;
  }
});

test("长文稿纲要整篇一次生成（不受 9000 字符分块限制）", async () => {
  const orig = win.kebanLLM.chat;
  let calls = 0;
  win.kebanLLM.chat = async (system, user) => {
    calls++;
    const m = user.match(/精读文稿（本集，共 \d+ 段）：\n([\s\S]*)$/);
    const article = JSON.parse(m[1]);
    return JSON.stringify({
      theme: "大文稿主题",
      core_question: { question: "核心问题", source_type: "explicit", paragraph_ids: [article[0].paragraph_id] },
      course_position: {
        position: "第 1 集",
        role: "作用",
        relation_to_previous: [],
        relation_to_following: [],
        source_type: "catalog_inferred",
        paragraph_ids: [],
      },
      sections: article.map((p) => ({
        title: "节点",
        content: "节点内容",
        source_type: "inferred",
        paragraph_ids: [p.paragraph_id],
        children: [],
      })),
      omitted_paragraphs: [],
      unresolved: [],
    });
  };
  try {
    const outline = await P.generateOutline("测试", bigArticle, "测试课程");
    assert.equal(calls, 1, "bigArticle（~27k 字 < 60000）整篇一次调用");
    assert.equal(outline.sections.length, bigArticle.length);
  } finally {
    win.kebanLLM.chat = orig;
  }
});

test("超长文稿纲要分块生成并合并（> 60000 字符）", async () => {
  const orig = win.kebanLLM.chat;
  let calls = 0;
  const huge = Array.from({ length: 90 }, (_, i) => ({
    paragraph_id: "p" + String(i + 1).padStart(3, "0"),
    title: `段${i + 1}`,
    content: "段落正文内容，".repeat(120),
  }));
  win.kebanLLM.chat = async (system, user) => {
    calls++;
    const m = user.match(/精读文稿（本集，共 \d+ 段）：\n([\s\S]*)$/);
    const article = JSON.parse(m[1]);
    return JSON.stringify({
      theme: "分块主题",
      core_question: { question: "核心问题", source_type: "explicit", paragraph_ids: [article[0].paragraph_id] },
      course_position: {
        position: "",
        role: "",
        relation_to_previous: [],
        relation_to_following: [],
        source_type: "catalog_inferred",
        paragraph_ids: [],
      },
      sections: article.map((p) => ({
        title: "节点",
        content: "节点内容",
        source_type: "inferred",
        paragraph_ids: [p.paragraph_id],
        children: [],
      })),
      omitted_paragraphs: [],
      unresolved: [],
    });
  };
  try {
    const outline = await P.generateOutline("测试", huge, "测试课程");
    assert.ok(calls >= 2, "超长文稿分块多次调用");
    assert.ok(outline.sections.length >= huge.length, "分块纲要合并后节点保留");
    assert.ok(outline.sections.every((n) => /^n\d{3}$/.test(n.node_id)), "合并后统一重编号");
  } finally {
    win.kebanLLM.chat = orig;
  }
});

test("分集纲要注入命中的课程术语", async () => {
  const doc = await P.generateDocument("测试视频", items, COURSE);
  const orig = win.kebanLLM.chat;
  let captured = "";
  const ids = doc.segments.map((s) => s.paragraph_id);
  const outlineJson = {
    theme: "测试主题",
    core_question: { question: "问题", source_type: "explicit", paragraph_ids: [ids[0]] },
    course_position: {
      position: "第 1 集",
      role: "作用",
      relation_to_previous: [],
      relation_to_following: [],
      source_type: "catalog_inferred",
      paragraph_ids: [],
    },
    sections: ids.map((id, i) => ({
      title: "节点" + (i + 1),
      content: "内容" + (i + 1),
      source_type: "explicit",
      paragraph_ids: [id],
      children: [],
    })),
    omitted_paragraphs: [],
    unresolved: [],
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

test("字幕行持久 id：删行留缺口后按 id 精确查表，已删除 id 不命中", () => {
  const items = [
    { id: "s0001", t: 0, text: "第一句" },
    { id: "s0003", t: 8, text: "第三句" },
    { id: "s0004", t: 12, text: "第四句" },
  ];
  assert.equal(P.segmentRawIndex(items, "s0003"), 1);
  assert.equal(P.segmentRawIndex(items, "s0002"), -1);
  assert.equal(P.segmentIdForRawIndex(items, 1), "s0003");
  const applied = P.applyModelCorrections(
    items,
    [{ source_segment_id: "s0003", original_text: "第三", corrected_text: "第3", source: "model" }],
    [],
  );
  assert.equal(applied.items[1].text, "第3句");
  assert.equal(applied.records[0].segmentId, "s0003");
  assert.equal(applied.records[0].time, 8);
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
