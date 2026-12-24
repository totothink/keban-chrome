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
