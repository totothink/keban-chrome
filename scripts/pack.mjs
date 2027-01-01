import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = join(root, "dist");
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
const forEdge = process.argv.includes("--edge");
const outName = `keban-extension-${manifest.version}${forEdge ? "-edge" : ""}.zip`;

const files = [
  "background.js",
  "content.js",
  "cloud.js",
  "sync.js",
  "bili.js",
  "db.js",
  "db-core.js",
  "llm.js",
  "pipeline.js",
  "prompts.js",
  "generation-core.js",
  "sidepanel.html",
  "sidepanel.js",
  "library.html",
  "library.js",
  "backup-zip.js",
  "options.html",
  "options.js",
  "README.md",
  "LICENSE",
];

mkdirSync(distDir, { recursive: true });
const stage = mkdtempSync(join(tmpdir(), "keban-ext-"));
const folder = join(stage, "keban-extension");
mkdirSync(folder);
for (const f of files) cpSync(join(root, f), join(folder, f));
cpSync(join(root, "icons"), join(folder, "icons"), { recursive: true });
cpSync(join(root, "_locales"), join(folder, "_locales"), { recursive: true });

// 发布包不含本地联调用的 localhost host 权限；Edge 商店包还必须去掉 key 字段
const releaseManifest = JSON.parse(JSON.stringify(manifest));
releaseManifest.host_permissions = (manifest.host_permissions || []).filter((h) => !h.includes("localhost"));
if (forEdge) delete releaseManifest.key;
writeFileSync(join(folder, "manifest.json"), JSON.stringify(releaseManifest, null, 2) + "\n");

const outZip = join(distDir, outName);
if (existsSync(outZip)) rmSync(outZip);
execFileSync("zip", ["-qr", outZip, "keban-extension"], { cwd: stage });
rmSync(stage, { recursive: true, force: true });

const buf = readFileSync(outZip);
const sha256 = createHash("sha256").update(buf).digest("hex");
writeFileSync(join(distDir, `${outName}.sha256`), `${sha256}  ${outName}\n`);
console.log(`packed dist/${outName} (${(buf.length / 1024).toFixed(1)} KB)${forEdge ? " [Edge 商店包]" : ""}`);
console.log(`sha256 ${sha256}`);
