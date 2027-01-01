// 同步原语测试（ADR 0014）：哈希稳定性、载荷归一、共同基准版本判断矩阵
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.join(__dirname, "..");

const win = {};
new Function("window", fs.readFileSync(path.join(EXT, "sync.js"), "utf8"))(win);
const S = win.kebanSync;

test("canonicalStringify 与键顺序无关", () => {
  const a = { b: 1, a: [2, { d: 4, c: 3 }] };
  const b = { a: [2, { c: 3, d: 4 }], b: 1 };
  assert.equal(S.canonicalStringify(a), S.canonicalStringify(b));
});

test("hashContent 对相同内容稳定、对不同内容变化", async () => {
  const h1 = await S.hashContent({ items: [{ t: 0, text: "一" }], source: "user_upload" });
  const h2 = await S.hashContent({ source: "user_upload", items: [{ text: "一", t: 0 }] });
  const h3 = await S.hashContent({ items: [{ t: 0, text: "二" }], source: "user_upload" });
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
  assert.match(h1, /^[0-9a-f]{64}$/);
});

test("localPayload / cloudPayload 同形归一", () => {
  const sub = { items: [{ t: 0, text: "一" }], source: "bilibili" };
  assert.deepEqual(S.localPayload("subtitle", sub), { items: sub.items, source: "bilibili" });
  assert.deepEqual(S.cloudPayload("subtitle", { ...sub }), { items: sub.items, source: "bilibili" });

  const doc = { segments: [{ paragraph_id: "p1" }], meta: { a: 1 } };
  assert.deepEqual(S.localPayload("document", doc), { segments: doc.segments, meta: { a: 1 } });
  assert.deepEqual(S.cloudPayload("document", { segments: doc.segments }), { segments: doc.segments, meta: {} });

  const outline = { one_sentence_summary: "概括", argument_structure: { nodes: [] } };
  assert.deepEqual(S.localPayload("outline", { nodes: outline }), outline);
  assert.deepEqual(S.cloudPayload("outline", { nodes: outline }), outline);
  assert.deepEqual(S.cloudPayload("outline", outline), outline);
  assert.equal(S.localPayload("subtitle", { items: [] }), null);
});

test("decide：单端存在", () => {
  assert.equal(S.decide({ localHash: "L" }), "upload");
  assert.equal(S.decide({ cloudHash: "C", cloudVersion: 1 }), "download");
  assert.equal(S.decide({}), "none");
});

test("decide：基准版本判断矩阵", () => {
  const base = { baseVersion: 2, baseHash: "H1" };
  // 两端都未变
  assert.equal(S.decide({ ...base, localHash: "H1", cloudVersion: 2, cloudHash: "H1" }), "in_sync");
  // 只有本地变化 → 上传
  assert.equal(S.decide({ ...base, localHash: "H2", cloudVersion: 2, cloudHash: "H1" }), "upload");
  // 只有云端变化且内容不同 → 下载
  assert.equal(S.decide({ ...base, localHash: "H1", cloudVersion: 3, cloudHash: "H3" }), "download");
  // 只有云端变化但内容与本地一致 → 确认基准
  assert.equal(S.decide({ ...base, localHash: "H1", cloudVersion: 3, cloudHash: "H1" }), "confirm");
  // 双方都变化且结果相同 → 确认基准
  assert.equal(S.decide({ ...base, localHash: "H2", cloudVersion: 3, cloudHash: "H2" }), "confirm");
  // 双方都变化且结果不同 → 冲突
  assert.equal(S.decide({ ...base, localHash: "H2", cloudVersion: 3, cloudHash: "H3" }), "conflict");
});

test("decide：无基准（从未同步）时按内容是否一致区分确认与冲突", () => {
  // 旧数据首次同步：本地云端相同 → confirm
  assert.equal(
    S.decide({ localHash: "H1", baseVersion: 0, baseHash: null, cloudVersion: 7, cloudHash: "H1" }),
    "confirm",
  );
  // 本地云端不同 → conflict
  assert.equal(
    S.decide({ localHash: "H2", baseVersion: 0, baseHash: null, cloudVersion: 7, cloudHash: "H1" }),
    "conflict",
  );
});
