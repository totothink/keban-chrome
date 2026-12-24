import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.join(__dirname, "..");
const win = {};
new Function("window", "chrome", fs.readFileSync(path.join(EXT, "pipeline.js"), "utf8"))(win, {});
const P = win.kebanPipeline;

test("SRT 解析保留起止时间与毫秒", () => {
  const srt = `1
00:00:01,250 --> 00:00:03,500
第一句

2
00:01:02,004 --> 00:01:05,999
第二句
`;
  assert.deepEqual(P.parseSubtitleText(srt), [
    { t: 1.25, end: 3.5, text: "第一句" },
    { t: 62.004, end: 65.999, text: "第二句" },
  ]);
});

test("VTT 去标签；结束时间不合法时省略 end", () => {
  const vtt = `WEBVTT

00:00:02.500 --> 00:00:04.000
<v 老师>你好</v>

00:00:05.000 --> 00:00:04.000
时间倒挂
`;
  assert.deepEqual(P.parseSubtitleText(vtt), [
    { t: 2.5, end: 4, text: "你好" },
    { t: 5, text: "时间倒挂" },
  ]);
});
