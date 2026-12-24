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

  window.kebanBili = { buildCourseMeta, episodeFor, pageOrder };
})();
