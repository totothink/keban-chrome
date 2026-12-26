// B 站课程目录映射（纯函数）：支持单 BV 多 P、合集每 BV 单 P、合集每 BV 多 P
(() => {
  // 去掉各章标题共有的「【课程名】公开课 | 」前缀
  function stripChapterPrefix(episodes) {
    const chapters = episodes.map((e) => e.chapter || "").filter(Boolean);
    if (!chapters.length) return;
    if (chapters.length === 1) {
      const cleaned = chapters[0].replace(/^【[^】]*】[^|｜]{0,40}[|｜]\s*/, "").trim();
      if (cleaned) episodes.forEach((e) => e.chapter && (e.chapter = cleaned));
      return;
    }
    let lcp = chapters[0];
    for (const t of chapters.slice(1)) {
      let i = 0;
      while (i < lcp.length && i < t.length && lcp[i] === t[i]) i++;
      lcp = lcp.slice(0, i);
      if (!lcp) break;
    }
    const cut = Math.max(lcp.lastIndexOf("|"), lcp.lastIndexOf("｜"));
    if (cut < 0) return;
    const prefix = lcp.slice(0, cut + 1);
    episodes.forEach((e) => {
      if (!e.chapter) return;
      const rest = e.chapter.slice(prefix.length).trim();
      if (rest) e.chapter = rest;
    });
  }

  function buildCourseMeta(data, bvid, cid, fallbackTitle = null, titleByBvid = null) {
    const pages = data.pages || [];
    const season = data.ugc_season;
    let seriesId = null;
    let courseTitle = null;
    let sortOrder = null;
    const catalogEpisodes = [];

    if (season && season.id) {
      seriesId = `season:${season.id}`;
      courseTitle = season.title || data.title || fallbackTitle || null;
      const episodes = (season.sections || []).flatMap((sec) => sec.episodes || []);
      const hasMultiPage = episodes.some((e) => Array.isArray(e.pages) && e.pages.length > 1);
      let order = 0;
      for (const e of episodes) {
        const ebvid = e.bvid || bvid;
        const epPages = Array.isArray(e.pages) ? e.pages : [];
        if (epPages.length > 1) {
          const chapter = (titleByBvid && titleByBvid[ebvid]) || e.title || "";
          for (const pg of epPages) {
            if (pg.cid == null) continue;
            catalogEpisodes.push({
              bvid: ebvid,
              cid: String(pg.cid),
              title: pg.part || e.title || "",
              chapter,
              page: pg.page != null ? Number(pg.page) : null,
              order: order++,
            });
          }
        } else if (epPages.length === 1) {
          const pg = epPages[0];
          if (pg.cid == null) continue;
          catalogEpisodes.push({
            bvid: ebvid,
            cid: String(pg.cid),
            title: hasMultiPage ? pg.part || e.title || "" : e.title || pg.part || "",
            page: pg.page != null ? Number(pg.page) : 1,
            order: order++,
          });
        } else if (e.cid != null) {
          catalogEpisodes.push({
            bvid: ebvid,
            cid: String(e.cid),
            title: e.title || "",
            page: e.page?.page != null ? Number(e.page.page) : null,
            order: order++,
          });
        }
      }
      stripChapterPrefix(catalogEpisodes);
      const exact = catalogEpisodes.find((e) => e.bvid === bvid && e.cid === String(cid));
      const byBvid = catalogEpisodes.find((e) => e.bvid === bvid);
      if (exact || byBvid) sortOrder = (exact || byBvid).order;
    } else if (pages.length > 1) {
      seriesId = `multi:${bvid}`;
      courseTitle = data.title || fallbackTitle || null;
      pages.forEach((x, i) => {
        catalogEpisodes.push({
          bvid,
          cid: String(x.cid),
          title: x.part || "",
          page: x.page != null ? Number(x.page) : i + 1,
          order: i,
        });
      });
    }

    return { seriesId, courseTitle, sortOrder, catalogEpisodes };
  }

  // 课堂（cheese）：pugv/view/web/season 的 episodes → 统一目录（过滤无 aid/cid 的条目）
  function buildCheeseMeta(data, seasonId, epId = null) {
    const episodes = (data?.episodes || []).filter((e) => e && e.id != null && e.aid != null && e.cid != null);
    const catalogEpisodes = episodes.map((e, i) => ({
      bvid: `ep${e.id}`,
      cid: String(e.cid),
      title: e.title || "",
      page: i + 1,
      order: i,
    }));
    return {
      seriesId: `cheese:${seasonId}`,
      courseTitle: data?.title || null,
      catalogEpisodes,
      currentIndex: episodes.findIndex((e) => String(e.id) === String(epId)),
      episodes,
    };
  }

  // ---------- 字幕接口 x/v2/subtitle/web/view（protobuf 响应 + 混淆 URL） ----------
  const SUBTITLE_URL_PREFIXES = [
    ['nP](wOFRvU.+<fjS{jn-!$D|Dz&",zT`', '=CFxYRn{.y|uVyO$uh&sikph?N.ilF/`'],
    ['Bn"q~|albg@]Go~ACgyDvKnd+)_D}^&J?', "Cu~L!xs~f^&r@'vh=q]q{eeng*sEg^kp#J"],
  ];

  function xorDecode(str, key) {
    let out = "";
    for (let i = 0; i < str.length; i++) {
      out += String.fromCharCode(str.charCodeAt(i) ^ key.charCodeAt(i % key.length));
    }
    return out;
  }

  function decodeSubtitleUrl(raw) {
    if (!raw) return "";
    if (!raw.includes("subtitle.bilibili.com")) return raw.startsWith("//") ? "https:" + raw : raw;
    const m = raw.match(/\/\/subtitle\.bilibili\.com\/([^?]+)/);
    if (!m) return "";
    const query = raw.split("?")[1] || "";
    let path;
    try {
      path = decodeURIComponent(m[1]);
    } catch {
      return "";
    }
    for (const [prefix, key] of SUBTITLE_URL_PREFIXES) {
      const decoded = xorDecode(path, key + "bilibili");
      if (decoded.startsWith(prefix)) {
        return `https://aisubtitle.hdslb.com${decoded.slice(prefix.length)}${query ? `?${query}` : ""}`;
      }
    }
    return "";
  }

  function readProtoVarint(bytes, pos) {
    let value = 0;
    let shift = 0;
    while (pos < bytes.length && shift < 70) {
      const b = bytes[pos++];
      value += (b & 0x7f) * 2 ** shift;
      if (!(b & 0x80)) return { value, pos };
      shift += 7;
    }
    return null;
  }

  function parseProtoFields(bytes) {
    const fields = [];
    let pos = 0;
    while (pos < bytes.length) {
      const tag = readProtoVarint(bytes, pos);
      if (!tag) break;
      pos = tag.pos;
      const field = tag.value >> 3;
      const wire = tag.value & 7;
      if (wire === 0) {
        const v = readProtoVarint(bytes, pos);
        if (!v) break;
        pos = v.pos;
        fields.push({ field, wire, value: v.value });
      } else if (wire === 2) {
        const len = readProtoVarint(bytes, pos);
        if (!len) break;
        pos = len.pos;
        const end = pos + len.value;
        if (end > bytes.length) break;
        fields.push({ field, wire, value: bytes.subarray(pos, end) });
        pos = end;
      } else if (wire === 5) {
        if (pos + 4 > bytes.length) break;
        fields.push({ field, wire, value: bytes.subarray(pos, pos + 4) });
        pos += 4;
      } else if (wire === 1) {
        if (pos + 8 > bytes.length) break;
        fields.push({ field, wire, value: bytes.subarray(pos, pos + 8) });
        pos += 8;
      } else {
        break;
      }
    }
    return fields;
  }

  function parseSubtitleView(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    const top = parseProtoFields(bytes);
    const sub = top.find((f) => f.field === 1 && f.wire === 2);
    if (!sub) return [];
    const decoder = new TextDecoder();
    const out = [];
    for (const f of parseProtoFields(sub.value)) {
      if (f.field !== 3 || f.wire !== 2) continue;
      const fields = parseProtoFields(f.value);
      const getStr = (n) => {
        const x = fields.find((y) => y.field === n && y.wire === 2);
        return x ? decoder.decode(x.value) : "";
      };
      out.push({ lan: getStr(3), lan_doc: getStr(4), subtitle_url: decodeSubtitleUrl(getStr(5)) });
    }
    return out;
  }

  function episodeFor(pageInfo, bvid, cid) {
    if (!pageInfo?.seriesId) return null;
    return (pageInfo.episodes || []).find((e) => e.bvid === bvid && String(e.cid) === String(cid)) || null;
  }

  function pageOrder(pageInfo, cid) {
    if (!pageInfo) return null;
    const ep = episodeFor(pageInfo, pageInfo.bvid, cid);
    if (ep && ep.order != null) return ep.order;
    if (String(pageInfo.cid) === String(cid)) return pageInfo.sortOrder ?? null;
    return null;
  }

  window.kebanBili = { buildCourseMeta, buildCheeseMeta, episodeFor, pageOrder, decodeSubtitleUrl, parseSubtitleView };
})();
