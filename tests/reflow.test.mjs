import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.join(__dirname, "..");
const win = {};
new Function("window", "chrome", fs.readFileSync(path.join(EXT, "pipeline.js"), "utf8"))(win, {});
const reflow = win.kebanPipeline.reflowParagraphs;

test("≤5 句的块原样保留", () => {
  const text = "一。二。三。四。五。";
  assert.equal(reflow(text), text);
});

test("6 句拆成 3+3，文字不变", () => {
  const text = Array.from({ length: 6 }, (_, i) => `第${i + 1}句。`).join("");
  const out = reflow(text);
  assert.deepEqual(
    out.split("\n\n").map((b) => (b.match(/。/g) || []).length),
    [3, 3],
  );
  assert.equal(out.replace(/\n\n/g, ""), text);
});

test("10 句拆成 4+3+3，保留引号闭合", () => {
  const text = "他说：“你好吗？”" + Array.from({ length: 9 }, (_, i) => `第${i + 2}句。`).join("");
  const out = reflow(text);
  const blocks = out.split("\n\n");
  assert.deepEqual(
    blocks.map((b) => (b.match(/[。！？]/g) || []).length),
    [4, 3, 3],
  );
  assert.equal(out.replace(/\n\n/g, ""), text);
  assert.ok(blocks[0].startsWith("他说：“你好吗？”"));
});

test("已有自然段不受影响，只拆超长块", () => {
  const short = "一。二。";
  const long = Array.from({ length: 7 }, (_, i) => `第${i + 1}句。`).join("");
  const blocks = reflow(short + "\n\n" + long).split("\n\n");
  assert.equal(blocks[0], short);
  assert.deepEqual(
    blocks.slice(1).map((b) => (b.match(/。/g) || []).length),
    [4, 3],
  );
});
