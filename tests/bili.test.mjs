// B 站三种课程结构（单 BV 多 P / 合集单 P BV / 合集多 P BV）的目录映射测试
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const win = {};
const code = fs.readFileSync(path.join(__dirname, "..", "bili.js"), "utf8");
new Function("window", code)(win);
const B = win.kebanBili;

test("单 BV 多 P：无合集时生成 multi:{bvid} 与 pages 目录", () => {
  const data = {
    title: "课",
    pages: [
      { page: 1, cid: 11, part: "1.1 甲" },
      { page: 2, cid: 12, part: "1.2 乙" },
    ],
  };
  const m = B.buildCourseMeta(data, "BV1multi", 12);
  assert.equal(m.seriesId, "multi:BV1multi");
  assert.equal(m.courseTitle, "课");
  assert.equal(m.sortOrder, null);
  assert.deepEqual(m.catalogEpisodes, [
    { bvid: "BV1multi", cid: "11", title: "1.1 甲", page: 1, order: 0 },
    { bvid: "BV1multi", cid: "12", title: "1.2 乙", page: 2, order: 1 },
  ]);
});

test("合集 + 每 BV 单 P：保留 episode.title 作为目录标题", () => {
  const data = {
    title: "当前 BV",
    pages: [{ page: 1, cid: 201, part: "第X讲" }],
    ugc_season: {
      id: 7,
      title: "合集课",
      sections: [
        {
          episodes: [
            { bvid: "BV1a", cid: 101, title: "导论", pages: [{ page: 1, cid: 101, part: "第一讲：导论" }] },
            { bvid: "BV1b", cid: 201, title: "2.1 文献", pages: [{ page: 1, cid: 201, part: "第二讲：文献" }] },
          ],
        },
      ],
    },
  };
  const m = B.buildCourseMeta(data, "BV1b", 201);
  assert.equal(m.seriesId, "season:7");
  assert.equal(m.courseTitle, "合集课");
  assert.equal(m.sortOrder, 1);
  assert.deepEqual(
    m.catalogEpisodes.map((e) => [e.bvid, e.cid, e.title, e.page, e.order]),
    [
      ["BV1a", "101", "导论", 1, 0],
      ["BV1b", "201", "2.1 文献", 1, 1],
    ],
  );
});

test("合集 + 每 BV 多 P：展开 episode.pages 并生成全局 order", () => {
  const data = {
    title: "第一章",
    pages: [{ page: 2, cid: 12, part: "1.2 乙" }],
    ugc_season: {
      id: 8,
      title: "合集课",
      sections: [
        {
          episodes: [
            {
              bvid: "BV1a",
              cid: 11,
              title: "第一章：导论",
              pages: [
                { page: 1, cid: 11, part: "1.1 甲" },
                { page: 2, cid: 12, part: "1.2 乙" },
              ],
            },
            {
              bvid: "BV1b",
              cid: 21,
              title: "第二章",
              pages: [{ page: 1, cid: 21, part: "2.1 丙" }],
            },
          ],
        },
      ],
    },
  };
  const m = B.buildCourseMeta(data, "BV1a", 12);
  assert.equal(m.seriesId, "season:8");
  assert.equal(m.sortOrder, 1);
  assert.deepEqual(
    m.catalogEpisodes.map((e) => [e.bvid, e.cid, e.title, e.chapter, e.page, e.order]),
    [
      ["BV1a", "11", "1.1 甲", "第一章：导论", 1, 0],
      ["BV1a", "12", "1.2 乙", "第一章：导论", 2, 1],
      ["BV1b", "21", "2.1 丙", undefined, 1, 2],
    ],
  );
});

