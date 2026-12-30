// 备份 zip 编解码与同步状态派生（ADR 0016）
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.join(__dirname, "..");

const win = {};
const self = win;
new Function("window", "self", fs.readFileSync(path.join(EXT, "backup-zip.js"), "utf8"))(win, self);
const Z = win.kebanBackupZip;

const winSync = {};
new Function("window", fs.readFileSync(path.join(EXT, "sync.js"), "utf8"))(winSync);
const S = winSync.kebanSync;

test("crc32 与已知值一致", () => {
  const bytes = new TextEncoder().encode("123456789");
  assert.equal(Z.crc32(bytes), 0xcbf43926);
});

test("createZip / readZip 往返（含 UTF-8 中文文件名与压缩/未压缩条目）", async () => {
  const longText = "精读文稿第一段。".repeat(500);
  const entries = [
    { name: "manifest.json", data: JSON.stringify({ format: "keban-backup", version: 1 }) },
    { name: "data/字幕.json", data: longText },
    { name: "data/empty.json", data: "" },
  ];
  const bytes = await Z.createZip(entries);
  assert.equal(bytes[0], 0x50);
  assert.equal(bytes[1], 0x4b);
  const files = await Z.readZip(bytes);
  const dec = new TextDecoder();
  assert.equal(dec.decode(files["manifest.json"]), entries[0].data);
  assert.equal(dec.decode(files["data/字幕.json"]), longText);
  assert.equal(dec.decode(files["data/empty.json"]), "");
});

test("readZip 对非 zip 数据报错", async () => {
  await assert.rejects(() => Z.readZip(new TextEncoder().encode("not a zip file at all")), /不是有效的 zip/);
});

test("deriveItemStatus：冲突 / 已同步 / 失败 / 待同步", () => {
  assert.equal(S.deriveItemStatus("h1", { status: "conflict" }), "conflict");
  assert.equal(S.deriveItemStatus("h1", { base_hash: "h1" }), "synced");
  assert.equal(S.deriveItemStatus("h1", { base_hash: "h0", status: "failed", error: "boom" }), "failed");
  assert.equal(S.deriveItemStatus("h1", { base_hash: "h0" }), "pending");
  assert.equal(S.deriveItemStatus("h1", {}), "pending");
});
