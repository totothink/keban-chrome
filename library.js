// 课伴本机内容管理页（ADR 0016）：按课程查看 / 按集或按课删除 / zip 备份 / 导入备份 / 旧数据课程补全
(() => {
  window.addEventListener("unhandledrejection", (e) => {
    if (/Extension context invalidated/i.test(String(e.reason?.message || e.reason || ""))) e.preventDefault();
  });
  window.addEventListener("error", (e) => {
    if (/Extension context invalidated/i.test(String(e.message || ""))) e.preventDefault();
  });
  const core = self.kebanDBCore;
  const sync = window.kebanSync;
  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s ?? "").replace(
      /[&<>"']/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
    );
  const fmtTime = (t) => {
    if (!t) return "";
    const d = new Date(t);
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };

  const TYPE_LABELS = { subtitle: "字幕", document: "文稿", outline: "纲要" };
  const TYPE_FIELDS = [
    ["subtitle", "subtitle"],
    ["document", "document"],
    ["outline", "outline"],
  ];
  const DATA_STORES = [
    "subtitles",
    "video_documents",
    "video_analysis",
    "corrections",
    "glossaries",
    "progress",
    "previous",
    "sync_state",
    "courses",
    "episodes",
    "notes",
    "shots",
  ];
  const SYNC_LABELS = { synced: "已同步", pending: "待同步", failed: "同步失败", conflict: "存在冲突" };
  const SYNC_CLASS = { synced: "ok", pending: "pending", failed: "bad", conflict: "bad" };

  const state = {
    loggedIn: false,
    owner: null, // 账号标识（id 或 email；未登录为 null）
    ownerLabel: "",
    autoSync: true,
    model: { courses: [] },
    selected: new Set(),
    search: "",
    backfilling: false,
  };

  async function readSession() {
    const cfg = await chrome.storage.local.get(["keban_token", "keban_user", "keban_auto_sync"]);
    state.loggedIn = !!cfg.keban_token;
    state.owner = state.loggedIn ? cfg.keban_user?.id || cfg.keban_user?.email || null : null;
    state.ownerLabel = state.loggedIn ? `已登录：${cfg.keban_user?.email || state.owner || ""}` : "未登录（本地版）";
    state.autoSync = cfg.keban_auto_sync !== false;
  }

  async function computeItemStatus(vk, rows, syncStates) {
    const order = ["synced", "pending", "failed", "conflict"];
    let worst = "synced";
    let any = false;
    for (const [type, field] of TYPE_FIELDS) {
      const payload = sync.localPayload(type, rows[field]);
      if (!payload) continue;
      any = true;
      const hash = await sync.hashContent(payload);
      const st = syncStates[`${vk}:${type}`] || {};
      const status = sync.deriveItemStatus(hash, st);
      if (order.indexOf(status) > order.indexOf(worst)) worst = status;
    }
    return any ? worst : null;
  }

  // 收录条件（ADR 0016）：课程已听课（studiedAt 在课程行）→ 列出有任意本地内容的集；
  // 未听课/未归课 → 只列有学习内容的集（文稿/纲要、用户上传或手改过的字幕）
  async function buildModel(lib) {
    const epMap = {};
    for (const e of lib.episodes) epMap[e.videoKey] = e;
    const courseMap = {};
    for (const c of lib.courses) courseMap[c.courseKey] = c;
    const groups = new Map();
    for (const vk of Object.keys(lib.videos)) {
      const rows = lib.videos[vk] || {};
      const corr = lib.corrections[vk] || 0;
      const sub = rows.subtitle || null;
      const doc = rows.document || null;
      const ana = rows.outline || null;
      if (!sub && !doc && !ana) continue;
      const hasContent = !!(doc || ana || (sub && (sub.source === "user_upload" || corr > 0)) || corr > 0);
      const ep = epMap[vk] || null;
      const bvid = vk.split(":")[0];
      const mapped = !!ep?.courseKey;
      const courseKey = mapped ? ep.courseKey : `unmapped:${bvid}`;
      const c = mapped ? courseMap[courseKey] : null;
      const courseStudied = !!c?.studiedAt;
      if (!courseStudied && !hasContent) continue;
      if (!groups.has(courseKey)) {
        groups.set(courseKey, {
          key: courseKey,
          unmapped: !mapped,
          bvid,
          title: c?.title || (mapped ? courseKey : `未归课 · ${bvid}`),
          author: c?.author || null,
          cover: c?.cover || null,
          studiedAt: c?.studiedAt || null,
          episodes: [],
        });
      }
      const syncStatus = state.loggedIn ? await computeItemStatus(vk, rows, lib.syncStates) : null;
      groups.get(courseKey).episodes.push({
        videoKey: vk,
        title: ep?.title || doc?.title || ana?.title || sub?.title || vk,
        types: { subtitle: !!sub, document: !!doc, outline: !!ana },
        updatedAt: Math.max(doc?.updatedAt || 0, ana?.updatedAt || 0, sub?.updatedAt || 0),
        syncStatus,
      });
    }
    const courses = [...groups.values()];
    for (const c of courses) {
      c.episodes.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      c.updatedAt = Math.max(0, ...c.episodes.map((e) => e.updatedAt || 0));
      c.catalogCount = c.unmapped ? c.episodes.length : lib.episodes.filter((e) => e.courseKey === c.key).length;
    }
    courses.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return { courses };
  }

  async function reload() {
    await readSession();
    state.model = await buildModel(await core.listLibrary());
    const existing = new Set(state.model.courses.flatMap((c) => c.episodes.map((e) => e.videoKey)));
    for (const k of [...state.selected]) if (!existing.has(k)) state.selected.delete(k);
    render();
    await renderStats();
  }

  async function renderStats() {
    const courses = state.model.courses.length;
    const eps = state.model.courses.reduce((n, c) => n + c.episodes.length, 0);
    let usage = "";
    try {
      const est = await navigator.storage.estimate();
      const bytes = est.usage || 0;
      usage = bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
    } catch {
      /* 忽略 */
    }
    $("stats").textContent = `${courses} 门课 · ${eps} 集${usage ? ` · 本机占用约 ${usage}` : ""}`;
    $("who").textContent = state.ownerLabel;
  }

  function syncBadgeHtml(status) {
    if (!status) return "";
    return `<span class="badge sync ${SYNC_CLASS[status] || ""}">${SYNC_LABELS[status] || status}</span>`;
  }

  function renderCourse(c, eps) {
    const cover = c.cover
      ? `<img class="cover" src="${esc(c.cover)}" referrerpolicy="no-referrer" alt="" />`
      : `<div class="cover placeholder">伴</div>`;
    const rows = eps
      .map((e) => {
        const badges = Object.entries(e.types)
          .filter(([, on]) => on)
          .map(([t]) => `<span class="badge type">${TYPE_LABELS[t]}</span>`)
          .join("");
        const checked = state.selected.has(e.videoKey) ? " checked" : "";
        return `<div class="ep">
          <input type="checkbox" data-sel="${esc(e.videoKey)}"${checked} />
          <div class="ep-main">
            <div class="ep-title">${esc(e.title)} <span class="vk">${esc(e.videoKey)}</span></div>
            <div class="ep-meta">${badges}${syncBadgeHtml(e.syncStatus)}<span class="time">${esc(fmtTime(e.updatedAt))}</span></div>
          </div>
          <button class="btn small danger" data-del-ep="${esc(e.videoKey)}" type="button">删除</button>
        </div>`;
      })
      .join("");
    return `<section class="course">
      <div class="course-head">
        ${cover}
        <div class="course-main">
          <div class="course-title">${esc(c.title)}${c.unmapped ? ' <span class="badge warn">待补全</span>' : ""}${c.studiedAt ? ' <span class="badge study">已听课</span>' : ""}</div>
          <div class="course-meta">${c.author ? esc(c.author) + " · " : ""}本地 ${c.episodes.length} 集${c.unmapped ? "" : ` / 目录共 ${c.catalogCount} 集`}</div>
        </div>
        <button class="btn small danger" data-del-course="${esc(c.key)}" type="button">删除本门课</button>
      </div>
      <div class="eps">${rows}</div>
    </section>`;
  }

  function render() {
    const q = state.search.trim().toLowerCase();
    const html = [];
    for (const c of state.model.courses) {
      const courseHit =
        !q ||
        c.title.toLowerCase().includes(q) ||
        (c.author || "").toLowerCase().includes(q) ||
        c.bvid.toLowerCase().includes(q);
      const eps =
        q && !courseHit
          ? c.episodes.filter((e) => e.title.toLowerCase().includes(q) || e.videoKey.toLowerCase().includes(q))
          : c.episodes;
      if (q && !courseHit && !eps.length) continue;
      html.push(renderCourse(c, eps));
    }
    $("list").innerHTML = html.length
      ? html.join("")
      : `<div class="empty">${q ? "没有匹配的课程或分集" : "本机还没有课程内容。在 B 站视频页点【听课】开始。"}</div>`;
    renderSelbar();
  }

  function renderSelbar() {
    const n = state.selected.size;
    $("selbar").hidden = n === 0;
    $("selCount").textContent = `已选 ${n} 集`;
  }

  let noticeTimer = null;
  function notice(text, ms = 4000) {
    const n = $("notice");
    n.textContent = text;
    n.hidden = false;
    clearTimeout(noticeTimer);
    if (ms) noticeTimer = setTimeout(() => (n.hidden = true), ms);
  }

  function openModal({ title, bodyHtml, actions }) {
    $("modalTitle").textContent = title;
    $("modalBody").innerHTML = bodyHtml;
    const wrap = $("modalActions");
    wrap.innerHTML = "";
    for (const a of actions) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "btn" + (a.kind ? " " + a.kind : "");
      b.textContent = a.label;
      b.addEventListener("click", () => {
        if (a.onClick) a.onClick();
      });
      wrap.appendChild(b);
    }
    $("modalMask").hidden = false;
  }

  function closeModal() {
    $("modalMask").hidden = true;
  }

  function confirmAction(title, text, okLabel = "确认删除") {
    return new Promise((resolve) => {
      openModal({
        title,
        bodyHtml: `<p>${esc(text)}</p>`,
        actions: [
          {
            label: "取消",
            onClick: () => {
              closeModal();
              resolve(false);
            },
          },
          {
            label: okLabel,
            kind: "danger",
            onClick: () => {
              closeModal();
              resolve(true);
            },
          },
        ],
      });
    });
  }

  function deleteWarning() {
    if (!state.loggedIn) return "当前未登录，删除后内容即彻底删除，无法恢复。";
    if (state.autoSync)
      return "当前已登录且自动同步开启：本机内容会立即删除，但云端仍保留；下次打开对应分集时会从云端自动重新下载。";
    return "当前已登录但自动同步已关闭：本机内容会立即删除，不会自动从云端拉回；云端仍保留，可在课伴 Web 课程库查看。";
  }

  async function deleteEpisodes(keys) {
    if (!keys.length) return;
    const ok = await confirmAction(`删除 ${keys.length} 集？`, `删除后本机内容立即移除。${deleteWarning()}`);
    if (!ok) return;
    await core.deleteVideos(keys);
    for (const k of keys) state.selected.delete(k);
    await reload();
    notice(`已删除 ${keys.length} 集`);
  }

  async function deleteCourse(group) {
    const ok = await confirmAction(
      `删除《${group.title}》？`,
      `将删除本机这门课的 ${group.episodes.length} 集内容及个人术语表。${deleteWarning()}`,
      "确认删除本门课",
    );
    if (!ok) return;
    const n = group.unmapped
      ? await core.deleteVideos(group.episodes.map((e) => e.videoKey))
      : await core.deleteCourse(group.key);
    await reload();
    notice(n ? `已删除 ${n} 集` : "已删除");
  }

  // ---------- 旧数据课程归属回填（B 站公开接口 + 复用 bili.js 解析） ----------
  function unmappedGroups() {
    return state.model.courses.filter((c) => c.unmapped);
  }

  const fixCover = (u) => (u ? String(u).replace(/^http:\/\//, "https://") : null);

  async function backfillOne(group) {
    const bvid = group.bvid;
    if (/^ep\d+$/.test(bvid)) {
      const epId = bvid.slice(2);
      const resp = await fetch(`https://api.bilibili.com/pugv/view/web/season?ep_id=${epId}`, {
        credentials: "include",
      });
      const data = (await resp.json())?.data;
      if (!data) throw new Error("no data");
      const seasonId = String(data.season_id || "");
      const meta = window.kebanBili.buildCheeseMeta(data, seasonId, epId);
      if (!meta?.seriesId || !meta.catalogEpisodes?.length) throw new Error("no meta");
      const course = {
        courseKey: meta.seriesId,
        platform: "bilibili",
        seriesId: meta.seriesId,
        title: meta.courseTitle || data.title || null,
        author: data.up_info?.uname || null,
        cover: fixCover(data.cover),
      };
      const episodes = meta.catalogEpisodes.map((e, i) => ({
        videoKey: `${e.bvid}:${e.cid}`,
        courseKey: meta.seriesId,
        bvid: e.bvid,
        cid: String(e.cid),
        title: e.title || null,
        page: e.page ?? null,
        order: e.order ?? i,
      }));
      await core.saveCourse({ course, episodes });
      return;
    }
    const resp = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, {
      credentials: "include",
    });
    const data = (await resp.json())?.data;
    if (!data) throw new Error("no data");
    const cid = group.episodes[0].videoKey.split(":")[1] || String(data.pages?.[0]?.cid || "");
    const meta = window.kebanBili.buildCourseMeta(data, bvid, cid, data.title);
    const courseKey = meta.seriesId || bvid;
    const catalog = meta.catalogEpisodes?.length
      ? meta.catalogEpisodes
      : [{ bvid, cid, title: data.title || "", page: 1, order: 0 }];
    const course = {
      courseKey,
      platform: "bilibili",
      seriesId: meta.seriesId || null,
      title: meta.courseTitle || data.title || null,
      author: data.owner?.name || null,
      cover: fixCover(data.ugc_season?.cover || data.pic),
    };
    const episodes = catalog.map((e, i) => ({
      videoKey: `${e.bvid}:${e.cid}`,
      courseKey,
      bvid: e.bvid,
      cid: String(e.cid),
      title: e.title || null,
      page: e.page ?? null,
      order: e.order ?? i,
    }));
    await core.saveCourse({ course, episodes });
  }

  async function backfillCourses({ auto = false } = {}) {
    if (state.backfilling) return;
    const groups = unmappedGroups();
    if (!groups.length) {
      if (!auto) notice("没有需要补全的课程");
      return;
    }
    state.backfilling = true;
    let done = 0;
    let failed = 0;
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      notice(`正在补全旧内容课程信息 ${i + 1}/${groups.length}…`, 0);
      try {
        await backfillOne(g);
        done++;
      } catch {
        failed++;
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    state.backfilling = false;
    await reload();
    if (failed) notice(`补全完成：成功 ${done} 门，失败 ${failed} 门（保持未归课，可稍后重试）`);
    else notice(`已补全 ${done} 门课的课程信息`);
  }

  // ---------- 备份 / 导入 ----------
  function dateStamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
  }

  async function backupAll() {
    notice("正在打包备份…", 0);
    await readSession();
    const data = await core.dumpBackup();
    const counts = {};
    for (const name of DATA_STORES) counts[name] = (data[name] || []).length;
    const manifest = {
      format: "keban-backup",
      version: 1,
      appVersion: chrome.runtime.getManifest().version,
      exportedAt: new Date().toISOString(),
      owner: state.owner,
      counts,
    };
    const entries = [{ name: "manifest.json", data: JSON.stringify(manifest, null, 2) }];
    for (const name of DATA_STORES) entries.push({ name: `data/${name}.json`, data: JSON.stringify(data[name] || []) });
    const bytes = await window.kebanBackupZip.createZip(entries);
    const blob = new Blob([bytes], { type: "application/zip" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `keban-backup-${dateStamp()}.zip`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    const eps = state.model.courses.reduce((n, c) => n + c.episodes.length, 0);
    notice(`备份完成：${state.model.courses.length} 门课 / ${eps} 集`);
  }

  async function importFromFile(file) {
    if (file.size > 200 * 1024 * 1024) return notice("备份文件过大（超过 200MB）");
    let zip;
    try {
      zip = await window.kebanBackupZip.readZip(new Uint8Array(await file.arrayBuffer()));
    } catch (e) {
      return notice("读取 zip 失败：" + (e?.message || e));
    }
    const dec = new TextDecoder();
    if (!zip["manifest.json"]) return notice("备份文件缺少 manifest.json");
    let manifest;
    try {
      manifest = JSON.parse(dec.decode(zip["manifest.json"]));
    } catch {
      return notice("manifest.json 损坏");
    }
    if (manifest.format !== "keban-backup") return notice("不是课伴备份文件");
    if (manifest.version !== 1) return notice(`不支持的备份版本：${manifest.version}`);
    const data = {};
    for (const name of DATA_STORES) {
      const raw = zip[`data/${name}.json`];
      if (!raw) {
        data[name] = [];
        continue;
      }
      try {
        const parsed = JSON.parse(dec.decode(raw));
        data[name] = Array.isArray(parsed) ? parsed : [];
      } catch {
        return notice(`备份数据损坏：data/${name}.json`);
      }
    }
    await readSession();
    const curLabel = state.loggedIn ? `当前账号 ${state.owner || ""}` : "本机（未登录）";
    const srcLabel = manifest.owner ? `账号 ${manifest.owner}` : "未登录（本机）";
    const mismatch = !!manifest.owner && manifest.owner !== state.owner;
    const cnt = (arr) => (arr || []).length;
    const bodyHtml = `
      <p>导出时间：${esc(manifest.exportedAt ? new Date(manifest.exportedAt).toLocaleString() : "未知")} · 插件版本：${esc(manifest.appVersion || "?")}</p>
      <p>来源：${esc(srcLabel)} → 导入到：${esc(curLabel)}${mismatch ? '<br /><span class="warn-text">来源账号与当前账号不同：导入后内容归到当前身份名下，同步基准（sync_state）会被丢弃。</span>' : ""}</p>
      <p>内容：${cnt(data.courses)} 门课 · ${cnt(data.episodes)} 条目录 · 字幕 ${cnt(data.subtitles)} · 文稿 ${cnt(data.video_documents)} · 纲要 ${cnt(data.video_analysis)} · 纠错 ${cnt(data.corrections)} · 术语表 ${cnt(data.glossaries)}</p>
      <div class="mode-pick">
        <label><input type="radio" name="importMode" value="merge" checked /> 合并（本机已有优先，只补入本机没有的）</label>
        <label><input type="radio" name="importMode" value="replace" /> 覆盖（先清空本机全部内容，再写入备份）</label>
      </div>`;
    openModal({
      title: "导入备份",
      bodyHtml,
      actions: [
        { label: "取消", onClick: () => closeModal() },
        {
          label: "开始导入",
          kind: "primary",
          onClick: async () => {
            const mode = document.querySelector('input[name="importMode"]:checked')?.value || "merge";
            closeModal();
            notice("正在导入…", 0);
            try {
              const r = await core.applyBackup(data, { mode, sourceOwner: manifest.owner ?? null });
              await reload();
              notice(
                `导入完成：写入 ${r.imported} 条记录（${mode === "replace" ? "覆盖" : "合并"}${r.keepSync ? "" : "，未保留同步基准"}）`,
              );
            } catch (e) {
              notice("导入失败：" + (e?.message || e));
            }
          },
        },
      ],
    });
  }

  // ---------- 事件 ----------
  $("search").addEventListener("input", (e) => {
    state.search = e.target.value;
    render();
  });
  $("list").addEventListener("change", (e) => {
    const cb = e.target.closest("[data-sel]");
    if (!cb) return;
    if (cb.checked) state.selected.add(cb.dataset.sel);
    else state.selected.delete(cb.dataset.sel);
    renderSelbar();
  });
  document.addEventListener("click", (e) => {
    const delEp = e.target.closest("[data-del-ep]");
    if (delEp) {
      deleteEpisodes([delEp.dataset.delEp]);
      return;
    }
    const delCourse = e.target.closest("[data-del-course]");
    if (delCourse) {
      const group = state.model.courses.find((c) => c.key === delCourse.dataset.delCourse);
      if (group) deleteCourse(group);
    }
  });
  $("delSelected").addEventListener("click", () => deleteEpisodes([...state.selected]));
  $("clearSel").addEventListener("click", () => {
    state.selected.clear();
    render();
  });
  $("backupBtn").addEventListener("click", backupAll);
  $("importBtn").addEventListener("click", () => $("importFile").click());
  $("importFile").addEventListener("change", async (e) => {
    const f = e.target.files[0];
    e.target.value = "";
    if (f) await importFromFile(f);
  });
  $("backfillBtn").addEventListener("click", () => backfillCourses());
  $("modalMask").addEventListener("click", (e) => {
    if (e.target === $("modalMask")) closeModal();
  });

  (async () => {
    await reload();
    if (unmappedGroups().length) backfillCourses({ auto: true });
  })();
})();