test("合集多 P：章名用 BV 真实标题并去掉共有前缀", () => {
  const data = {
    title: "【霍布斯论“利维坦”】公开课 | 第一章：导论",
    pages: [{ page: 1, cid: 11, part: "1.1 为什么要读《利维坦》" }],
    ugc_season: {
      id: 5162368,
      title: "“霍布斯论‘利维坦’”课程",
      sections: [
        {
          episodes: [
            {
              bvid: "BV1a",
              cid: 11,
              title: "【霍布斯论“利维坦”】公开课 | 1.1 为什么要读《利维坦》",
              pages: [
                { page: 1, cid: 11, part: "1.1 为什么要读《利维坦》" },
                { page: 2, cid: 12, part: "1.2 霍布斯的哲学史地位" },
              ],
            },
            {
              bvid: "BV1b",
              cid: 21,
              title: "【霍布斯论“利维坦”】公开课 | 第二讲：“利维坦”题解",
              pages: [
                { page: 1, cid: 21, part: "2.1 《利维坦》的献词" },
                { page: 2, cid: 22, part: "2.2“利维坦”的图解" },
              ],
            },
          ],
        },
      ],
    },
  };
  const titles = {
    BV1a: "【霍布斯论“利维坦”】公开课 | 第一章：导论",
    BV1b: "【霍布斯论“利维坦”】公开课 | 第二章：“利维坦”题解",
  };
  const m = B.buildCourseMeta(data, "BV1a", 11, null, titles);
  assert.deepEqual(
    m.catalogEpisodes.map((e) => e.chapter),
    ["第一章：导论", "第一章：导论", "第二章：“利维坦”题解", "第二章：“利维坦”题解"],
  );
});

test("合集多 P：未提供真实标题时回退 episode 标题，同样去前缀", () => {
  const data = {
    title: "当前 BV",
    pages: [{ page: 1, cid: 11, part: "1.1 甲" }],
    ugc_season: {
      id: 9,
      title: "合集课",
      sections: [
        {
          episodes: [
            {
              bvid: "BV1a",
              cid: 11,
              title: "【合集课】公开课 | 1.1 甲",
              pages: [
                { page: 1, cid: 11, part: "1.1 甲" },
                { page: 2, cid: 12, part: "1.2 乙" },
              ],
            },
            {
              bvid: "BV1b",
              cid: 21,
              title: "【合集课】公开课 | 第二讲：丙",
              pages: [
                { page: 1, cid: 21, part: "2.1 丙" },
                { page: 2, cid: 22, part: "2.2 丁" },
              ],
            },
          ],
        },
      ],
    },
  };
  const m = B.buildCourseMeta(data, "BV1a", 11);
  assert.deepEqual([...new Set(m.catalogEpisodes.map((e) => e.chapter))], ["1.1 甲", "第二讲：丙"]);
});

test("pageOrder 与 episodeFor 按 bvid+cid 定位", () => {
  const info = {
    bvid: "BV1a",
    cid: "12",
    seriesId: "season:8",
    sortOrder: 1,
    episodes: [
      { bvid: "BV1a", cid: "11", title: "1.1", page: 1, order: 0 },
      { bvid: "BV1a", cid: "12", title: "1.2", page: 2, order: 1 },
      { bvid: "BV1b", cid: "21", title: "2.1", page: 1, order: 2 },
    ],
  };
  assert.equal(B.pageOrder(info, "11"), 0);
  assert.equal(B.pageOrder(info, "12"), 1);
  assert.equal(B.pageOrder({ ...info, episodes: [] }, "12"), 1);
  assert.equal(B.episodeFor(info, "BV1b", "21")?.order, 2);
  assert.equal(B.episodeFor({ ...info, seriesId: null }, "BV1b", "21"), null);
});

test("课堂：episodes 映射为 cheese:{seasonId} 目录并定位当前集", () => {
  const data = {
    title: "资本论",
    episodes: [
      { id: 62862, aid: 1, cid: 953, title: "先导片", index: 1 },
      { id: 62863, aid: 2, cid: 959, title: "01 总述", index: 2 },
      { id: 999, title: "无 aid/cid 条目" },
    ],
  };
  const m = B.buildCheeseMeta(data, "1406", "62863");
  assert.equal(m.seriesId, "cheese:1406");
  assert.equal(m.courseTitle, "资本论");
  assert.equal(m.currentIndex, 1);
  assert.deepEqual(m.catalogEpisodes, [
    { bvid: "ep62862", cid: "953", title: "先导片", page: 1, order: 0 },
    { bvid: "ep62863", cid: "959", title: "01 总述", page: 2, order: 1 },
  ]);
});

