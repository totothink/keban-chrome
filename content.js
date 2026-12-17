// 课伴 content script：页面识别、字幕获取、播放状态、内容管线（UI 在 side panel）
(() => {
  let subsCache = null; // 当前视频字幕缓存（内部生成复用）

  // ---------- 页面识别 ----------
  function pageBvid() {
    const m = location.pathname.match(/^\/video\/(BV[a-zA-Z0-9]{10})/);
    return m ? m[1] : null;
  }
  function pageIndex() {
    return Number(new URLSearchParams(location.search).get("p")) || 1;
  }

  let viewCache = null; // 首次调 view 接口后缓存（SPA 切换不重复拉取）
  async function getPageInfo() {
    const bvid = pageBvid();
    if (!bvid) return { ok: false, error: "非视频页" };
    const p = pageIndex();
    if (!viewCache) {
      const view = await biliFetch("https://api.bilibili.com/x/web-interface/view", { bvid });
      if (view?.data) viewCache = view.data;
    }
    if (!viewCache) return { ok: false, error: "获取视频信息失败" };
    // cid 优先取播放器实时数据（SPA 切分集时 __playinfo__ 更新，URL 参数可能不变）
    let cid = window.__playinfo__?.data?.cid;
    if (!cid) {
      const page = viewCache.pages?.[p - 1] || viewCache.pages?.[0];
      cid = page?.cid;
    }
    // 分集标题：用当前 cid 匹配分集列表（h1 是课程总标题，不能直接用）
    const pages = viewCache.pages || [];
    const page = pages.find((x) => x.cid === cid);
    const part = page?.part || null;
    const title = document.querySelector("h1")?.textContent?.trim() || document.title.split("_")[0] || bvid;
    // 自动归课元数据：合集（season:{id}）优先，其次多分P（multi:{bvid}）
    const season = viewCache.ugc_season;
    let seriesId = null;
    let courseTitle = null;
    let sortOrder = null;
    if (season && season.id) {
      seriesId = `season:${season.id}`;
      courseTitle = season.title || viewCache.title || title;
      const episodes = (season.sections || []).flatMap((sec) => sec.episodes || []);
      const idx = episodes.findIndex(
        (e) => (e.bvid && e.bvid === bvid) || (e.cid && String(e.cid) === String(cid)),
      );
      if (idx >= 0) sortOrder = idx;
    } else if (pages.length > 1) {
      seriesId = `multi:${bvid}`;
      courseTitle = viewCache.title || title;
    }
    // 封面：合集封面优先，其次视频封面（B 站返回 http，统一转 https）
    const rawCover = season?.cover || viewCache.pic || null;
    const cover = rawCover ? String(rawCover).replace(/^http:\/\//, "https://") : null;
    return {
      ok: true,
      bvid,
      cid,
      title,
      part: part || title,
      page: page ? pages.indexOf(page) + 1 : p,
      pages: pages.map((x, i) => ({ cid: x.cid, part: x.part, page: i + 1 })),
      seriesId,
      courseTitle,
      sortOrder,
      cover,
    };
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
  async function getSubtitles(bvid, cid) {
    const params = await wbiSigned({ bvid, cid });
    const resp = await biliFetch("https://api.bilibili.com/x/player/wbi/v2", params);
    if (resp && resp.code !== 0) return { ok: false, error: `接口错误 ${resp.code} ${resp.message || ""}` };
    const subs = resp?.data?.subtitle?.subtitles || [];
    if (!subs.length) return { ok: true, subtitles: [], needLogin: resp?.data?.subtitle?.need_login_subtitle === 1 };
    const zh = subs.find((s) => (s.lan_doc || "").includes("中文")) || subs[0];
    const url = zh.subtitle_url.startsWith("//") ? "https:" + zh.subtitle_url : zh.subtitle_url;
    const json = await (await fetch(url)).json();
    const items = (Array.isArray(json) ? json : json.body || [])
      .filter((x) => x.content)
      .map((x) => ({ t: Math.round(x.from), text: x.content }));
    return { ok: true, subtitles: items, source: "platform_ai" };
  }

  // ---------- 播放状态 ----------
  function getPlayerState() {
    const v = document.querySelector("video");
    if (!v) return { ok: false, error: "no video element" };
    return { ok: true, currentTime: v.currentTime, duration: v.duration || 0, playing: !v.paused };
  }
  function seekTo(time) {
    const v = document.querySelector("video");
    if (!v) return { ok: false, error: "no video element" };
    v.currentTime = time;
    return { ok: true };
  }

  // ---------- 音频下载（无字幕时转写用途） ----------
  async function downloadVideoFlow() {
    const info = await getPageInfo();
    if (!info.ok) throw new Error(info.error);
    const params = await wbiSigned({ bvid: info.bvid, cid: info.cid, fnval: 16, qn: 64 });
    const resp = await biliFetch("https://api.bilibili.com/x/player/wbi/playurl", params);
    if (resp?.code !== 0) throw new Error(`接口错误 ${resp.code} ${resp.message || ""}`);
    const data = resp.data || {};
    const audio = (data.dash?.audio || [])[0];
    let url = null;
    const base = (info.part || info.title || `${info.bvid}_${info.cid}`).replace(/[\\/:*?"<>|]/g, "_").trim();
    let name = base;
    if (audio?.baseUrl) {
      url = audio.baseUrl;
      name += "_audio.m4a";
    } else if (data.durl?.length) {
      url = data.durl[0].url;
      name += ".mp4";
    }
    if (!url) throw new Error("未获取到音频流");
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
  async function loadSubtitlesFor(info) {
    const key = videoKey(info);
    let items = subsCache;
    if (!items || !items.length) {
      const local = window.kebanDB && (await window.kebanDB.getSubtitle(key));
      if (local && local.items.length) items = local.items;
      else {
        const r = await getSubtitles(info.bvid, info.cid);
        if (!r.ok || !r.subtitles.length) throw new Error(r.error || (r.needLogin ? "字幕需登录" : "无字幕"));
        items = r.subtitles;
      }
    }
    return items;
  }
  async function generateDocFor(info) {
    const key = videoKey(info);
    const items = await loadSubtitlesFor(info);
    const cfg = await window.kebanLLM.getConfig();
    const { segments, meta } = await window.kebanPipeline.generateDocument(info.part, items, info.title);
    if (window.kebanDB) await window.kebanDB.saveDocument(key, segments, { ...meta, model: cfg.model }, false, info.part);
    return segments;
  }
  async function generateOutlineFor(info) {
    const key = videoKey(info);
    const items = await loadSubtitlesFor(info);
    const doc = window.kebanDB && (await window.kebanDB.getDocument(key));
    const structure = await window.kebanPipeline.generateOutline(info.part, items, doc?.segments || null, info.title);
    if (window.kebanDB) await window.kebanDB.saveAnalysis(key, structure, false, info.part);
    return structure;
  }

  // ---------- 消息处理（仅处理 background 定向转发的消息，含 _fromBg 标记） ----------
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg._fromBg) return;
    (async () => {
      switch (msg?.type) {
        case "GET_PAGE_INFO":
          return sendResponse(await getPageInfo());
        case "GET_LOCAL_CONTENTS": {
          if (!window.kebanDB) return sendResponse({ ok: false, error: "本地数据库不可用" });
          const videos = await window.kebanDB.listLatest();
          return sendResponse({ ok: true, videos });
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
            const local = window.kebanDB && (await window.kebanDB.getSubtitle(key));
            if (local && local.items.length) {
              subsCache = local.items;
              if (window.kebanDB) await window.kebanDB.backfillTitle(key, info.part);
              return sendResponse({ ok: true, subtitles: local.items, source: local.source, fromCache: true });
            }
            // 三级链第 2、3 级：云端私人 → 云端公开
            if (window.kebanCloud) {
              const cloud = await window.kebanCloud.fetchCloudContents(info.bvid, info.cid, ["subtitle"]);
              const sub = cloud?.ok && cloud.contents.subtitle;
              const items = (sub?.content && sub.content.items) || [];
              if (items.length) {
                subsCache = items;
                if (window.kebanDB) {
                  await window.kebanDB.saveSubtitle(key, sub.content.source || "cloud", items, !!cloud.fromPublic, info.part, !cloud.fromPublic);
                }
                return sendResponse({
                  ok: true,
                  subtitles: items,
                  source: sub.content.source || "cloud",
                  fromCloud: true,
                  fromPublic: !!cloud.fromPublic,
                });
              }
            }
            // 兜底：B 站平台字幕
            const r = await getSubtitles(info.bvid, info.cid);
            if (r.ok && r.subtitles.length) {
              subsCache = r.subtitles;
              if (window.kebanDB) await window.kebanDB.saveSubtitle(key, r.source, r.subtitles, false, info.part);
            }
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
            return sendResponse({
              ok: true,
              segments: doc.segments,
              fromPublic: !!doc.fromPublic,
              stale: doc.status === "stale",
            });
          }
          if (window.kebanCloud) {
            const cloud = await window.kebanCloud.fetchCloudContents(info.bvid, info.cid, ["document"]);
            const d = cloud?.ok && cloud.contents.document;
            const segments = (d?.content && d.content.segments) || [];
            if (segments.length) {
              if (window.kebanDB) {
                await window.kebanDB.saveDocument(key, segments, (d.content && d.content.meta) || {}, !!cloud.fromPublic, info.part, !cloud.fromPublic);
              }
              return sendResponse({ ok: true, segments, fromPublic: !!cloud.fromPublic });
            }
          }
          return sendResponse({ ok: true, segments: null });
        }
        case "GET_OUTLINE": {
          const info = await getPageInfo();
          if (!info.ok) return sendResponse(info);
          const key = videoKey(info);
          const a = window.kebanDB && (await window.kebanDB.getAnalysis(key));
          if (a && a.nodes) {
            if (window.kebanDB) await window.kebanDB.backfillTitle(key, info.part);
            return sendResponse({
              ok: true,
              nodes: a.nodes,
              fromPublic: !!a.fromPublic,
              stale: a.status === "stale",
            });
          }
          if (window.kebanCloud) {
            const cloud = await window.kebanCloud.fetchCloudContents(info.bvid, info.cid, ["outline"]);
            const o = cloud?.ok && cloud.contents.outline;
            const nodes = o?.content && o.content.nodes;
            if (nodes) {
              if (window.kebanDB) await window.kebanDB.saveAnalysis(key, nodes, !!cloud.fromPublic, info.part, !cloud.fromPublic);
              return sendResponse({ ok: true, nodes, fromPublic: !!cloud.fromPublic });
            }
          }
          return sendResponse({ ok: true, nodes: null });
        }
        case "GENERATE_OUTLINE":
        case "GENERATE_DOCUMENT": {
          const info = await getPageInfo();
          if (!info.ok) return sendResponse(info);
          const isDoc = msg.type === "GENERATE_DOCUMENT";
          try {
            const result = isDoc ? await generateDocFor(info) : await generateOutlineFor(info);
            return sendResponse({ ok: true, [isDoc ? "segments" : "nodes"]: result });
          } catch (e) {
            return sendResponse({ ok: false, error: (isDoc ? "精读文稿" : "核心纲要") + "生成失败: " + e.message });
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
            const items = window.kebanPipeline.parseSubtitleText(msg.content || "");
            if (!items.length) return sendResponse({ ok: false, error: "字幕解析失败，请检查 SRT/VTT 格式" });
            const key = videoKey(info);
            if (window.kebanDB) {
              await window.kebanDB.saveSubtitle(key, "user_upload", items, false, info.part);
              await window.kebanDB.markDocumentStale(key);
              await window.kebanDB.markAnalysisStale(key);
            }
            subsCache = items;
            return sendResponse({ ok: true, subtitles: items, source: "user_upload" });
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

  // ---------- 自动同步云端：脏标记队列 + 防抖 flush ----------
  const AUTO_SYNC_KEY = "keban_auto_sync"; // false = 关闭（默认开启）
  const DIRTY_KEY = "keban_dirty"; // 待同步 videoKey 队列
  const SYNCED_USER_KEY = "keban_synced_user"; // 已完成首次全量补传的账号
  let autoSyncRunning = false;
  let autoSyncTimer = null;

  async function addDirty(videoKey) {
    const { [DIRTY_KEY]: dirty = [] } = await chrome.storage.local.get(DIRTY_KEY);
    if (!dirty.includes(videoKey)) await chrome.storage.local.set({ [DIRTY_KEY]: [...dirty, videoKey] });
  }

  async function removeDirty(videoKey) {
    const { [DIRTY_KEY]: dirty = [] } = await chrome.storage.local.get(DIRTY_KEY);
    if (dirty.includes(videoKey)) await chrome.storage.local.set({ [DIRTY_KEY]: dirty.filter((k) => k !== videoKey) });
  }

  function scheduleAutoSync(delay = 2500) {
    clearTimeout(autoSyncTimer);
    autoSyncTimer = setTimeout(() => flushAutoSync(), delay);
  }

  // 上传单个视频的本地最新内容；返回是否成功（失败保留在队列中，下次触发重试）
  async function syncOneVideo(key, page = null, meta = null) {
    if (!window.kebanDB || !window.kebanCloud) return false;
    const [bvid, cid] = key.split(":");
    const [sub, doc, ana] = await Promise.all([
      window.kebanDB.getSubtitle(key),
      window.kebanDB.getDocument(key),
      window.kebanDB.getAnalysis(key),
    ]);
    const contents = {};
    if (sub?.items?.length) contents.subtitle = { items: sub.items, source: sub.source || "platform_ai" };
    if (doc?.segments?.length) contents.document = { segments: doc.segments, meta: doc.meta || {} };
    if (ana?.nodes) contents.outline = { nodes: ana.nodes };
    if (!Object.keys(contents).length) return true;
    const title = sub?.title || doc?.title || ana?.title || null;
    const r = await window.kebanCloud.cloudApi("POST", `/keban/videos/${bvid}/${cid}`, {
      version: Date.now(),
      title,
      page,
      series_id: meta?.seriesId || null,
      course_title: meta?.courseTitle || null,
      sort_order: meta?.sortOrder ?? null,
      cover_url: meta?.cover || null,
      contents,
      confirm: true,
    });
    return !!(r?.ok && r.status === 200);
  }

  async function flushAutoSync() {
    if (autoSyncRunning) return;
    const cfg = await chrome.storage.local.get([AUTO_SYNC_KEY, DIRTY_KEY, "keban_token"]);
    if (cfg[AUTO_SYNC_KEY] === false || !cfg.keban_token) return;
    const dirty = cfg[DIRTY_KEY] || [];
    autoSyncRunning = true;
    try {
      // 当前页可提供分 P / 合集元数据；历史队列里的其他 bvid 没有元数据，仍可同步但不自动归课
      let pageInfo = null;
      try {
        const info = await getPageInfo();
        if (info?.ok) pageInfo = info;
      } catch {
        /* 非视频页忽略 */
      }
      // 上报当前 bvid 的分P/合集元数据：云端已有但未归课的视频随之补归并补全 page/标题
      if (pageInfo?.seriesId && pageInfo.courseTitle) {
        try {
          await window.kebanCloud.cloudApi("POST", "/keban/series/sync", {
            bvid: pageInfo.bvid,
            series_id: pageInfo.seriesId,
            course_title: pageInfo.courseTitle,
            cover_url: pageInfo.cover || null,
            pages: (pageInfo.pages || []).map((x) => ({
              cid: String(x.cid),
              page: x.page,
              title: x.part,
              order: String(x.cid) === String(pageInfo.cid) ? pageInfo.sortOrder : null,
              cover_url: pageInfo.cover || null,
            })),
          });
        } catch {
          /* 归课元数据上报失败不阻塞内容同步 */
        }
      }
      if (!dirty.length) return;
      for (const key of dirty) {
        const [bvid, cid] = key.split(":");
        let page = null;
        let meta = null;
        if (pageInfo && pageInfo.bvid === bvid) {
          const pg = (pageInfo.pages || []).find((x) => String(x.cid) === String(cid));
          page = pg?.page || (pageInfo.cid === cid ? pageInfo.page : null);
          meta = {
            seriesId: pageInfo.seriesId || null,
            courseTitle: pageInfo.courseTitle || null,
            sortOrder: pageInfo.cid === cid ? pageInfo.sortOrder : null,
            cover: pageInfo.cover || null,
          };
        }
        const ok = await syncOneVideo(key, page, meta);
        if (!ok) break; // 失败保留队列，下次触发重试
        await removeDirty(key);
      }
    } finally {
      autoSyncRunning = false;
    }
  }

  // 该账号首次登录时把本地存量全部入队补传一次
  async function ensureInitialSync() {
    const cfg = await chrome.storage.local.get([AUTO_SYNC_KEY, "keban_token", "keban_user", SYNCED_USER_KEY]);
    if (cfg[AUTO_SYNC_KEY] === false || !cfg.keban_token || !window.kebanDB) return;
    const uid = cfg.keban_user?.email || "unknown";
    if (cfg[SYNCED_USER_KEY] === uid) return;
    const videos = await window.kebanDB.listLatest();
    const keys = Object.keys(videos);
    if (keys.length) {
      const { [DIRTY_KEY]: dirty = [] } = await chrome.storage.local.get(DIRTY_KEY);
      await chrome.storage.local.set({ [DIRTY_KEY]: Array.from(new Set([...dirty, ...keys])) });
    }
    await chrome.storage.local.set({ [SYNCED_USER_KEY]: uid });
    if (keys.length) scheduleAutoSync(500);
  }

  window.addEventListener("keban:saved", (e) => {
    addDirty(e.detail).then(() => scheduleAutoSync());
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.keban_token || changes[AUTO_SYNC_KEY]) ensureInitialSync().then(() => scheduleAutoSync(500));
  });

  ensureInitialSync().then(() => scheduleAutoSync(500));
})();
