// 课伴 content script：页面识别、字幕获取、播放状态、内容管线（UI 在 side panel）
(() => {
  // 防止 background 自动注入与 manifest 注入重复执行（同一扩展 isolated world 共享 window）
  if (window.__kebanContentScriptLoaded) return;
  window.__kebanContentScriptLoaded = true;
  // 扩展重载/更新后旧内容脚本的 chrome API 会抛 Extension context invalidated；静默忽略，刷新页面即恢复
  window.addEventListener("unhandledrejection", (e) => {
    if (/Extension context invalidated/i.test(String(e.reason?.message || e.reason || ""))) e.preventDefault();
  });
  window.addEventListener("error", (e) => {
    if (/Extension context invalidated/i.test(String(e.message || ""))) e.preventDefault();
  });
  // 扩展重载/更新后旧内容脚本的 chrome API 立即失效（Extension context invalidated）：异步入口先检查
  function contextAlive() {
    try {
      return !!(chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }
  function ignoreInvalidated(e) {
    return /Extension context invalidated/i.test(String(e?.message || e));
  }
  // 每次页面加载 / 重新注入都不同：侧边栏据此发现页面已刷新，重新拉取字幕与内容
  const PAGE_TOKEN = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  let subsCache = null; // 当前视频字幕缓存（内部生成复用）

  // 云端纲要内容统一为顶层 OutlineStructured；读取兼容旧的 { nodes: ... } 包装
  function normalizeOutlineContent(content) {
    if (!content || typeof content !== "object" || Array.isArray(content)) return null;
    if (content.nodes !== undefined) {
      return content.nodes && typeof content.nodes === "object" && !Array.isArray(content.nodes) ? content.nodes : null;
    }
    if ("sections" in content || "argument_structure" in content || "one_sentence_summary" in content) return content;
    return null;
  }

  // ---------- 页面识别 ----------
  // 目前只有 B 站；未来新平台在这里按 URL 返回 platform，取数走对应适配器
  function pageRoute() {
    const video = location.pathname.match(/^\/video\/(BV[a-zA-Z0-9]{10})/);
    if (video) return { platform: "bilibili", kind: "video", bvid: video[1] };
    const cheese = location.pathname.match(/^\/cheese\/play\/ss(\d+)/);
    if (cheese) return { platform: "bilibili", kind: "cheese", seasonId: cheese[1] };
    const cheeseEp = location.pathname.match(/^\/cheese\/play\/ep(\d+)/);
    if (cheeseEp) return { platform: "bilibili", kind: "cheese", seasonId: null, epId: cheeseEp[1] };
    return null;
  }
  function pageIndex() {
    return Number(new URLSearchParams(location.search).get("p")) || 1;
  }

  let viewCache = null; // 按 bvid 缓存 view 接口数据
  let viewCacheBvid = null;
  let viewFetchPromise = null;
  let viewFetchBvid = null;

  async function getViewData(bvid) {
    if (viewCache && viewCacheBvid === bvid) return viewCache;
    if (!viewFetchPromise || viewFetchBvid !== bvid) {
      viewFetchBvid = bvid;
      viewFetchPromise = biliFetch("https://api.bilibili.com/x/web-interface/view", { bvid })
        .then((view) => {
          if (view?.data) {
            viewCache = view.data;
            viewCacheBvid = bvid;
          }
          return view?.data || null;
        })
        .catch(() => null)
        .finally(() => {
          if (viewFetchBvid === bvid) viewFetchPromise = null;
        });
    }
    await viewFetchPromise;
    return viewCacheBvid === bvid ? viewCache : null;
  }

  const seasonTitleCache = { seasonId: null, map: null };
  // 合集内 episode 标题可能与 BV 当前标题不一致（UP 改过标题），用合集列表接口取每 BV 的真实标题
  async function getSeasonTitleMap(season, mid) {
    if (!season?.id || !mid) return null;
    if (seasonTitleCache.seasonId === season.id && seasonTitleCache.map) return seasonTitleCache.map;
    const map = {};
    try {
      for (let pageNum = 1; pageNum <= 20; pageNum++) {
        const r = await biliFetch("https://api.bilibili.com/x/polymer/web-space/seasons_archives_list", {
          mid,
          season_id: season.id,
          page_num: pageNum,
          page_size: 30,
        });
        const archives = r?.data?.archives || [];
        for (const a of archives) if (a?.bvid && a?.title) map[a.bvid] = a.title;
        const total = Number(r?.data?.meta?.total) || 0;
        if (!archives.length || archives.length < 30 || Object.keys(map).length >= total) break;
      }
    } catch {
      /* 拉取失败时回退到合集 episode 标题 */
    }
    if (!Object.keys(map).length) return null;
    seasonTitleCache.seasonId = season.id;
    seasonTitleCache.map = map;
    return map;
  }

  let cheeseCache = null; // { seasonId, epId, data }
  let cheeseFetchPromise = null;
  let cheeseFetchKey = null;

  async function getCheeseSeason(seasonId, epId = null) {
    const hit = () =>
      !!cheeseCache &&
      ((seasonId && cheeseCache.seasonId === String(seasonId)) || (epId && cheeseCache.epId === String(epId)));
    if (hit()) return cheeseCache.data;
    const fetchKey = seasonId ? `s${seasonId}` : `e${epId}`;
    if (!cheeseFetchPromise || cheeseFetchKey !== fetchKey) {
      cheeseFetchKey = fetchKey;
      const params = seasonId ? { season_id: seasonId } : { ep_id: epId };
      cheeseFetchPromise = biliFetch("https://api.bilibili.com/pugv/view/web/season", params)
        .then((r) => {
          if (r?.data) {
            cheeseCache = {
              seasonId: String(r.data.season_id ?? seasonId ?? ""),
              epId: epId ? String(epId) : null,
              data: r.data,
            };
          }
          return r?.data || null;
        })
        .catch(() => null)
        .finally(() => {
          if (cheeseFetchKey === fetchKey) cheeseFetchPromise = null;
        });
    }
    await cheeseFetchPromise;
    return hit() ? cheeseCache.data : null;
  }

  async function getVideoPageInfo(bvid) {
    const p = pageIndex();
    const data = await getViewData(bvid);
    if (!data) return { ok: false, error: "获取视频信息失败" };
    const pages = data.pages || [];
    // __playinfo__ 在合集切换 bvid 时可能仍是旧视频的，只有落在当前视频分集里才可信
    const liveCid = window.__playinfo__?.data?.cid;
    let cid = null;
    if (liveCid && pages.some((x) => String(x.cid) === String(liveCid))) cid = liveCid;
    if (!cid) {
      const page = pages[p - 1] || pages[0];
      cid = page?.cid;
    }
    // 分集标题：用当前 cid 匹配分集列表（h1 是课程总标题，不能直接用）
    const page = pages.find((x) => String(x.cid) === String(cid));
    const part = page?.part || null;
    const title =
      data.title || document.querySelector("h1")?.textContent?.trim() || document.title.split("_")[0] || bvid;
    // 自动归课元数据：合集（season:{id}）优先，其次多分P（multi:{bvid}）
    const season = data.ugc_season;
    const seasonTitles = season?.id ? await getSeasonTitleMap(season, data.owner?.mid) : null;
    const titleByBvid = season?.id ? { ...(seasonTitles || {}), [bvid]: title } : null;
    const { seriesId, courseTitle, sortOrder, catalogEpisodes } = window.kebanBili.buildCourseMeta(
      data,
      bvid,
      cid,
      title,
      titleByBvid,
    );
    // 封面：合集封面优先，其次视频封面（B 站返回 http，统一转 https）
    const rawCover = season?.cover || data.pic || null;
    const cover = rawCover ? String(rawCover).replace(/^http:\/\//, "https://") : null;
    const pageNo = page ? pages.indexOf(page) + 1 : p;
    return {
      ok: true,
      platform: "bilibili",
      sourceUrl: `https://www.bilibili.com/video/${bvid}${pageNo > 1 ? `?p=${pageNo}` : ""}`,
      bvid,
      cid,
      title,
      part: part || title,
      page: pageNo,
      pages: pages.map((x, i) => ({ cid: x.cid, part: x.part, page: i + 1 })),
      seriesId,
      courseTitle,
      author: data.owner?.name || null,
      episodes: catalogEpisodes,
      sortOrder,
      cover,
    };
  }

  async function getCheesePageInfo(route) {
    const data = await getCheeseSeason(route.seasonId, route.epId);
    if (!data) return { ok: false, error: "获取课堂信息失败" };
    const seasonId = String(data.season_id ?? route.seasonId ?? "");
    const query = new URLSearchParams(location.search);
    const epParam = route.epId || query.get("ep") || query.get("ep_id");
    const meta = window.kebanBili.buildCheeseMeta(data, seasonId, epParam);
    if (!meta.episodes.length) return { ok: false, error: "课堂暂无视频" };
    const idx = meta.currentIndex >= 0 ? meta.currentIndex : 0;
    const current = meta.episodes[idx];
    const epId = String(current.id);
    const cid = String(current.cid);
    const title = meta.courseTitle || document.title.split("_")[0] || `ss${seasonId}`;
    const rawCover = data.cover || current.cover || null;
    const cover = rawCover ? String(rawCover).replace(/^http:\/\//, "https://") : null;
    return {
      ok: true,
      platform: "bilibili",
      sourceUrl: `https://www.bilibili.com/cheese/play/ss${seasonId}?ep=${epId}`,
      bvid: `ep${epId}`,
      cid,
      title,
      part: current.title || title,
      page: idx + 1,
      pages: meta.episodes.map((e, i) => ({ cid: String(e.cid), part: e.title || "", page: i + 1 })),
      seriesId: meta.seriesId,
      courseTitle: meta.courseTitle || title,
      author: data.up_info?.uname || null,
      episodes: meta.catalogEpisodes,
      sortOrder: idx,
      cover,
      cheese: { seasonId: String(seasonId), epId, aid: String(current.aid) },
    };
  }

  async function getPageInfo() {
    const route = pageRoute();
    if (!route) return { ok: false, error: "非视频页" };
    if (route.kind === "cheese") return getCheesePageInfo(route);
    return getVideoPageInfo(route.bvid);
  }

  // ---------- B 站接口（同源自动带 cookie） ----------
  async function biliFetch(url, params = {}) {
    const q = new URLSearchParams(params).toString();
    const resp = await fetch(url + (q ? "?" + q : ""), { credentials: "include" });
    return resp.json();
  }

  // MD5 纯 JS 实现（WebCrypto 不支持 MD5）
  function md5(str) {
    const rl = (x, c) => (x << c) | (x >>> (32 - c));
    const au = (x, y) => {
      const x4 = x & 0x40000000,
        y4 = y & 0x40000000,
        x8 = x & 0x80000000,
        y8 = y & 0x80000000;
      const r = (x & 0x3fffffff) + (y & 0x3fffffff);
      if (x4 & y4) return r ^ 0x80000000 ^ x8 ^ y8;
      if (x4 | y4) return (r & 0x40000000 ? r ^ 0xc0000000 : r ^ 0x40000000) ^ x8 ^ y8;
      return r ^ x8 ^ y8;
    };
    const f = (x, y, z) => (x & y) | (~x & z);
    const g = (x, y, z) => (x & z) | (y & ~z);
    const h = (x, y, z) => x ^ y ^ z;
    const i = (x, y, z) => y ^ (x | ~z);
    const words = [];
    const bytes = unescape(encodeURIComponent(str));
    for (let i = 0; i < bytes.length * 8; i += 8) {
      words[i >> 5] |= (bytes.charCodeAt(i / 8) & 0xff) << (i % 32);
    }
    words[bytes.length >> 2] |= 0x80 << ((bytes.length * 8) % 32);
    words[(((bytes.length + 8) >> 6) << 4) + 14] = bytes.length * 8;
    let a = 1732584193,
      b = -271733879,
      c = -1732584194,
      d = 271733878;
    const K = [
      0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501, 0x698098d8,
      0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821, 0xf61e2562, 0xc040b340,
      0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x2441453, 0xd8a1e681, 0xe7d3fbc8, 0x21e1cde6, 0xc33707d6, 0xf4d50d87,
      0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a, 0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
      0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x4881d05, 0xd9d4d039,
      0xe6db99e5, 0x1fa27cf8, 0xc4ac5665, 0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92,
      0xffeff47d, 0x85845dd1, 0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb,
      0xeb86d391,
    ];
    const S = [
      7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14,
      20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6,
      10, 15, 21,
    ];
    for (let j = 0; j < words.length; j += 16) {
      const w = words.slice(j, j + 16);
      let A = a,
        B = b,
        C = c,
        D = d;
      for (let k = 0; k < 64; k++) {
        let F, gIdx;
        if (k < 16) {
          F = f(B, C, D);
          gIdx = k;
        } else if (k < 32) {
          F = g(B, C, D);
          gIdx = (5 * k + 1) % 16;
        } else if (k < 48) {
          F = h(B, C, D);
          gIdx = (3 * k + 5) % 16;
        } else {
          F = i(B, C, D);
          gIdx = (7 * k) % 16;
        }
        const tmp = D;
        D = C;
        C = B;
        B = au(B, rl(au(au(A, F), au(w[gIdx], K[k])), S[k]));
        A = tmp;
      }
      a = au(a, A);
      b = au(b, B);
      c = au(c, C);
      d = au(d, D);
    }
    const toHex = (v) => {
      let s = "";
      for (let i = 0; i < 4; i++) s += ((v >>> (8 * i)) & 0xff).toString(16).padStart(2, "0");
      return s;
    };
    return toHex(a) + toHex(b) + toHex(c) + toHex(d);
  }

  async function getWbiMixin() {
    const nav = await biliFetch("https://api.bilibili.com/x/web-interface/nav");
    const img = nav?.data?.wbi_img?.img_url?.split("/").pop()?.split(".")[0] || "";
    const sub = nav?.data?.wbi_img?.sub_url?.split("/").pop()?.split(".")[0] || "";
    return md5(img + sub).slice(0, 32);
  }
  async function wbiSigned(params) {
    const mixin = await getWbiMixin();
    params.wts = Math.floor(Date.now() / 1000);
    const query = Object.keys(params)
      .sort()
      .map((k) => `${k}=${params[k]}`)
      .join("&");
    params.w_rid = md5(query + mixin);
    return params;
  }

  // ---------- 数据层 ----------
  function videoKey(info) {
    return `${info.bvid}:${info.cid}`;
  }

  // ---------- 字幕获取 ----------
  async function fetchSubtitleItems(url) {
    const json = await (await fetch(url)).json();
    return (Array.isArray(json) ? json : json.body || [])
      .filter((x) => x.content)
      .map((x) => {
        const t = Number(x.from);
        const end = Number(x.to);
        const item = { t, text: x.content };
        if (Number.isFinite(t) && Number.isFinite(end) && end > t) item.end = end;
        return item;
      });
  }

  function pickChineseSubtitle(subs) {
    return subs.find((s) => (s.lan_doc || "").includes("中文") || /^(ai-)?zh/i.test(s.lan || "")) || subs[0];
  }

  async function fetchSubtitleList(resp) {
    if (resp && resp.code !== 0) return { ok: false, error: `接口错误 ${resp.code} ${resp.message || ""}` };
    const subs = resp?.data?.subtitle?.subtitles || [];
    if (!subs.length) {
      const needLogin = resp?.data?.need_login_subtitle ?? resp?.data?.subtitle?.need_login_subtitle;
      return { ok: true, subtitles: [], needLogin: needLogin === 1 || needLogin === true };
    }
    const zh = pickChineseSubtitle(subs);
    const url = zh.subtitle_url.startsWith("//") ? "https:" + zh.subtitle_url : zh.subtitle_url;
    return { ok: true, subtitles: await fetchSubtitleItems(url), source: "platform_ai" };
  }

  // 新版字幕接口（protobuf 响应）：课堂字幕走这里，偶发空响应重试
  async function fetchSubtitleView(cid, aid, videoType) {
    const params = new URLSearchParams({
      oid: String(cid),
      pid: String(aid),
      type: "1",
      context_ext: JSON.stringify({ video_type: videoType }),
    });
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        const resp = await fetch(`https://api.bilibili.com/x/v2/subtitle/web/view?${params}`, {
          credentials: "include",
        });
        if (resp.ok) {
          const subs = window.kebanBili.parseSubtitleView(await resp.arrayBuffer());
          const zh = pickChineseSubtitle(subs);
          if (zh?.subtitle_url) {
            const items = await fetchSubtitleItems(zh.subtitle_url);
            if (items.length) return { ok: true, subtitles: items, source: "platform_ai" };
          }
        }
      } catch {
        /* 单次失败继续重试 */
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    return { ok: true, subtitles: [] };
  }

  async function getBilibiliSubtitles(info) {
    if (info.cheese) {
      const view = await fetchSubtitleView(info.cid, info.cheese.aid, 3);
      if (view.subtitles.length) return view;
    }
    const params = info.cheese
      ? await wbiSigned({ aid: info.cheese.aid, cid: info.cid })
      : await wbiSigned({ bvid: info.bvid, cid: info.cid });
    const resp = await biliFetch("https://api.bilibili.com/x/player/wbi/v2", params);
    return fetchSubtitleList(resp);
  }

  async function getSubtitles(info) {
    const adapter = adapterFor(info);
    if (!adapter) return { ok: false, error: "不支持的平台" };
    return adapter.getSubtitles(info);
  }

  // 平台适配器：目前仅 B 站；未来新平台在此并列添加
  const pageAdapters = {
    bilibili: {
      getSubtitles: (info) => getBilibiliSubtitles(info),
      getAudioSource: (info) => getBilibiliAudioSource(info),
    },
  };
  function adapterFor(info) {
    return pageAdapters[info?.platform] || null;
  }

  // ---------- 播放状态 ----------
  function getPlayerState() {
    const v = document.querySelector("video");
    if (!v) return { ok: false, error: "no video element" };
    return {
      ok: true,
      currentTime: v.currentTime,
      duration: v.duration || 0,
      playing: !v.paused,
      playbackRate: v.playbackRate || 1,
    };
  }
  function seekTo(time) {
    const v = document.querySelector("video");
    if (!v) return { ok: false, error: "no video element" };
    v.currentTime = time;
    return { ok: true };
  }

  // ---------- 音频下载（无字幕时转写用途） ----------
  function pickAudioSource(data) {
    const audio = (data.dash?.audio || [])[0];
    const audioUrl = audio?.baseUrl || audio?.base_url;
    if (audioUrl) return { url: audioUrl, ext: "_audio.m4a" };
    if (data.durl?.length) return { url: data.durl[0].url, ext: ".mp4" };
    return null;
  }

  async function getBilibiliAudioSource(info) {
    if (info.cheese) {
      const resp = await biliFetch("https://api.bilibili.com/pugv/player/web/playurl", {
        avid: info.cheese.aid,
        cid: info.cid,
        ep_id: info.cheese.epId,
        fnval: 16,
        qn: 64,
      });
      if (resp?.code !== 0) throw new Error(`接口错误 ${resp.code} ${resp.message || ""}`);
      const source = pickAudioSource(resp.data || {});
      if (!source) throw new Error("未获取到音频流");
      return source;
    }
    const params = await wbiSigned({ bvid: info.bvid, cid: info.cid, fnval: 16, qn: 64 });
    const resp = await biliFetch("https://api.bilibili.com/x/player/wbi/playurl", params);
    if (resp?.code !== 0) throw new Error(`接口错误 ${resp.code} ${resp.message || ""}`);
    const source = pickAudioSource(resp.data || {});
    if (!source) throw new Error("未获取到音频流");
    return source;
  }

  async function downloadVideoFlow() {
    const info = await getPageInfo();
    if (!info.ok) throw new Error(info.error);
    const adapter = adapterFor(info);
    if (!adapter) throw new Error("不支持的平台");
    const { url, ext } = await adapter.getAudioSource(info);
    const base = (info.part || info.title || `${info.bvid}_${info.cid}`).replace(/[\\/:*?"<>|]/g, "_").trim();
    const name = base + ext;
    const r = await fetch(url); // 页面上下文自动带 B 站 Referer
    if (!r.ok) throw new Error("HTTP " + r.status);
    const blob = await r.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    return [`音频已开始下载（${name}，${Math.round(blob.size / 1024 / 1024)} MB），可用于转写生成字幕`];
  }

  // ---------- 内部生成函数 ----------
  async function loadSubtitleForGeneration(info) {
    const key = videoKey(info);
    const local = window.kebanDB && (await window.kebanDB.getSubtitle(key));
    if (local?.items?.length) {
      subsCache = local.items;
      return {
        record: local,
        items: local.items,
        source: local.source || "platform_ai",
        fromPublic: !!local.fromPublic,
        title: local.title || info.part,
      };
    }
    if (subsCache?.length) {
      return { record: null, items: subsCache, source: "platform_ai", fromPublic: false, title: info.part };
    }
    const r = await getSubtitles(info);
    if (!r.ok) throw new Error(r.error || "字幕获取失败");
    if (!r.subtitles.length) throw new Error(r.needLogin ? "字幕需登录" : "无字幕");
    subsCache = r.subtitles;
    return { record: null, items: r.subtitles, source: r.source || "platform_ai", fromPublic: false, title: info.part };
  }

  function withUnresolvedUids(items = []) {
    return items.map((u, i) => ({ ...u, uid: u.uid || "u" + String(i + 1).padStart(3, "0") }));
  }

  function courseKeyOf(info) {
    return info.seriesId || info.bvid;
  }

  function courseBundle(info, study = false) {
    const courseKey = courseKeyOf(info);
    const course = {
      courseKey,
      platform: info.platform || "bilibili",
      seriesId: info.seriesId || null,
      title: info.courseTitle || info.title || null,
      author: info.author || null,
      cover: info.cover || null,
    };
    const catalog =
      Array.isArray(info.episodes) && info.episodes.length
        ? info.episodes
        : [
            {
              bvid: info.bvid,
              cid: String(info.cid),
              title: info.part || info.title || "",
              page: info.page || 1,
              order: info.sortOrder ?? 0,
            },
          ];
    const episodes = catalog.map((e, i) => ({
      videoKey: `${e.bvid}:${e.cid}`,
      courseKey,
      bvid: e.bvid,
      cid: String(e.cid),
      title: e.title || null,
      page: e.page ?? null,
      order: e.order ?? i,
    }));
    return { course, episodes, study: !!study };
  }

  async function saveCourseMetaFor(info, { study = false } = {}) {
    if (!info?.ok || !window.kebanDB?.saveCourse) return;
    try {
      await window.kebanDB.saveCourse(courseBundle(info, study));
    } catch {
      /* 课程归属元数据失败不影响主流程 */
    }
  }

  function newGlossaryId() {
    return "g_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 7);
  }

  async function pushGlossary(courseKey, entries) {
    if (!window.kebanCloud || !(await autoSyncEnabled())) return;
    try {
      await window.kebanCloud.cloudApi("PUT", "/keban/glossary", { course_key: courseKey, entries }, true);
    } catch {
      /* 未登录或网络失败时仅保留本地术语表 */
    }
  }

  async function ensureCourseGlossary(info) {
    const courseKey = courseKeyOf(info);
    const rec = await window.kebanDB.getGlossary(courseKey);
    if (rec && rec.entries?.length) {
      const { keban_token } = await chrome.storage.local.get("keban_token");
      if (keban_token) pushGlossary(courseKey, rec.entries);
      return { courseKey, entries: rec.entries };
    }
    let entries = null;
    if (window.kebanCloud && (await autoSyncEnabled())) {
      try {
        const priv = await window.kebanCloud.cloudApi(
          "GET",
          `/keban/glossary?course_key=${encodeURIComponent(courseKey)}`,
          null,
          true,
        );
        if (priv?.ok && priv.status === 200 && Array.isArray(priv.data?.entries) && priv.data.entries.length) {
          entries = priv.data.entries;
        }
        if (!entries) {
          const pub = await window.kebanCloud.cloudApi(
            "GET",
            `/keban/public-glossary?course_key=${encodeURIComponent(courseKey)}`,
            null,
            false,
          );
          if (pub?.ok && pub.status === 200 && Array.isArray(pub.data?.entries) && pub.data.entries.length) {
            entries = pub.data.entries.map((e) => ({
              ...e,
              id: e.id || newGlossaryId(),
              source: e.source || "course_public",
              status: e.status || "confirmed",
            }));
          }
        }
      } catch {
        /* 离线/未登录时使用空表 */
      }
    }
    entries = entries || [];
    await window.kebanDB.saveGlossary(courseKey, entries);
    if (entries.length) await pushGlossary(courseKey, entries);
    return { courseKey, entries };
  }

  function glossaryEntryForCorrection(entries, correction) {
    return (
      entries.find((e) => correction.glossaryId && e.id === correction.glossaryId) ||
      entries.find((e) => {
        const terms = [e.term, ...(Array.isArray(e.aliases) ? e.aliases : [])].map((x) => String(x || ""));
        const target = `${correction.originalText || ""} ${correction.correctedText || ""}`;
        return terms.some((t) => t && target.includes(t));
      }) ||
      null
    );
  }

  async function saveGlossaryEntries(courseKey, entries) {
    await window.kebanDB.saveGlossary(courseKey, entries);
    await pushGlossary(courseKey, entries);
  }

  function normalizeAliases(input, term) {
    const list = Array.isArray(input)
      ? input.map(String)
      : typeof input === "string"
        ? input.split(/[,，、;；\n]/)
        : [];
    const seen = new Set([
      String(term || "")
        .trim()
        .toLowerCase(),
    ]);
    const out = [];
    for (const raw of list) {
      const a = String(raw || "").trim();
      if (!a) continue;
      const key = a.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(a);
    }
    return out;
  }

  async function saveGlossaryTerm(id, term, explanation, aliases) {
    const info = await getPageInfo();
    if (!info.ok) throw new Error(info.error || "未识别视频");
    const { courseKey, entries } = await ensureCourseGlossary(info);
    const cleanTerm = String(term || "").trim();
    if (!cleanTerm) throw new Error("术语不能为空");
    const lower = cleanTerm.toLowerCase();
    if (
      entries.some(
        (e) =>
          e.id !== id &&
          String(e.term || "")
            .trim()
            .toLowerCase() === lower,
      )
    ) {
      throw new Error("术语已存在");
    }
    const cleanAliases = normalizeAliases(aliases, cleanTerm);
    let next;
    if (id) {
      if (!entries.some((e) => e.id === id)) throw new Error("术语不存在");
      next = entries.map((e) =>
        e.id === id
          ? {
              ...e,
              term: cleanTerm,
              aliases: aliases !== undefined && aliases !== null ? cleanAliases : e.aliases || [],
              explanation: String(explanation || "").trim(),
              status: "confirmed",
              source: "user",
            }
          : e,
      );
    } else {
      next = [
        ...entries,
        {
          id: newGlossaryId(),
          term: cleanTerm,
          aliases: cleanAliases,
          explanation: String(explanation || "").trim(),
          evidence: [],
          source: "user",
          status: "confirmed",
        },
      ];
    }
    await saveGlossaryEntries(courseKey, next);
    return { ok: true, entries: next };
  }

  // 平台术语表手动刷新：并入新条目/更新未改过的条目，不覆盖用户改过（source=user）或已否定（rejected）的条目
  function mergePlatformGlossary(localEntries = [], platformEntries = []) {
    const next = (localEntries || []).map((e) => ({ ...e }));
    const byId = new Map();
    const byTerm = new Map();
    for (const e of next) {
      if (e.id) byId.set(e.id, e);
      if (e.term) byTerm.set(String(e.term).trim().toLowerCase(), e);
    }
    let added = 0;
    let updated = 0;
    for (const raw of platformEntries || []) {
      if (!raw || typeof raw !== "object") continue;
      const term = String(raw.term || "").trim();
      if (!term) continue;
      const key = term.toLowerCase();
      const existing = (raw.id && byId.get(raw.id)) || byTerm.get(key);
      const platformFields = {
        term,
        aliases: Array.isArray(raw.aliases) ? raw.aliases.map(String).filter(Boolean) : [],
        explanation: String(raw.explanation || "").trim(),
        evidence: window.kebanPipeline.normalizeGlossaryEvidence(raw.evidence, {}),
        source: "course_public",
        status: "confirmed",
      };
      if (!existing) {
        const entry = { id: raw.id || newGlossaryId(), ...platformFields };
        next.push(entry);
        byId.set(entry.id, entry);
        byTerm.set(key, entry);
        added++;
        continue;
      }
      if (existing.source === "user" || existing.status === "rejected") continue;
      const changed =
        existing.term !== platformFields.term ||
        JSON.stringify(existing.aliases || []) !== JSON.stringify(platformFields.aliases) ||
        (existing.explanation || "") !== platformFields.explanation ||
        JSON.stringify(existing.evidence || []) !== JSON.stringify(platformFields.evidence) ||
        existing.source !== "course_public" ||
        existing.status !== "confirmed";
      if (changed) {
        Object.assign(existing, platformFields);
        updated++;
      }
    }
    return { entries: next, added, updated };
  }

  async function refreshPublicGlossary(info) {
    const courseKey = courseKeyOf(info);
    const { entries: local } = await ensureCourseGlossary(info);
    if (!window.kebanCloud) throw new Error("云端不可用");
    const pub = await window.kebanCloud.cloudApi(
      "GET",
      `/keban/public-glossary?course_key=${encodeURIComponent(courseKey)}`,
      null,
      false,
    );
    if (!pub?.ok) throw new Error(pub?.error || "读取平台术语表失败");
    if (pub.status !== 200) throw new Error(pub.data?.message || pub.data?.detail || "读取平台术语表失败");
    const platform = Array.isArray(pub.data?.entries) ? pub.data.entries : [];
    const merged = mergePlatformGlossary(local, platform);
    await saveGlossaryEntries(courseKey, merged.entries);
    return { ok: true, entries: merged.entries, added: merged.added, updated: merged.updated };
  }

  async function confirmCorrection(id) {
    const updated = await window.kebanDB.updateCorrection(id, { status: "confirmed" });
    if (!updated) throw new Error("纠错记录不存在");
    let glossary = null;
    if (updated.origin === "glossary" || updated.glossaryId) {
      const info = await getPageInfo();
      if (info.ok) {
        const { courseKey, entries } = await ensureCourseGlossary(info);
        const hit = glossaryEntryForCorrection(entries, updated);
        if (hit && hit.status !== "confirmed") {
          const next = entries.map((e) => (e.id === hit.id ? { ...e, status: "confirmed" } : e));
          await saveGlossaryEntries(courseKey, next);
          glossary = next;
        } else {
          glossary = entries;
        }
      }
    }
    return { ok: true, correction: updated, glossary };
  }

  async function rejectCorrection(id) {
    const c = await window.kebanDB.getCorrection(id);
    if (!c) throw new Error("纠错记录不存在");
    const key = c.videoKey;
    const sub = await window.kebanDB.getSubtitle(key);
    if (!sub?.items?.length) throw new Error("当前字幕不存在");
    const doc = await window.kebanDB.getDocument(key);
    let idx = window.kebanPipeline.segmentRawIndex(sub.items, c.segmentId);
    if (idx < 0 && Number.isInteger(c.rawIndex)) idx = c.rawIndex;
    if (idx < 0 || !sub.items[idx]) throw new Error("字幕行不存在");
    const oldLine = sub.items[idx].text;
    // 撤销手动改字：只恢复到这次改字前的文本，不按账本重放（避免连带回滚已作废的模型纠错）
    if (c.origin === "user") {
      const restored = c.before || oldLine;
      const items = sub.items.map((x, i) => (i === idx ? { ...x, text: restored } : x));
      const updated = await window.kebanDB.rejectCorrection(key, c.id, {
        source: sub.source,
        items,
        fromPublic: sub.fromPublic,
        title: sub.title,
      });
      subsCache = items;
      const sync = await syncDocumentAfterSubtitleChange(key, doc, c.segmentId, [{ from: oldLine, to: restored }]);
      return {
        ok: true,
        correction: updated,
        subtitles: items,
        corrections: await window.kebanDB.listCorrections(key),
        glossary: null,
        ...sync,
      };
    }
    const all = await window.kebanDB.listCorrections(key);
    const segRecords = all
      .filter((r) => r.segmentId === c.segmentId)
      .map((r) => (r.id === c.id ? { ...r, status: "rejected" } : r));
    const baseText = segRecords[0]?.before ?? oldLine;
    const text = window.kebanPipeline.rebuildSegmentText(baseText, segRecords);
    const items = sub.items.map((x, i) => (i === idx ? { ...x, text } : x));
    const updated = await window.kebanDB.rejectCorrection(key, c.id, {
      source: sub.source,
      items,
      fromPublic: sub.fromPublic,
      title: sub.title,
    });
    subsCache = items;
    let glossary = null;
    if (c.origin === "glossary") {
      const info = await getPageInfo();
      if (info.ok) {
        const { courseKey, entries } = await ensureCourseGlossary(info);
        const hit = glossaryEntryForCorrection(entries, c);
        if (hit) {
          const next = entries.map((e) => (e.id === hit.id ? { ...e, status: "rejected" } : e));
          await saveGlossaryEntries(courseKey, next);
          glossary = next;
        }
      }
    }
    const sync = await syncDocumentAfterSubtitleChange(key, doc, c.segmentId, [
      { from: oldLine, to: text },
      { from: c.correctedText, to: c.originalText, once: true },
    ]);
    return {
      ok: true,
      correction: updated,
      subtitles: items,
      corrections: await window.kebanDB.listCorrections(key),
      glossary,
      ...sync,
    };
  }

  async function deleteSubtitleLine(index) {
    const info = await getPageInfo();
    if (!info.ok) throw new Error(info.error || "未识别视频");
    const key = videoKey(info);
    const sub = await window.kebanDB.getSubtitle(key);
    if (!sub?.items?.[index]) throw new Error("字幕行不存在");
    const segId = window.kebanPipeline.segmentIdForRawIndex(sub.items, index);
    const items = sub.items.filter((_, i) => i !== index);
    await window.kebanDB.saveSubtitle(key, sub.source, items, !!sub.fromPublic, sub.title, false, {
      qualityStatus: sub.qualityStatus,
      suspects: sub.suspects || [],
      version: Date.now(),
    });
    if (segId) await window.kebanDB.removeCorrectionsBySegment(key, segId);
    const doc = await window.kebanDB.getDocument(key);
    if (doc) await window.kebanDB.markDocumentStale(key);
    const outline = await window.kebanDB.getAnalysis(key);
    if (outline) await window.kebanDB.markOutlineStale(key);
    subsCache = items;
    setOverlayItems(items, key);
    return {
      ok: true,
      subtitles: items,
      corrections: await window.kebanDB.listCorrections(key),
      removedId: segId,
      docStale: !!doc,
      outlineStale: !!outline,
    };
  }

  async function syncDocumentAfterSubtitleChange(key, doc, segmentId, replacements) {
    if (!doc?.segments?.length) return { docSynced: false };
    const synced = window.kebanPipeline.syncDocumentSegments(doc.segments, segmentId, replacements);
    if (synced) {
      await window.kebanDB.updateDocument(key, { segments: synced, status: "ready", staleIgnoredVersion: null });
      return { docSynced: true, segments: synced };
    }
    const unsyncedTitles = doc.segments
      .filter((s) => Array.isArray(s.source_segment_ids) && s.source_segment_ids.includes(segmentId))
      .map((s) => s.title || "");
    return { docSynced: false, unsyncedTitles };
  }

  async function editSubtitleLine(index, text) {
    const info = await getPageInfo();
    if (!info.ok) throw new Error(info.error || "未识别视频");
    const key = videoKey(info);
    const sub = await window.kebanDB.getSubtitle(key);
    if (!sub?.items?.[index]) throw new Error("字幕行不存在");
    const nextText = String(text || "").trim();
    if (!nextText) return deleteSubtitleLine(index);
    const before = sub.items[index].text;
    if (nextText === before) {
      return { ok: true, subtitles: sub.items, corrections: await window.kebanDB.listCorrections(key) };
    }
    const segId = window.kebanPipeline.segmentIdForRawIndex(sub.items, index) || "raw:" + index;
    const doc = await window.kebanDB.getDocument(key);
    const all = await window.kebanDB.listCorrections(key);
    const superseded = all
      .filter(
        (r) => r.segmentId === segId && r.origin !== "user" && (r.status === "applied" || r.status === "confirmed"),
      )
      .map((r) => ({ ...r, status: "rejected", updatedAt: Date.now() }));
    const items = sub.items.map((x, i) => (i === index ? { ...x, text: nextText } : x));
    await window.kebanDB.saveUserEdit(
      key,
      {
        segmentId: segId,
        rawIndex: index,
        before,
        after: nextText,
        originalText: before,
        correctedText: nextText,
        kind: "user_edit",
        origin: "user",
        status: "confirmed",
        reason: "用户修改字幕",
        time: sub.items[index].t,
        createdAt: Date.now(),
      },
      superseded,
      { source: sub.source, items, fromPublic: sub.fromPublic, title: sub.title },
    );
    subsCache = items;
    let glossary = null;
    if (superseded.some((r) => r.origin === "glossary")) {
      const { courseKey, entries } = await ensureCourseGlossary(info);
      let changed = false;
      const nextEntries = entries.map((e) => {
        const hit = superseded.some((r) => r.origin === "glossary" && glossaryEntryForCorrection([e], r));
        if (!hit || e.status === "rejected") return e;
        changed = true;
        return { ...e, status: "rejected" };
      });
      if (changed) {
        await saveGlossaryEntries(courseKey, nextEntries);
        glossary = nextEntries;
      }
    }
    const sync = await syncDocumentAfterSubtitleChange(key, doc, segId, [{ from: before, to: nextText }]);
    return {
      ok: true,
      subtitles: items,
      corrections: await window.kebanDB.listCorrections(key),
      glossary,
      ...sync,
    };
  }

  async function findSubtitleLines(segmentIds = [], query = "") {
    const info = await getPageInfo();
    if (!info.ok) throw new Error(info.error || "未识别视频");
    const key = videoKey(info);
    const local = await window.kebanDB.getSubtitle(key);
    const items = local?.items?.length ? local.items : subsCache || [];
    const norm = (s) =>
      String(s || "")
        .toLowerCase()
        .replace(/[\s\p{P}\p{S}]/gu, "");
    const nq = norm(query);
    const rawQuery = String(query || "").trim();
    const indices = [];
    for (const sid of segmentIds || []) {
      const idx = window.kebanPipeline.segmentRawIndex(items, sid);
      if (idx >= 0 && !indices.includes(idx)) indices.push(idx);
    }
    const candidates = indices
      .map((index) => ({ index, t: items[index].t, text: items[index].text }))
      .filter((c) => {
        if (!rawQuery) return true;
        if (c.text.includes(rawQuery)) return true;
        return !!nq && norm(c.text).includes(nq);
      });
    return { ok: true, candidates };
  }

  async function editDocTitle(index, title) {
    const info = await getPageInfo();
    if (!info.ok) throw new Error(info.error || "未识别视频");
    const key = videoKey(info);
    const doc = await window.kebanDB.getDocument(key);
    if (!doc?.segments?.[index]) throw new Error("文稿段落不存在");
    const nextTitle = String(title || "").trim();
    if (!nextTitle) throw new Error("段落标题不能为空");
    const segments = doc.segments.map((s, i) => (i === index ? { ...s, title: nextTitle } : s));
    const meta = { ...(doc.meta || {}), manually_edited_title: true };
    await window.kebanDB.updateDocument(key, { segments, meta, locallyEdited: true });
    return { ok: true, segments, manuallyEdited: true };
  }

  async function editDocParagraph(index, title, content) {
    const info = await getPageInfo();
    if (!info.ok) throw new Error(info.error || "未识别视频");
    const key = videoKey(info);
    const doc = await window.kebanDB.getDocument(key);
    if (!doc?.segments?.[index]) throw new Error("文稿段落不存在");
    const nextTitle = String(title || "").trim();
    const nextContent = String(content || "").trim();
    if (!nextTitle) throw new Error("段落标题不能为空");
    if (!nextContent) throw new Error("文稿正文不能为空");
    const segments = doc.segments.map((s, i) => {
      if (i !== index) return s;
      const next = { ...s, title: nextTitle, content: nextContent };
      delete next.body;
      return next;
    });
    const meta = { ...(doc.meta || {}), manually_edited_title: true, manually_edited_body: true };
    await window.kebanDB.updateDocument(key, { segments, meta, locallyEdited: true });
    return { ok: true, segments, manuallyEdited: true };
  }

  async function editDocBody(index, content) {
    const info = await getPageInfo();
    if (!info.ok) throw new Error(info.error || "未识别视频");
    const key = videoKey(info);
    const doc = await window.kebanDB.getDocument(key);
    if (!doc?.segments?.[index]) throw new Error("文稿段落不存在");
    const nextContent = String(content || "").trim();
    if (!nextContent) throw new Error("文稿正文不能为空");
    const segments = doc.segments.map((s, i) => {
      if (i !== index) return s;
      const next = { ...s, content: nextContent };
      delete next.body;
      return next;
    });
    const meta = { ...(doc.meta || {}), manually_edited_body: true };
    await window.kebanDB.updateDocument(key, { segments, meta, locallyEdited: true });
    return { ok: true, segments, manuallyEdited: true };
  }

  async function deleteDocSegment(paragraphId) {
    const info = await getPageInfo();
    if (!info.ok) throw new Error(info.error || "未识别视频");
    const key = videoKey(info);
    const doc = await window.kebanDB.getDocument(key);
    const idx = (doc?.segments || []).findIndex((s) => s.paragraph_id === paragraphId);
    if (idx < 0) throw new Error("文稿段落不存在");
    if (!doc.segments[idx].fallback) throw new Error("只能删除未整理段落");
    if (doc.segments.length <= 1) throw new Error("文稿至少保留一段");
    const segments = doc.segments.filter((_, i) => i !== idx);
    await window.kebanDB.updateDocument(key, { segments, meta: { ...(doc.meta || {}) }, locallyEdited: true });
    await window.kebanDB.markOutlineStale(key);
    return { ok: true, segments };
  }

  async function saveOutlineEdit(nodes) {
    if (!nodes || typeof nodes !== "object" || Array.isArray(nodes)) throw new Error("纲要格式无效");
    const info = await getPageInfo();
    if (!info.ok) throw new Error(info.error || "未识别视频");
    const key = videoKey(info);
    const cur = await window.kebanDB.getAnalysis(key);
    if (!cur?.nodes) throw new Error("当前纲要不存在");
    const meta = { ...(cur.meta || {}), manually_edited: true };
    await window.kebanDB.updateOutline(key, { nodes, meta, fromPublic: false, fromCloud: false });
    return { ok: true, nodes, manuallyEdited: true };
  }

  async function resolveOutlineUnresolved(uid, status = "resolved") {
    const nextStatus = ["pending", "resolved", "dismissed"].includes(status) ? status : "resolved";
    const info = await getPageInfo();
    if (!info.ok) throw new Error(info.error || "未识别视频");
    const key = videoKey(info);
    const cur = await window.kebanDB.getAnalysis(key);
    if (!cur?.nodes) throw new Error("当前纲要不存在");
    const list = Array.isArray(cur.nodes.unresolved) ? cur.nodes.unresolved : [];
    const nodes = {
      ...cur.nodes,
      unresolved: list.map((u, i) => {
        const curUid = u.uid || "u" + String(i + 1).padStart(3, "0");
        const item = u.uid ? u : { ...u, uid: curUid };
        return curUid === uid ? { ...item, status: nextStatus } : item;
      }),
    };
    await window.kebanDB.updateOutline(key, { nodes });
    return { ok: true, nodes };
  }

  async function updateSubtitleSuspect(id, status) {
    const info = await getPageInfo();
    if (!info.ok) throw new Error(info.error || "未识别视频");
    const key = videoKey(info);
    const sub = await window.kebanDB.getSubtitle(key);
    if (!sub) throw new Error("字幕不存在");
    const suspects = (sub.suspects || []).map((s) =>
      s.id === id ? { ...s, status: status === "missing" ? "missing" : "ok" } : s,
    );
    let qualityStatus = "ready";
    if (suspects.some((s) => s.status === "missing")) qualityStatus = "need_retranscribe";
    else if (suspects.length && suspects.every((s) => s.status === "ok" || s.status === "missing"))
      qualityStatus = "confirmed_ok";
    else if (suspects.some((s) => s.status !== "ok")) qualityStatus = "suspect";
    await window.kebanDB.updateSubtitleMeta(key, { suspects, qualityStatus });
    return { ok: true, qualityStatus, suspects };
  }

  async function ignoreDocStale() {
    const info = await getPageInfo();
    if (!info.ok) throw new Error(info.error || "未识别视频");
    const key = videoKey(info);
    const sub = await window.kebanDB.getSubtitle(key);
    if (!sub?.version) throw new Error("字幕版本不存在");
    await window.kebanDB.ignoreDocumentStale(key, sub.version);
    return { ok: true };
  }

  async function resolveUnresolved(uid, status = "dismissed") {
    const nextStatus = ["resolved", "dismissed", "pending"].includes(status) ? status : "dismissed";
    const info = await getPageInfo();
    if (!info.ok) throw new Error(info.error || "未识别视频");
    const key = videoKey(info);
    const doc = await window.kebanDB.getDocument(key);
    if (!doc) throw new Error("文稿不存在");
    const list = withUnresolvedUids(doc.meta?.unresolved_items || []).map((u) =>
      u.uid === uid ? { ...u, status: nextStatus } : u,
    );
    const meta = { ...(doc.meta || {}), unresolved_items: list };
    await window.kebanDB.updateDocumentMeta(key, meta);
    return { ok: true, unresolved: list };
  }

  // ---------- 视频画面字幕叠加层（ADR 0017）：上一句 / 当前句 / 下一句 ----------
  const VIDEO_SUBS_KEY = "keban_video_subs";
  let overlayOn = true;
  let overlayItems = [];
  let overlayKey = null;
  let overlayHost = null;
  let overlayEls = null;
  let overlayTimer = null;

  // 只看真正的视频路由（路径 + 分 P / 课堂 ep），B 站改 tracking 参数（replaceState）不算换集
  function overlayRouteSig() {
    const q = new URLSearchParams(location.search);
    return `${location.pathname}|${q.get("p") || ""}|${q.get("ep") || q.get("ep_id") || ""}`;
  }
  let overlayRoute = overlayRouteSig();

  function pickOverlayVideo() {
    const vids = [...document.querySelectorAll("video")];
    let best = null;
    let bestArea = 0;
    for (const v of vids) {
      const r = v.getBoundingClientRect();
      const area = r.width * r.height;
      if (area > bestArea) {
        best = v;
        bestArea = area;
      }
    }
    return best;
  }

  function setOverlayText(node, text) {
    if (node.textContent !== text) node.textContent = text;
  }

  function ensureOverlayHost() {
    if (overlayHost) return;
    overlayHost = document.createElement("div");
    overlayHost.id = "keban-video-subs";
    const shadow = overlayHost.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <style>
        :host { position: fixed; z-index: 2147483000; pointer-events: none; display: none; }
        .wrap { position: absolute; left: 0; right: 0; bottom: 52px; display: flex; flex-direction: column; align-items: center; gap: 3px; text-align: center; font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; }
        .line { max-width: 88%; min-height: 1.45em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: rgba(255, 255, 255, 0.62); font-size: 13px; line-height: 1.45; font-weight: 400; text-shadow: 0 1px 2px rgba(0, 0, 0, 0.85); }
        .line:empty { visibility: hidden; }
        .cur { max-width: 88%; min-height: 1.45em; color: #fff; font-size: 16px; line-height: 1.45; font-weight: 600; background: rgba(0, 0, 0, 0.34); padding: 2px 12px; border-radius: 6px; text-shadow: 0 1px 3px rgba(0, 0, 0, 0.9), 0 0 6px rgba(0, 0, 0, 0.6); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
        .cur:empty { visibility: hidden; }
      </style>
      <div class="wrap">
        <div class="line" id="prev"></div>
        <div class="cur" id="cur"></div>
        <div class="line" id="next"></div>
      </div>`;
    overlayEls = {
      prev: shadow.getElementById("prev"),
      cur: shadow.getElementById("cur"),
      next: shadow.getElementById("next"),
    };
  }

  function hideOverlay() {
    if (overlayHost) overlayHost.style.display = "none";
  }

  function scheduleOverlayTick() {
    if (overlayTimer) return;
    overlayTimer = setTimeout(() => {
      overlayTimer = null;
      overlayTick();
    }, 60);
  }

  function overlayTick() {
    if (!overlayOn || !overlayItems.length) {
      hideOverlay();
      return;
    }
    const route = overlayRouteSig();
    if (route !== overlayRoute) {
      overlayRoute = route;
      overlayItems = [];
      hideOverlay();
      return;
    }
    const video = pickOverlayVideo();
    if (!video) {
      hideOverlay();
      scheduleOverlayTick();
      return;
    }
    const rect = video.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) {
      hideOverlay();
      scheduleOverlayTick();
      return;
    }
    const t = video.currentTime;
    const items = overlayItems;
    let idx = -1;
    for (let i = 0; i < items.length; i++) {
      if (items[i].t <= t) idx = i;
      else break;
    }
    // 片头（还没到第一句）不显示任何字幕，包括下一句预览
    if (idx < 0) {
      hideOverlay();
      scheduleOverlayTick();
      return;
    }
    const cur = items[idx];
    const next = idx + 1 < items.length ? items[idx + 1] : null;
    const prev = idx > 0 ? items[idx - 1] : null;
    // 当前句与时间绑定：有 end 用 end，没 end 用下一句开始时间；空档（超过结束 0.4s）不显示
    const curEnd = cur.end != null ? cur.end : next ? next.t : null;
    if (curEnd != null && t > curEnd + 0.4) {
      hideOverlay();
      scheduleOverlayTick();
      return;
    }
    ensureOverlayHost();
    const fullscreenEl = document.fullscreenElement;
    const parent = fullscreenEl && fullscreenEl.contains(video) ? fullscreenEl : document.documentElement;
    if (overlayHost.parentElement !== parent) parent.appendChild(overlayHost);
    overlayHost.style.display = "block";
    overlayHost.style.left = `${rect.left}px`;
    overlayHost.style.top = `${rect.top}px`;
    overlayHost.style.width = `${rect.width}px`;
    overlayHost.style.height = `${rect.height}px`;
    setOverlayText(overlayEls.prev, prev ? prev.text : "");
    setOverlayText(overlayEls.cur, cur.text);
    setOverlayText(overlayEls.next, next ? next.text : "");
    scheduleOverlayTick();
  }

  function updateOverlayLoop() {
    if (overlayOn && overlayItems.length) scheduleOverlayTick();
    else hideOverlay();
  }

  function setOverlayItems(items, key) {
    overlayItems = Array.isArray(items)
      ? items
          .filter((i) => i && typeof i.text === "string" && Number.isFinite(Number(i.t)))
          .map((i) => {
            const t = Number(i.t);
            const end = i.end != null && Number.isFinite(Number(i.end)) && Number(i.end) > t ? Number(i.end) : null;
            return { t, text: i.text, end };
          })
      : [];
    overlayKey = key || null;
    overlayRoute = overlayRouteSig();
    updateOverlayLoop();
  }

  chrome.storage.local
    .get(VIDEO_SUBS_KEY)
    .then((cfg) => {
      overlayOn = cfg.keban_video_subs !== false;
      updateOverlayLoop();
    })
    .catch(() => {});

  // ---------- 消息处理（仅处理 background 定向转发的消息，含 _fromBg 标记） ----------
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg._fromBg) return;
    (async () => {
      switch (msg?.type) {
        case "KEBAN_PING":
          return sendResponse({ ok: true });
        case "GET_PAGE_INFO": {
          const info = await getPageInfo();
          if (info?.ok) info.pageToken = PAGE_TOKEN;
          return sendResponse(info);
        }
        case "GET_LOCAL_CONTENTS": {
          if (!window.kebanDB) return sendResponse({ ok: false, error: "本地数据库不可用" });
          const videos = await window.kebanDB.listLatest();
          const progress = await window.kebanDB.listProgress();
          return sendResponse({ ok: true, videos, progress });
        }
        case "GET_SYNC_STATUS": {
          if (!window.kebanDB) return sendResponse({ ok: false, error: "本地数据库不可用" });
          return sendResponse({ ok: true, ...(await computeSyncStatus()) });
        }
        case "GET_STUDY_STATE": {
          if (!window.kebanDB) return sendResponse({ ok: false, error: "本地数据库不可用" });
          const info = await getPageInfo();
          if (!info.ok) return sendResponse(info);
          if (pendingStudySave) await pendingStudySave.catch(() => {});
          const key = videoKey(info);
          const st = await window.kebanDB.getEpisodeStatus(key);
          if (st.confirmed) {
            await saveCourseMetaFor(info);
            return sendResponse({ ok: true, confirmed: true, key });
          }
          // 未确认：已登录且自动同步开启时只探私人云端；有内容视为已确认（ADR 0016）
          if (window.kebanCloud && (await autoSyncEnabled())) {
            const { keban_token } = await chrome.storage.local.get("keban_token");
            if (keban_token) {
              const priv = await window.kebanCloud.cloudApi(
                "GET",
                `/keban/videos/${info.bvid}/${info.cid}`,
                null,
                true,
              );
              const contents = priv?.ok && priv.status === 200 ? priv.data?.contents : null;
              const hasAny =
                contents &&
                ITEM_TYPES.some((t) => contents[t] && window.kebanSync.cloudPayload(t, contents[t].content));
              if (hasAny) {
                await saveCourseMetaFor(info, { study: true });
                return sendResponse({ ok: true, confirmed: true, key, fromPrivateCloud: true });
              }
            }
          }
          return sendResponse({ ok: true, confirmed: false, key });
        }
        case "CONFIRM_STUDY": {
          if (!window.kebanDB) return sendResponse({ ok: false, error: "本地数据库不可用" });
          const info = await getPageInfo();
          if (!info.ok) return sendResponse(info);
          await saveCourseMetaFor(info, { study: true });
          return sendResponse({ ok: true });
        }
        case "STUDY_FROM_ACTION": {
          if (!window.kebanDB) return sendResponse({ ok: false, error: "本地数据库不可用" });
          await studyFromAction();
          return sendResponse({ ok: true });
        }
        case "GET_NOTES": {
          if (!window.kebanDB) return sendResponse({ ok: false, error: "本地数据库不可用" });
          const info = await getPageInfo();
          if (!info.ok) return sendResponse(info);
          return sendResponse({ ok: true, notes: await window.kebanDB.listNotes(videoKey(info)) });
        }
        case "SAVE_NOTE": {
          if (!window.kebanDB) return sendResponse({ ok: false, error: "本地数据库不可用" });
          const info = await getPageInfo();
          if (!info.ok) return sendResponse(info);
          const key = videoKey(info);
          const saved = await window.kebanDB.saveNote({ ...(msg.note || {}), videoKey: key });
          return sendResponse({ ok: true, notes: await window.kebanDB.listNotes(key), id: saved?.id ?? null });
        }
        case "UPDATE_NOTE": {
          if (!window.kebanDB) return sendResponse({ ok: false, error: "本地数据库不可用" });
          const info = await getPageInfo();
          if (!info.ok) return sendResponse(info);
          await window.kebanDB.updateNote(msg.id, msg.patch || {});
          return sendResponse({ ok: true, notes: await window.kebanDB.listNotes(videoKey(info)) });
        }
        case "DELETE_NOTE": {
          if (!window.kebanDB) return sendResponse({ ok: false, error: "本地数据库不可用" });
          const info = await getPageInfo();
          if (!info.ok) return sendResponse(info);
          await window.kebanDB.deleteNote(msg.id);
          return sendResponse({ ok: true, notes: await window.kebanDB.listNotes(videoKey(info)) });
        }
        case "PAUSE_VIDEO": {
          const v = document.querySelector("video");
          if (v && !v.paused) v.pause();
          return sendResponse({ ok: true });
        }
        case "TOGGLE_PLAY": {
          const v = document.querySelector("video");
          if (!v) return sendResponse({ ok: false, error: "未找到播放器" });
          if (v.paused) await v.play().catch(() => {});
          else v.pause();
          return sendResponse({ ok: true, playing: !v.paused });
        }
        case "SET_PLAY_RATE": {
          const v = document.querySelector("video");
          if (!v) return sendResponse({ ok: false, error: "未找到播放器" });
          const rate = Number(msg.rate) || 1;
          v.playbackRate = rate;
          return sendResponse({ ok: true, rate: v.playbackRate });
        }
        case "TAKE_SHOT": {
          if (!window.kebanDB) return sendResponse({ ok: false, error: "本地数据库不可用" });
          const info = await getPageInfo();
          if (!info.ok) return sendResponse(info);
          const v = pickOverlayVideo() || document.querySelector("video");
          if (!v || !v.videoWidth) return sendResponse({ ok: false, error: "画面尚未就绪" });
          try {
            const scale = Math.min(1, 960 / v.videoWidth);
            const w = Math.round(v.videoWidth * scale);
            const h = Math.round(v.videoHeight * scale);
            const canvas = document.createElement("canvas");
            canvas.width = w;
            canvas.height = h;
            canvas.getContext("2d").drawImage(v, 0, 0, w, h);
            const image = canvas.toDataURL("image/jpeg", 0.72);
            const key = videoKey(info);
            const time = Number(v.currentTime) || 0;
            let paragraphId = null;
            let paragraphTitle = null;
            const doc = await window.kebanDB.getDocument(key);
            const seg = (doc?.segments || []).find((s) => time >= s.start && time < s.end);
            if (seg) {
              paragraphId = seg.paragraph_id || null;
              paragraphTitle = seg.title || null;
            }
            await window.kebanDB.saveShot({
              videoKey: key,
              time,
              paragraphId,
              paragraphTitle,
              image,
              width: w,
              height: h,
            });
            return sendResponse({ ok: true, shots: await window.kebanDB.listShots(key) });
          } catch (e) {
            return sendResponse({ ok: false, error: "截屏失败：" + (e?.message || e) });
          }
        }
        case "GET_SHOTS": {
          if (!window.kebanDB) return sendResponse({ ok: false, error: "本地数据库不可用" });
          const info = await getPageInfo();
          if (!info.ok) return sendResponse(info);
          return sendResponse({ ok: true, shots: await window.kebanDB.listShots(videoKey(info)) });
        }
        case "DELETE_SHOT": {
          if (!window.kebanDB) return sendResponse({ ok: false, error: "本地数据库不可用" });
          const info = await getPageInfo();
          if (!info.ok) return sendResponse(info);
          await window.kebanDB.deleteShot(msg.id);
          return sendResponse({ ok: true, shots: await window.kebanDB.listShots(videoKey(info)) });
        }
        case "CLEAR_LOCAL_CONTENT": {
          if (!window.kebanDB) return sendResponse({ ok: false, error: "本地数据库不可用" });
          await window.kebanDB.clearAll();
          subsCache = null;
          return sendResponse({ ok: true });
        }
        case "SYNC_KEYS": {
          try {
            return sendResponse(await syncKeys(msg.keys || [], { reportSeries: msg.reportSeries !== false }));
          } catch (e) {
            return sendResponse({ ok: false, error: e.message });
          }
        }
        case "GET_PROGRESS": {
          if (!window.kebanDB) return sendResponse({ ok: false, error: "本地数据库不可用" });
          const progress = await window.kebanDB.getProgress(`${msg.bvid}:${msg.cid}`);
          return sendResponse({ ok: true, progress });
        }
        case "SAVE_PROGRESS": {
          if (!window.kebanDB) return sendResponse({ ok: false, error: "本地数据库不可用" });
          await window.kebanDB.saveProgress(`${msg.bvid}:${msg.cid}`, {
            paragraph_id: msg.paragraph_id,
            offset_ratio: msg.offset_ratio,
            at: msg.at,
          });
          return sendResponse({ ok: true });
        }
        case "GET_PLAYER_STATE":
          return sendResponse(getPlayerState());
        case "SEEK_TO":
          return sendResponse(seekTo(msg.time));
        case "GET_SUBTITLES": {
          const info = await getPageInfo();
          if (!info.ok) return sendResponse(info);
          try {
            const key = videoKey(info);
            if (overlayKey !== key) setOverlayItems([], key);
            const local = window.kebanDB && (await window.kebanDB.getSubtitle(key));
            if (local && local.items.length) {
              subsCache = local.items;
              setOverlayItems(local.items, key);
              if (window.kebanDB) await window.kebanDB.backfillTitle(key, info.part);
              return sendResponse({
                ok: true,
                subtitles: local.items,
                source: local.source,
                fromCache: true,
                qualityStatus: local.qualityStatus || "ready",
                suspects: local.suspects || [],
              });
            }
            // 三级链第 2、3 级：云端私人 → 云端公开
            if (window.kebanCloud) {
              const cloud = await window.kebanCloud.fetchCloudContents(info.bvid, info.cid, ["subtitle"], {
                includePrivate: await autoSyncEnabled(),
              });
              const sub = cloud?.ok && cloud.contents.subtitle;
              const items = (sub?.content && sub.content.items) || [];
              if (items.length) {
                let saved = items;
                if (window.kebanDB) {
                  saved = await window.kebanDB.saveSubtitle(
                    key,
                    sub.content.source || "platform_ai",
                    items,
                    !!cloud.fromPublic,
                    info.part,
                    !cloud.fromPublic,
                    {
                      qualityStatus: "ready",
                      suspects: [],
                      version: sub.version,
                    },
                  );
                  if (!cloud.fromPublic) await confirmCloudItem(key, "subtitle", sub.version, sub.content);
                  await saveCourseMetaFor(info);
                }
                subsCache = saved;
                setOverlayItems(saved, key);
                return sendResponse({
                  ok: true,
                  subtitles: saved,
                  source: sub.content.source || "cloud",
                  fromCloud: true,
                  fromPublic: !!cloud.fromPublic,
                  qualityStatus: "ready",
                  suspects: [],
                });
              }
            }
            // 兜底：B 站平台字幕
            const r = await getSubtitles(info);
            if (r.ok && r.subtitles.length) {
              const suspects = window.kebanPipeline.detectMissingIntervals(r.subtitles);
              const qualityStatus = suspects.length ? "suspect" : "ready";
              let saved = r.subtitles;
              if (window.kebanDB) {
                saved = await window.kebanDB.saveSubtitle(key, r.source, r.subtitles, false, info.part, false, {
                  qualityStatus,
                  suspects,
                });
              }
              subsCache = saved;
              setOverlayItems(saved, key);
              await saveCourseMetaFor(info);
              return sendResponse({ ...r, subtitles: saved, qualityStatus, suspects });
            }
            setOverlayItems([], key);
            return sendResponse(r);
          } catch (e) {
            return sendResponse({ ok: false, error: "字幕获取异常: " + e.message });
          }
        }
        case "GET_DOCUMENT": {
          const info = await getPageInfo();
          if (!info.ok) return sendResponse(info);
          const key = videoKey(info);
          const doc = window.kebanDB && (await window.kebanDB.getDocument(key));
          if (doc && doc.segments && doc.segments.length) {
            if (window.kebanDB) await window.kebanDB.backfillTitle(key, info.part);
            const sub = window.kebanDB && (await window.kebanDB.getSubtitle(key));
            const prev = window.kebanDB && (await window.kebanDB.getPrevious(key));
            const curOutline = window.kebanDB && (await window.kebanDB.getAnalysis(key));
            const curHasOutline = !!(curOutline?.nodes && !Array.isArray(curOutline.nodes));
            const prevHasOutline = !!(prev && prev.outline);
            return sendResponse({
              ok: true,
              segments: doc.segments,
              fromPublic: !!doc.fromPublic,
              stale: doc.status === "stale",
              staleIgnored:
                doc.status === "stale" && doc.staleIgnoredVersion != null && doc.staleIgnoredVersion === sub?.version,
              basedOnUnconfirmed: !!doc.meta?.based_on_unconfirmed_subtitle,
              manuallyEdited:
                !!doc.locallyEdited ||
                (!doc.fromPublic &&
                  !!(doc.meta?.manually_edited || doc.meta?.manually_edited_title || doc.meta?.manually_edited_body)),
              corrections: await window.kebanDB.listCorrections(key),
              unresolved: withUnresolvedUids(doc.meta?.unresolved_items || []),
              hasPrevious: !!(prev && prev.document && (prevHasOutline || !curHasOutline)),
            });
          }
          if (window.kebanCloud) {
            const cloud = await window.kebanCloud.fetchCloudContents(info.bvid, info.cid, ["document"], {
              includePrivate: await autoSyncEnabled(),
            });
            const d = cloud?.ok && cloud.contents.document;
            const segments = (d?.content && d.content.segments) || [];
            if (segments.length) {
              const meta = { ...((d.content && d.content.meta) || {}) };
              if (cloud.fromPublic) {
                delete meta.manually_edited;
                delete meta.manually_edited_title;
                delete meta.manually_edited_body;
              }
              if (window.kebanDB) {
                await window.kebanDB.saveDocument(
                  key,
                  segments,
                  meta,
                  !!cloud.fromPublic,
                  info.part,
                  !cloud.fromPublic,
                  { version: d.version },
                );
                if (!cloud.fromPublic) await confirmCloudItem(key, "document", d.version, d.content);
                await saveCourseMetaFor(info);
              }
              return sendResponse({
                ok: true,
                segments,
                fromPublic: !!cloud.fromPublic,
                basedOnUnconfirmed: !!meta.based_on_unconfirmed_subtitle,
                manuallyEdited: !!(meta.manually_edited || meta.manually_edited_title || meta.manually_edited_body),
                corrections: [],
                unresolved: withUnresolvedUids(meta.unresolved_items || []),
                hasPrevious: false,
              });
            }
          }
          return sendResponse({ ok: true, segments: null, corrections: [], unresolved: [], hasPrevious: false });
        }
        case "GET_OUTLINE": {
          const info = await getPageInfo();
          if (!info.ok) return sendResponse(info);
          const key = videoKey(info);
          const a = window.kebanDB && (await window.kebanDB.getAnalysis(key));
          if (a && a.nodes && !Array.isArray(a.nodes)) {
            if (window.kebanDB) await window.kebanDB.backfillTitle(key, info.part);
            const prev = window.kebanDB && (await window.kebanDB.getPrevious(key));
            return sendResponse({
              ok: true,
              nodes: a.nodes,
              fromPublic: !!a.fromPublic,
              stale: a.status === "stale",
              manuallyEdited: !!(a.meta && a.meta.manually_edited),
              hasPrevious: !!(prev && prev.outline),
            });
          }
          if (window.kebanCloud) {
            const cloud = await window.kebanCloud.fetchCloudContents(info.bvid, info.cid, ["outline"], {
              includePrivate: await autoSyncEnabled(),
            });
            const o = cloud?.ok && cloud.contents.outline;
            const nodes = normalizeOutlineContent(o?.content);
            if (nodes && !Array.isArray(nodes)) {
              if (window.kebanDB) {
                await window.kebanDB.saveAnalysis(
                  key,
                  nodes,
                  !!cloud.fromPublic,
                  info.part,
                  !cloud.fromPublic,
                  null,
                  o.version,
                );
                if (!cloud.fromPublic) await confirmCloudItem(key, "outline", o.version, o.content);
                await saveCourseMetaFor(info);
              }
              return sendResponse({
                ok: true,
                nodes,
                fromPublic: !!cloud.fromPublic,
                manuallyEdited: false,
                hasPrevious: false,
              });
            }
          }
          return sendResponse({ ok: true, nodes: null, hasPrevious: false });
        }
        case "START_GENERATION": {
          if (!window.kebanDB) return sendResponse({ ok: false, error: "本地数据库不可用" });
          const info = await getPageInfo();
          if (!info.ok) return sendResponse(info);
          const key = videoKey(info);
          try {
            const mode = ["document", "outline", "repair"].includes(msg.mode) ? msg.mode : "document";
            if (mode !== "outline" && mode !== "repair") {
              const sub = await loadSubtitleForGeneration(info);
              if (!sub?.items?.length) return sendResponse({ ok: false, error: "无字幕，无法生成" });
              if (!sub.record) {
                await window.kebanDB.saveSubtitle(
                  key,
                  sub.source || "platform_ai",
                  sub.items,
                  false,
                  info.part,
                  false,
                  {
                    qualityStatus: "ready",
                    suspects: [],
                  },
                );
              }
            }
            const bundle = courseBundle(info);
            const payload = {
              videoKey: key,
              mode,
              paragraphId: msg.paragraphId || null,
              snapshot: msg.snapshot !== false,
              info: {
                bvid: info.bvid,
                cid: info.cid,
                title: info.title || null,
                part: info.part || info.title || null,
                seriesId: info.seriesId || null,
                episodes: info.episodes || [],
              },
              course: bundle.course,
              episodes: bundle.episodes,
            };
            const r = await chrome.runtime.sendMessage({ type: "KEBAN_GEN_START", payload });
            return sendResponse(r || { ok: false, error: "后台不可用" });
          } catch (e) {
            return sendResponse({ ok: false, error: e?.message || String(e) });
          }
        }
        case "GET_JOB": {
          if (!window.kebanDB) return sendResponse({ ok: false, error: "本地数据库不可用" });
          const info = await getPageInfo();
          if (!info.ok) return sendResponse(info);
          return sendResponse({ ok: true, job: await window.kebanDB.getJob(videoKey(info)) });
        }
        case "KEBAN_GEN_DONE": {
          window.dispatchEvent(new CustomEvent("keban:saved", { detail: msg.videoKey }));
          return sendResponse({ ok: true });
        }
        case "RESTORE_PREVIOUS": {
          const info = await getPageInfo();
          if (!info.ok) return sendResponse(info);
          const snap = await window.kebanDB.restorePrevious(videoKey(info));
          if (!snap) return sendResponse({ ok: false, error: "没有可恢复的上一版" });
          subsCache = null;
          return sendResponse({ ok: true });
        }
        case "CHECK_CLOUD_UPDATE": {
          const info = await getPageInfo();
          if (!info.ok) return sendResponse(info);
          if (!window.kebanCloud || !window.kebanDB) return sendResponse({ ok: false });
          if (!(await autoSyncEnabled()))
            return sendResponse({ ok: true, disabled: true, updateTypes: [], conflictTypes: [] });
          const key = videoKey(info);
          const snap = await fetchCloudSnapshot(info.bvid, info.cid);
          if (!snap.ok) return sendResponse({ ok: false, status: snap.status });
          const payloads = await localItemPayloads(key);
          const states = await window.kebanDB.getVideoSyncStates(key);
          const updateTypes = [];
          const conflictTypes = [];
          const conflictInfo = {};
          let hasUpload = false;
          for (const type of ITEM_TYPES) {
            const localPayload = payloads[type];
            const cloud = snap.contents[type] || null;
            const localHash = localPayload ? await window.kebanSync.hashContent(localPayload) : null;
            const st = states[type] || {};
            const action = window.kebanSync.decide({
              localHash,
              baseVersion: st.base_version || 0,
              baseHash: st.base_hash || null,
              cloudVersion: cloud?.version || 0,
              cloudHash: cloud?.hash || null,
            });
            if (action === "in_sync") {
              if (st.status === "failed" || st.status === "conflict") {
                await markItemSynced(key, type, { baseVersion: cloud.version, hash: localHash });
              }
            } else if (action === "upload") {
              if (st.status === "conflict") await clearItemConflict(key, type);
              await addDirty(key);
              hasUpload = true;
            } else if (action === "confirm") {
              await markItemSynced(key, type, { baseVersion: cloud.version, hash: localHash });
            } else if (action === "download") {
              if (st.status === "conflict") await clearItemConflict(key, type);
              updateTypes.push(type);
            } else if (action === "conflict") {
              await markItemConflict(key, type, {
                cloudVersion: cloud.version,
                cloudHash: cloud.hash,
                localHash,
                cloudUpdatedAt: cloud.updated_at || null,
              });
              conflictTypes.push(type);
              conflictInfo[type] = { cloud_version: cloud.version, cloud_updated_at: cloud.updated_at || null };
            }
          }
          if (hasUpload) scheduleAutoSync(500);
          return sendResponse({ ok: true, updateTypes, conflictTypes, conflictInfo });
        }
        case "APPLY_CLOUD_UPDATE": {
          const info = await getPageInfo();
          if (!info.ok) return sendResponse(info);
          return sendResponse(await applyCloudTypes(info, Array.isArray(msg.types) ? msg.types : null));
        }
        case "RESOLVE_CONFLICT": {
          const info = await getPageInfo();
          if (!info.ok) return sendResponse(info);
          try {
            return sendResponse(await resolveConflict(info, msg.choice));
          } catch (e) {
            return sendResponse({ ok: false, error: e.message });
          }
        }
        case "CONFIRM_CORRECTION": {
          try {
            return sendResponse(await confirmCorrection(msg.id));
          } catch (e) {
            return sendResponse({ ok: false, error: e.message });
          }
        }
        case "REJECT_CORRECTION": {
          try {
            return sendResponse(await rejectCorrection(msg.id));
          } catch (e) {
            return sendResponse({ ok: false, error: e.message });
          }
        }
        case "RESOLVE_UNRESOLVED": {
          try {
            return sendResponse(await resolveUnresolved(msg.uid, msg.status));
          } catch (e) {
            return sendResponse({ ok: false, error: e.message });
          }
        }
        case "IGNORE_DOC_STALE": {
          try {
            return sendResponse(await ignoreDocStale());
          } catch (e) {
            return sendResponse({ ok: false, error: e.message });
          }
        }
        case "EDIT_SUBTITLE_LINE": {
          try {
            return sendResponse(await editSubtitleLine(msg.index, msg.text));
          } catch (e) {
            return sendResponse({ ok: false, error: e.message });
          }
        }
        case "DELETE_SUBTITLE_LINE": {
          try {
            return sendResponse(await deleteSubtitleLine(msg.index));
          } catch (e) {
            return sendResponse({ ok: false, error: e.message });
          }
        }
        case "FIND_SUBTITLE_LINES": {
          try {
            return sendResponse(await findSubtitleLines(msg.segmentIds, msg.query));
          } catch (e) {
            return sendResponse({ ok: false, error: e.message });
          }
        }
        case "DELETE_DOC_SEGMENT": {
          try {
            return sendResponse(await deleteDocSegment(msg.paragraphId));
          } catch (e) {
            return sendResponse({ ok: false, error: e.message });
          }
        }
        case "EDIT_DOC_TITLE": {
          try {
            return sendResponse(await editDocTitle(msg.index, msg.title));
          } catch (e) {
            return sendResponse({ ok: false, error: e.message });
          }
        }
        case "EDIT_DOC": {
          try {
            return sendResponse(await editDocParagraph(msg.index, msg.title, msg.content));
          } catch (e) {
            return sendResponse({ ok: false, error: e.message });
          }
        }
        case "EDIT_DOC_BODY": {
          try {
            return sendResponse(await editDocBody(msg.index, msg.content));
          } catch (e) {
            return sendResponse({ ok: false, error: e.message });
          }
        }
        case "SAVE_OUTLINE": {
          try {
            return sendResponse(await saveOutlineEdit(msg.nodes));
          } catch (e) {
            return sendResponse({ ok: false, error: e.message });
          }
        }
        case "RESOLVE_OUTLINE_UNRESOLVED": {
          try {
            return sendResponse(await resolveOutlineUnresolved(msg.uid, msg.status));
          } catch (e) {
            return sendResponse({ ok: false, error: e.message });
          }
        }
        case "GET_GLOSSARY": {
          try {
            const info = await getPageInfo();
            if (!info.ok) return sendResponse(info);
            const { courseKey, entries } = await ensureCourseGlossary(info);
            return sendResponse({ ok: true, courseKey, entries });
          } catch (e) {
            return sendResponse({ ok: false, error: e.message });
          }
        }
        case "CONFIRM_GLOSSARY_TERM":
        case "DELETE_GLOSSARY_TERM": {
          try {
            const info = await getPageInfo();
            if (!info.ok) return sendResponse(info);
            const { courseKey, entries } = await ensureCourseGlossary(info);
            const next =
              msg.type === "CONFIRM_GLOSSARY_TERM"
                ? entries.map((e) => (e.id === msg.id ? { ...e, status: "confirmed" } : e))
                : entries.filter((e) => e.id !== msg.id);
            await saveGlossaryEntries(courseKey, next);
            return sendResponse({ ok: true, entries: next });
          } catch (e) {
            return sendResponse({ ok: false, error: e.message });
          }
        }
        case "SAVE_GLOSSARY_TERM": {
          try {
            return sendResponse(await saveGlossaryTerm(msg.id, msg.term, msg.explanation, msg.aliases));
          } catch (e) {
            return sendResponse({ ok: false, error: e.message });
          }
        }
        case "REFRESH_GLOSSARY": {
          try {
            const info = await getPageInfo();
            if (!info.ok) return sendResponse(info);
            return sendResponse(await refreshPublicGlossary(info));
          } catch (e) {
            return sendResponse({ ok: false, error: e.message });
          }
        }
        case "UPDATE_SUBTITLE_SUSPECT": {
          try {
            return sendResponse(await updateSubtitleSuspect(msg.id, msg.status));
          } catch (e) {
            return sendResponse({ ok: false, error: e.message });
          }
        }
        case "DOWNLOAD_VIDEO": {
          const info = await getPageInfo();
          if (!info.ok) return sendResponse(info);
          try {
            const results = await downloadVideoFlow();
            return sendResponse({ ok: true, results });
          } catch (e) {
            return sendResponse({ ok: false, error: "下载失败: " + e.message });
          }
        }
        case "PARSE_SUBTITLE": {
          try {
            const items = window.kebanPipeline.parseSubtitleText(msg.content || "");
            return sendResponse({ ok: true, items });
          } catch (e) {
            return sendResponse({ ok: false, error: "字幕解析失败: " + e.message });
          }
        }
        case "UPLOAD_SUBTITLE": {
          const info = await getPageInfo();
          if (!info.ok) return sendResponse(info);
          try {
            const parsed = window.kebanPipeline.parseSubtitleText(msg.content || "");
            if (!parsed.length) return sendResponse({ ok: false, error: "字幕解析失败，请检查 SRT/VTT 格式" });
            const key = videoKey(info);
            let items = parsed;
            if (window.kebanDB) {
              items = await window.kebanDB.saveSubtitle(key, "user_upload", parsed, false, info.part, false, {
                qualityStatus: "ready",
                suspects: [],
              });
              await window.kebanDB.clearCorrections(key);
              const doc = await window.kebanDB.getDocument(key);
              if (doc) {
                const meta = { ...(doc.meta || {}), unresolved_items: [], corrections_applied: [] };
                await window.kebanDB.updateDocumentMeta(key, meta);
                await window.kebanDB.markDocumentStale(key);
              }
              const outline = await window.kebanDB.getAnalysis(key);
              if (outline) await window.kebanDB.markOutlineStale(key);
              await saveCourseMetaFor(info, { study: true });
            }
            subsCache = items;
            setOverlayItems(items, key);
            return sendResponse({
              ok: true,
              subtitles: items,
              source: "user_upload",
              qualityStatus: "ready",
              suspects: [],
            });
          } catch (e) {
            return sendResponse({ ok: false, error: "字幕上传失败: " + e.message });
          }
        }
        default:
          return sendResponse({ ok: false, error: "unknown: " + msg?.type });
      }
    })().catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  });

  // ---------- 同步引擎（ADR 0014）：共同基准版本 + 按资料独立条件更新 ----------
  const AUTO_SYNC_KEY = "keban_auto_sync"; // false = 关闭（默认开启）
  const DIRTY_KEY = "keban_dirty"; // 待检查同步的 videoKey 队列（待同步项由基准哈希判断）
  const SYNCED_USERS_KEY = "keban_synced_users"; // 已完成首次全量补传的账号
  const SYNCED_USER_KEY = "keban_synced_user"; // 旧版单账号标记（兼容迁移）
  const ITEM_TYPES = window.kebanSync.TYPES;
  let autoSyncRunning = false;
  let autoSyncTimer = null;

  async function autoSyncEnabled() {
    if (!contextAlive()) return false;
    try {
      const { [AUTO_SYNC_KEY]: v } = await chrome.storage.local.get(AUTO_SYNC_KEY);
      return v !== false;
    } catch (e) {
      if (ignoreInvalidated(e)) return false;
      throw e;
    }
  }

  function itemKey(videoKey, type) {
    return `${videoKey}:${type}`;
  }

  async function addDirty(videoKey) {
    if (!contextAlive()) return;
    try {
      const { [DIRTY_KEY]: dirty = [] } = await chrome.storage.local.get(DIRTY_KEY);
      if (!dirty.includes(videoKey)) await chrome.storage.local.set({ [DIRTY_KEY]: [...dirty, videoKey] });
    } catch (e) {
      if (!ignoreInvalidated(e)) throw e;
    }
  }

  async function removeDirty(videoKey) {
    if (!contextAlive()) return;
    try {
      const { [DIRTY_KEY]: dirty = [] } = await chrome.storage.local.get(DIRTY_KEY);
      if (dirty.includes(videoKey))
        await chrome.storage.local.set({ [DIRTY_KEY]: dirty.filter((k) => k !== videoKey) });
    } catch (e) {
      if (!ignoreInvalidated(e)) throw e;
    }
  }

  function scheduleAutoSync(delay = 2500) {
    clearTimeout(autoSyncTimer);
    autoSyncTimer = setTimeout(() => {
      if (!contextAlive()) return;
      flushAutoSync().catch(() => {});
    }, delay);
  }

  async function localItemPayloads(videoKey) {
    const [sub, doc, ana] = await Promise.all([
      window.kebanDB.getSubtitle(videoKey),
      window.kebanDB.getDocument(videoKey),
      window.kebanDB.getAnalysis(videoKey),
    ]);
    return {
      subtitle: window.kebanSync.localPayload("subtitle", sub),
      document: window.kebanSync.localPayload("document", doc),
      outline: window.kebanSync.localPayload("outline", ana),
    };
  }

  async function markItemSynced(videoKey, type, { baseVersion, hash }) {
    await window.kebanDB.setSyncState(itemKey(videoKey, type), {
      status: "synced",
      base_version: Number(baseVersion) || 0,
      base_hash: hash || null,
      cloud_version: Number(baseVersion) || 0,
      cloud_hash: hash || null,
      cloud_updated_at: null,
      error: null,
    });
  }

  async function markItemConflict(videoKey, type, { cloudVersion, cloudHash, localHash, cloudUpdatedAt }) {
    await window.kebanDB.setSyncState(itemKey(videoKey, type), {
      status: "conflict",
      cloud_version: Number(cloudVersion) || 0,
      cloud_hash: cloudHash || null,
      local_hash: localHash || null,
      cloud_updated_at: cloudUpdatedAt || null,
      error: null,
    });
  }

  async function markItemFailed(videoKey, type, error) {
    await window.kebanDB.setSyncState(itemKey(videoKey, type), { status: "failed", error: error || "同步失败" });
  }

  async function clearItemConflict(videoKey, type) {
    await window.kebanDB.setSyncState(itemKey(videoKey, type), { status: "pending", error: null });
  }

  async function fetchCloudSnapshot(bvid, cid) {
    const priv = await window.kebanCloud.cloudApi("GET", `/keban/videos/${bvid}/${cid}`, null, true);
    if (!priv?.ok || priv.status !== 200) return { ok: false, status: priv?.status };
    const contents = {};
    for (const type of ITEM_TYPES) {
      const c = priv.data?.contents?.[type];
      if (!c) continue;
      const payload = window.kebanSync.cloudPayload(type, c.content);
      if (!payload) continue;
      contents[type] = {
        version: Number(c.version) || 0,
        payload,
        hash: await window.kebanSync.hashContent(payload),
        updated_at: c.updated_at || null,
      };
    }
    return { ok: true, contents };
  }

  // 从云端拉下来的私人内容：记下基准版本与哈希
  async function confirmCloudItem(videoKey, type, version, content) {
    const payload = window.kebanSync.cloudPayload(type, content);
    if (!payload) return;
    const hash = await window.kebanSync.hashContent(payload);
    await markItemSynced(videoKey, type, { baseVersion: Number(version) || 0, hash });
  }

  async function applyCloudTypes(info, types) {
    const key = videoKey(info);
    if (!window.kebanCloud || !window.kebanDB) return { ok: false, error: "云端不可用" };
    const snap = await fetchCloudSnapshot(info.bvid, info.cid);
    if (!snap.ok) return { ok: false, error: "云端读取失败" };
    const targets = (types && types.length ? types : ITEM_TYPES).filter((t) => snap.contents[t]);
    if (!targets.length) return { ok: false, error: "云端无内容" };
    await window.kebanDB.savePrevious(key);
    for (const type of targets) {
      const cloud = snap.contents[type];
      if (type === "subtitle") {
        await window.kebanDB.saveSubtitle(
          key,
          cloud.payload.source || "platform_ai",
          cloud.payload.items,
          false,
          info.part,
          true,
          { qualityStatus: "ready", suspects: [], version: cloud.version },
        );
        subsCache = cloud.payload.items;
        setOverlayItems(cloud.payload.items, key);
      } else if (type === "document") {
        await window.kebanDB.saveDocument(
          key,
          cloud.payload.segments,
          cloud.payload.meta || {},
          false,
          info.part,
          true,
          { version: cloud.version },
        );
      } else if (type === "outline") {
        await window.kebanDB.saveAnalysis(key, cloud.payload, false, info.part, true, null, cloud.version);
      }
      await markItemSynced(key, type, { baseVersion: cloud.version, hash: cloud.hash });
    }
    await saveCourseMetaFor(info);
    return { ok: true, applied: targets };
  }

  // 上传指定资料（按类型条件更新）；逐项回写基准 / 冲突 / 失败状态
  async function uploadItems(key, bvid, cid, pageInfo, items) {
    const [sub, doc, ana] = await Promise.all([
      window.kebanDB.getSubtitle(key),
      window.kebanDB.getDocument(key),
      window.kebanDB.getAnalysis(key),
    ]);
    const title = sub?.title || doc?.title || ana?.title || null;
    const { page, meta } = syncMetaFor(pageInfo, bvid, cid);
    const r = await window.kebanCloud.cloudApi("POST", `/keban/videos/${bvid}/${cid}`, {
      contents: items,
      title,
      page,
      series_id: meta?.seriesId || null,
      course_title: meta?.courseTitle || null,
      sort_order: meta?.sortOrder ?? null,
      cover_url: meta?.cover || null,
    });
    if (r?.ok && r.status === 401) return { ok: false, unauthorized: true, error: "登录已过期" };
    if (!(r?.ok && r.status === 200)) return { ok: false, error: r?.error || `同步失败（${r?.status || "网络错误"}）` };
    const results = r.data?.results || {};
    const contents = r.data?.contents || {};
    const out = { ok: true, applied: [], conflicts: [], failed: [] };
    for (const [type, item] of Object.entries(items)) {
      const res = results[type];
      const localHash = await window.kebanSync.hashContent(item.content);
      if (res?.status === "updated" || res?.status === "unchanged") {
        const baseVersion = Number(res.version) || Number(contents[type]?.version) || 0;
        await markItemSynced(key, type, { baseVersion, hash: localHash });
        out.applied.push(type);
      } else if (res?.status === "conflict") {
        const cloudVersion = Number(res.version) || Number(contents[type]?.version) || 0;
        const cloudPayload = window.kebanSync.cloudPayload(type, contents[type]?.content);
        const cloudHash = cloudPayload ? await window.kebanSync.hashContent(cloudPayload) : null;
        await markItemConflict(key, type, {
          cloudVersion,
          cloudHash,
          localHash,
          cloudUpdatedAt: contents[type]?.updated_at || null,
        });
        out.conflicts.push({ type, cloud_version: cloudVersion });
      } else {
        await markItemFailed(key, type, "云端未返回结果");
        out.failed.push({ type, error: "云端未返回结果" });
      }
    }
    return out;
  }

  async function pushProgress(key, bvid, cid) {
    const progress = await window.kebanDB.getProgress(key);
    if (!progress?.paragraph_id) return;
    try {
      await window.kebanCloud.cloudApi(
        "POST",
        `/keban/videos/${bvid}/${cid}/progress`,
        { paragraph_id: progress.paragraph_id, at: progress.at },
        true,
      );
    } catch {
      /* 进度同步失败不阻塞内容同步 */
    }
  }

  // 上传一集的待同步资料：只传本地有变化（哈希不同于基准）且未处于冲突的资料
  async function syncVideo(key, pageInfo) {
    if (!window.kebanDB || !window.kebanCloud) return { ok: false, error: "本地数据库或云端不可用" };
    const [bvid, cid] = key.split(":");
    if (!bvid || !cid || bvid === "undefined" || cid === "undefined") {
      return { ok: true, empty: true, applied: 0, conflicts: 0, failed: 0 };
    }
    const payloads = await localItemPayloads(key);
    const states = await window.kebanDB.getVideoSyncStates(key);
    const items = {};
    let conflictCount = 0;
    for (const type of ITEM_TYPES) {
      if (!payloads[type]) continue;
      const st = states[type] || {};
      if (st.status === "conflict") {
        conflictCount++;
        continue;
      }
      const hash = await window.kebanSync.hashContent(payloads[type]);
      if (st.base_hash && st.base_hash === hash) {
        if (st.status === "failed") await markItemSynced(key, type, { baseVersion: st.base_version || 0, hash });
        continue;
      }
      items[type] = { base_version: st.base_version || 0, content: payloads[type] };
    }
    if (!Object.keys(items).length) {
      return { ok: true, empty: !conflictCount, applied: 0, conflicts: conflictCount, failed: 0 };
    }
    const res = await uploadItems(key, bvid, cid, pageInfo, items);
    if (res.unauthorized) return res;
    if (!res.ok) {
      for (const type of Object.keys(items)) await markItemFailed(key, type, res.error);
      return { ok: false, error: res.error, applied: 0, conflicts: conflictCount, failed: Object.keys(items).length };
    }
    if (res.applied.length) await pushProgress(key, bvid, cid);
    return {
      ok: true,
      applied: res.applied.length,
      conflicts: conflictCount + res.conflicts.length,
      failed: res.failed.length,
      error: res.failed.length ? "部分资料同步失败" : null,
    };
  }

  // 用户处理冲突：local = 用本地覆盖云端（带用户看到的云端版本做条件更新）；cloud = 拉云端替换本地
  async function resolveConflict(info, choice) {
    if (choice === "defer") return { ok: true, deferred: true, resolved: 0, stillConflict: [] };
    const key = videoKey(info);
    if (!window.kebanCloud || !window.kebanDB) return { ok: false, error: "云端不可用" };
    const states = await window.kebanDB.getVideoSyncStates(key);
    const conflictTypes = ITEM_TYPES.filter((t) => states[t]?.status === "conflict");
    if (!conflictTypes.length) return { ok: true, resolved: 0, stillConflict: [] };
    if (choice === "cloud") {
      const res = await applyCloudTypes(info, conflictTypes);
      if (!res.ok) return res;
      const remaining = conflictTypes.filter((t) => !res.applied.includes(t));
      for (const t of remaining) await clearItemConflict(key, t);
      if (remaining.length) {
        await addDirty(key);
        scheduleAutoSync(500);
      } else {
        await removeDirty(key);
      }
      return { ok: true, resolved: res.applied.length, stillConflict: remaining };
    }
    const payloads = await localItemPayloads(key);
    const items = {};
    for (const type of conflictTypes) {
      if (!payloads[type]) continue;
      items[type] = {
        base_version: states[type].cloud_version || states[type].base_version || 0,
        content: payloads[type],
      };
    }
    if (!Object.keys(items).length) return { ok: true, resolved: 0, stillConflict: conflictTypes };
    const res = await uploadItems(key, info.bvid, info.cid, await currentPageInfo(), items);
    if (res.unauthorized) {
      await expireAuth();
      return { ok: false, unauthorized: true, error: "登录已过期" };
    }
    if (!res.ok) return { ok: false, error: res.error || "同步失败" };
    if (!res.conflicts.length && !res.failed.length) await removeDirty(key);
    return {
      ok: true,
      resolved: res.applied.length,
      stillConflict: res.conflicts.map((c) => c.type),
      failed: res.failed.length,
    };
  }

  function deriveItemStatus(localHash, state) {
    return window.kebanSync.deriveItemStatus(localHash, state);
  }

  async function computeSyncStatus() {
    const videos = await window.kebanDB.listLatest();
    const allStates = await window.kebanDB.listSyncStates();
    const titles = await window.kebanDB.listContentTitles();
    const out = {};
    for (const key of Object.keys(videos)) {
      const rec = videos[key];
      const types = {};
      for (const type of ITEM_TYPES) {
        const payload = window.kebanSync.localPayload(type, rec[type]);
        if (!payload) continue;
        const hash = await window.kebanSync.hashContent(payload);
        const st = allStates[itemKey(key, type)] || {};
        types[type] = { status: deriveItemStatus(hash, st), error: st.error || null };
      }
      const vals = Object.values(types).map((x) => x.status);
      const status = vals.includes("conflict")
        ? "conflict"
        : vals.includes("failed")
          ? "failed"
          : vals.includes("pending")
            ? "pending"
            : "synced";
      out[key] = { status, types };
    }
    return { keys: Object.keys(videos), titles, videos: out };
  }

  // 当前页可提供分 P / 合集元数据；历史队列里的其他 bvid 没有元数据，仍可同步但不自动归课
  async function currentPageInfo() {
    try {
      const info = await getPageInfo();
      if (info?.ok) return info;
    } catch {
      /* 非视频页忽略 */
    }
    return null;
  }

  async function reportSeriesSync(pageInfo) {
    if (!pageInfo?.seriesId || !pageInfo.courseTitle || !window.kebanCloud) return;
    try {
      await window.kebanCloud.cloudApi("POST", "/keban/series/sync", {
        bvid: pageInfo.bvid,
        series_id: pageInfo.seriesId,
        course_title: pageInfo.courseTitle,
        author: pageInfo.author || null,
        cover_url: pageInfo.cover || null,
        pages: (pageInfo.pages || []).map((x) => ({
          cid: String(x.cid),
          page: x.page,
          title: x.part,
          order: window.kebanBili.pageOrder(pageInfo, x.cid),
          cover_url: pageInfo.cover || null,
        })),
        episodes: pageInfo.episodes || [],
      });
    } catch {
      /* 归课元数据上报失败不阻塞内容同步 */
    }
  }

  function syncMetaFor(pageInfo, bvid, cid) {
    const ep = window.kebanBili.episodeFor(pageInfo, bvid, cid);
    if (pageInfo && pageInfo.bvid === bvid) {
      const pg = (pageInfo.pages || []).find((x) => String(x.cid) === String(cid));
      const page = pg?.page || (String(pageInfo.cid) === String(cid) ? pageInfo.page : null);
      return {
        page,
        meta: {
          seriesId: pageInfo.seriesId || null,
          courseTitle: pageInfo.courseTitle || null,
          sortOrder: ep?.order ?? (String(pageInfo.cid) === String(cid) ? pageInfo.sortOrder : null),
          cover: pageInfo.cover || null,
        },
      };
    }
    if (ep) {
      return {
        page: ep.page ?? null,
        meta: {
          seriesId: pageInfo.seriesId,
          courseTitle: pageInfo.courseTitle,
          sortOrder: ep.order ?? null,
          cover: pageInfo.cover || null,
        },
      };
    }
    return { page: null, meta: null };
  }

  async function expireAuth() {
    await chrome.storage.local.remove(["keban_token", "keban_user"]);
    await chrome.storage.local.set({ keban_auth_expired: true });
  }

  async function flushAutoSync() {
    if (autoSyncRunning || !contextAlive()) return;
    try {
      const cfg = await chrome.storage.local.get([AUTO_SYNC_KEY, DIRTY_KEY, "keban_token"]);
      if (cfg[AUTO_SYNC_KEY] === false || !cfg.keban_token) return;
      const dirty = cfg[DIRTY_KEY] || [];
      autoSyncRunning = true;
      const pageInfo = await currentPageInfo();
      await reportSeriesSync(pageInfo);
      for (const key of [...dirty]) {
        if (!contextAlive()) return;
        const res = await syncVideo(key, pageInfo);
        if (res.unauthorized) {
          await expireAuth();
          return;
        }
        if (res.ok && !res.failed) {
          // 无待同步项 / 已上传 / 冲突已记录为 conflict 状态 → 移出队列
          await removeDirty(key);
          continue;
        }
        // 失败：留在队列，继续处理下一集（单集失败不阻塞其他资料）
      }
    } catch (e) {
      if (!ignoreInvalidated(e)) throw e;
    } finally {
      autoSyncRunning = false;
    }
  }

  // 显式同步指定集（手动同步 / 重试 / 传完再退）：与自动同步共用同一套判断
  async function syncKeys(keys = [], { reportSeries = true } = {}) {
    const cfg = await chrome.storage.local.get("keban_token");
    if (!cfg.keban_token) return { ok: false, error: "请先登录" };
    const list = Array.isArray(keys) ? keys.filter(Boolean) : [];
    const pageInfo = await currentPageInfo();
    if (reportSeries) await reportSeriesSync(pageInfo);
    let succeeded = 0;
    let failed = 0;
    let conflict = 0;
    for (const key of list) {
      const [bvid, cid] = key.split(":");
      if (!bvid || !cid) continue;
      const res = await syncVideo(key, pageInfo);
      if (res.unauthorized) {
        await expireAuth();
        return { ok: false, unauthorized: true, error: "登录已过期", succeeded, failed, conflict };
      }
      if (res.ok && !res.applied) await pushProgress(key, bvid, cid);
      if (res.ok) {
        if (res.failed) {
          failed++;
        } else {
          await removeDirty(key);
          if (res.conflicts) {
            conflict++;
            failed++;
          } else succeeded++;
        }
        continue;
      }
      failed++;
    }
    return { ok: true, succeeded, failed, conflict };
  }

  // 该账号首次登录时把本地存量全部入队补传一次
  async function ensureInitialSync() {
    if (!contextAlive()) return;
    try {
      const cfg = await chrome.storage.local.get([
        AUTO_SYNC_KEY,
        "keban_token",
        "keban_user",
        SYNCED_USERS_KEY,
        SYNCED_USER_KEY,
      ]);
      if (cfg[AUTO_SYNC_KEY] === false || !cfg.keban_token || !window.kebanDB) return;
      const uid = cfg.keban_user?.id || cfg.keban_user?.email || "unknown";
      const guard = await window.kebanDB.noteSyncOwner(uid);
      const synced = Array.isArray(cfg[SYNCED_USERS_KEY]) ? [...cfg[SYNCED_USERS_KEY]] : [];
      const legacySynced =
        !!cfg[SYNCED_USER_KEY] && cfg[SYNCED_USER_KEY] === (cfg.keban_user?.email || cfg.keban_user?.id);
      if (synced.includes(uid) && !guard?.cleared) return;
      if (legacySynced && !guard?.cleared) {
        await chrome.storage.local.set({ [SYNCED_USERS_KEY]: [...synced, uid] });
        await chrome.storage.local.remove(SYNCED_USER_KEY);
        return;
      }
      const videos = await window.kebanDB.listLatest();
      const keys = Object.keys(videos);
      if (keys.length) {
        const { [DIRTY_KEY]: dirty = [] } = await chrome.storage.local.get(DIRTY_KEY);
        await chrome.storage.local.set({ [DIRTY_KEY]: Array.from(new Set([...dirty, ...keys])) });
      }
      if (!synced.includes(uid)) await chrome.storage.local.set({ [SYNCED_USERS_KEY]: [...synced, uid] });
      if (keys.length) scheduleAutoSync(500);
    } catch (e) {
      if (!ignoreInvalidated(e)) throw e;
    }
  }

  // ---------- 听课确认（ADR 0016）：点工具栏图标 = 打开侧边栏并确认听课（不注入页面 DOM） ----------
  let pendingStudySave = null;

  // background 在 action 图标点击时发来：记录整门课已听课，并通知已打开的侧边栏刷新
  async function studyFromAction() {
    pendingStudySave = (async () => {
      try {
        const info = await getPageInfo();
        if (info?.ok) await saveCourseMetaFor(info, { study: true });
      } catch {
        /* 非视频页 / 识别失败：不记听课 */
      }
      chrome.runtime.sendMessage({ type: "KEBAN_REFRESH_PANEL" }).catch(() => {});
    })();
    await pendingStudySave;
  }

  window.addEventListener("keban:saved", (e) => {
    if (!contextAlive()) return;
    if (overlayKey && e.detail === overlayKey && window.kebanDB) {
      window.kebanDB
        .getSubtitle(e.detail)
        .then((rec) => {
          if (overlayKey === e.detail) setOverlayItems(rec?.items || [], e.detail);
        })
        .catch(() => {});
    }
    try {
      chrome.storage.local
        .get("keban_token")
        .then(({ keban_token }) => {
          if (!keban_token) return;
          return addDirty(e.detail).then(() => scheduleAutoSync());
        })
        .catch(() => {});
    } catch {
      /* 扩展上下文已失效 */
    }
  });

  // 网络恢复：重试待同步队列（自动同步开启时）
  window.addEventListener("online", () => {
    if (!contextAlive()) return;
    try {
      chrome.storage.local
        .get([AUTO_SYNC_KEY, "keban_token"])
        .then((cfg) => {
          if (!cfg.keban_token || cfg[AUTO_SYNC_KEY] === false) return;
          scheduleAutoSync(500);
        })
        .catch(() => {});
    } catch {
      /* 扩展上下文已失效 */
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !contextAlive()) return;
    if (changes[VIDEO_SUBS_KEY]) {
      overlayOn = changes[VIDEO_SUBS_KEY].newValue !== false;
      updateOverlayLoop();
    }
    if (changes.keban_token) subsCache = null;
    if (changes.keban_token || changes[AUTO_SYNC_KEY]) {
      ensureInitialSync()
        .then(() => scheduleAutoSync(500))
        .catch(() => {});
    }
  });

  // 退出登录默认清空本机内容；没有可用的 B 站标签页时留标记，下次打开 B 站页面再清
  (async () => {
    if (!contextAlive()) return;
    try {
      const { keban_clear_pending } = await chrome.storage.local.get("keban_clear_pending");
      if (!keban_clear_pending || !window.kebanDB) return;
      await window.kebanDB.clearAll();
      subsCache = null;
      await chrome.storage.local.remove("keban_clear_pending");
    } catch (e) {
      if (!ignoreInvalidated(e)) throw e;
    }
  })();

  ensureInitialSync()
    .then(() => scheduleAutoSync(500))
    .catch(() => {});
})();