test("课堂：未指定或未知 ep 时 currentIndex=-1", () => {
  const data = { title: "课", episodes: [{ id: 1, aid: 1, cid: 2, title: "一" }] };
  assert.equal(B.buildCheeseMeta(data, "1406", null).currentIndex, -1);
  assert.equal(B.buildCheeseMeta(data, "1406", "999").currentIndex, -1);
  assert.equal(B.buildCheeseMeta({}, "1406").catalogEpisodes.length, 0);
});

test("字幕：解码 subtitle.bilibili.com 混淆 URL", () => {
  const raw =
    "//subtitle.bilibili.com/S%13%1BP.%1D%28%29X%2CR%5Ej%1F%25w%0E%02H%5EHO4%14%7B4%08K@%3C%7B%00M%0B%0A%1AM%08%056N6$%0C0&%02%1E%01%09%0E%1A2Vv%14AP%17JX_AQ%0A%7D%19Q%5Dr%1AWT%5D%09%5C%5BY%0E%5C%05u%27%1Dn4%5CIL%1A%1EM2%1A+%16AX%16%15%0FZ@Z?auth_key=test";
  assert.equal(
    B.decodeSubtitleUrl(raw),
    "https://aisubtitle.hdslb.com/bfs/ai_subtitle/prod/90481914195378145764e590b586ae7f22bcb8dcd2400ff102?auth_key=test",
  );
  assert.equal(B.decodeSubtitleUrl("//aisubtitle.hdslb.com/a.json"), "https://aisubtitle.hdslb.com/a.json");
  assert.equal(B.decodeSubtitleUrl(""), "");
});

test("字幕：解析 x/v2/subtitle/web/view protobuf 响应", () => {
  const enc = new TextEncoder();
  const varint = (n) => {
    const out = [];
    while (n > 0x7f) {
      out.push((n & 0x7f) | 0x80);
      n = Math.floor(n / 128);
    }
    out.push(n);
    return out;
  };
  const concat = (parts) => Uint8Array.from(parts.flatMap((p) => Array.from(p)));
  const fieldBytes = (num, bytes) =>
    concat([Uint8Array.from(varint((num << 3) | 2)), Uint8Array.from(varint(bytes.length)), bytes]);
  const fieldStr = (num, str) => fieldBytes(num, enc.encode(str));
  const fieldBigVarint = (num, n) => {
    const out = [];
    let v = BigInt(n);
    while (v > 0x7fn) {
      out.push(Number(v & 0x7fn) | 0x80);
      v >>= 7n;
    }
    out.push(Number(v));
    return Uint8Array.from([...varint(num << 3), ...out]);
  };
  const raw =
    "//subtitle.bilibili.com/S%13%1BP.%1D%28%29X%2CR%5Ej%1F%25w%0E%02H%5EHO4%14%7B4%08K@%3C%7B%00M%0B%0A%1AM%08%056N6$%0C0&%02%1E%01%09%0E%1A2Vv%14AP%17JX_AQ%0A%7D%19Q%5Dr%1AWT%5D%09%5C%5BY%0E%5C%05u%27%1Dn4%5CIL%1A%1EM2%1A+%16AX%16%15%0FZ@Z?auth_key=test";
  const itemBytes = concat([
    fieldBigVarint(1, "1134868652609537792"),
    fieldStr(3, "ai-zh"),
    fieldStr(4, "中文"),
    fieldStr(5, raw),
  ]);
  const subtitleBytes = fieldBytes(3, itemBytes);
  const topBytes = fieldBytes(1, subtitleBytes);
  const parsed = B.parseSubtitleView(topBytes.buffer);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].lan, "ai-zh");
  assert.equal(parsed[0].lan_doc, "中文");
  assert.equal(
    parsed[0].subtitle_url,
    "https://aisubtitle.hdslb.com/bfs/ai_subtitle/prod/90481914195378145764e590b586ae7f22bcb8dcd2400ff102?auth_key=test",
  );
  assert.deepEqual(B.parseSubtitleView(new Uint8Array([0x0a, 0x00]).buffer), []);
});
