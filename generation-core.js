// 课伴后台生成编排（ADR 0020）：在 background service worker 中运行
// 调用前 content script 需确保字幕已落库；db 传 kebanDBCore，cloudApi 传 background 的云端请求函数
(() => {
  const G = typeof window !== "undefined" ? window : globalThis;

  function newGlossaryId() {
    return "g_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 7);
  }

  function withUnresolvedUids(items = []) {
    return items.map((u, i) => ({ ...u, uid: u.uid || "u" + String(i + 1).padStart(3, "0") }));
  }

  // 跨重新生成识别同一存疑：kind + 字幕 id 集合 + 原文（不依赖 reason 措辞与 uid）
  function unresolvedKey(u) {
    const ids = (Array.isArray(u.source_segment_ids) ? u.source_segment_ids : []).slice().sort().join(",");
    return [u.kind || "asr", ids, String(u.original_text || "").trim()].join("|");
  }

  function outlineUnresolvedKey(u) {
    const ids = (Array.isArray(u.paragraph_ids) ? u.paragraph_ids : []).slice().sort().join(",");
    return [u.kind || "other", ids, String(u.text || "").trim()].join("|");
  }

  async function autoSyncEnabled() {
    const { keban_auto_sync } = await chrome.storage.local.get("keban_auto_sync");
    return keban_auto_sync !== false;
  }

  async function pushGlossary(cloudApi, courseKey, entries) {
    const { keban_token } = await chrome.storage.local.get("keban_token");
    if (!keban_token || !(await autoSyncEnabled())) return;
    try {
      await cloudApi("PUT", "/keban/glossary", { course_key: courseKey, entries }, true);
    } catch {
      /* 未登录或网络失败时仅保留本地术语表 */
    }
  }

  async function ensureCourseGlossary(db, cloudApi, info) {
    const courseKey = info.seriesId || info.bvid;
    const rec = await db.getGlossary(courseKey);
    if (rec && rec.entries?.length) {
      pushGlossary(cloudApi, courseKey, rec.entries);
      return { courseKey, entries: rec.entries };
    }
    let entries = null;
    if (await autoSyncEnabled()) {
      try {
        const priv = await cloudApi("GET", `/keban/glossary?course_key=${encodeURIComponent(courseKey)}`, null, true);
        if (priv?.ok && priv.status === 200 && Array.isArray(priv.data?.entries) && priv.data.entries.length) {
          entries = priv.data.entries;
        }
        if (!entries) {
          const pub = await cloudApi(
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
    await db.saveGlossary(courseKey, entries);
    if (entries.length) await pushGlossary(cloudApi, courseKey, entries);
    return { courseKey, entries };
  }

  function mergeProposedGlossary(entries, proposed = [], evidenceCtx = null) {
    const next = [...(entries || [])];
    const seen = new Set();
    for (const e of next) {
      for (const t of [e.term, ...(Array.isArray(e.aliases) ? e.aliases : [])]) {
        if (t) seen.add(String(t).toLowerCase());
      }
    }
    let changed = false;
    for (const p of proposed) {
      const term = String((p && p.term) || "").trim();
      if (!term || seen.has(term.toLowerCase())) continue;
      const aliases = Array.isArray(p.aliases) ? p.aliases.map(String).filter(Boolean) : [];
      next.push({
        id: newGlossaryId(),
        term,
        aliases,
        explanation: String(p.explanation || "").trim(),
        evidence: G.kebanPipeline.normalizeGlossaryEvidence(p.evidence, evidenceCtx || {}),
        source: "model",
        status: "suggested",
      });
      seen.add(term.toLowerCase());
      for (const a of aliases) seen.add(a.toLowerCase());
      changed = true;
    }
    return { entries: next, changed };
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

  async function saveGlossaryEntries(db, cloudApi, courseKey, entries) {
    await db.saveGlossary(courseKey, entries);
    if (entries && entries.length) await pushGlossary(cloudApi, courseKey, entries);
  }

  async function runDocument({ db, cloudApi, info, onProgress }) {
    const key = `${info.bvid}:${info.cid}`;
    const subRec = await db.getSubtitle(key);
    if (!subRec?.items?.length) throw new Error("未找到字幕，无法生成");
    const sub = {
      record: subRec,
      items: subRec.items,
      source: subRec.source || "platform_ai",
      fromPublic: !!subRec.fromPublic,
      title: subRec.title || info.part,
    };
    const cfg = await G.kebanLLM.getConfig();
    const existing = await db.listCorrections(key);
    const rejected = existing.filter((c) => c.status === "rejected" && c.origin !== "user");
    const { courseKey, entries: glossaryEntries } = await ensureCourseGlossary(db, cloudApi, info);
    const glossaryMatched = G.kebanPipeline.matchedGlossary(glossaryEntries, sub.items);
    const prevDoc = await db.getDocument(key);
    const { segments, meta } = await G.kebanPipeline.generateDocument(info.part, sub.items, info.title, {
      rejectedCorrections: rejected,
      glossary: glossaryMatched,
      onProgress,
    });
    const applied = G.kebanPipeline.applyModelCorrections(sub.items, meta.corrections_applied || [], rejected);
    for (const r of applied.records) {
      if (r.origin === "glossary" && !r.glossaryId) {
        const hit = glossaryEntryForCorrection(glossaryEntries, {
          originalText: r.originalText,
          correctedText: r.correctedText,
        });
        if (hit) r.glossaryId = hit.id;
      }
    }
    const handledStatus = new Map();
    for (const u of prevDoc?.meta?.unresolved_items || []) {
      if (u && (u.status === "resolved" || u.status === "dismissed")) handledStatus.set(unresolvedKey(u), u.status);
    }
    const unresolved = withUnresolvedUids([...(meta.unresolved_items || []), ...applied.unresolved]).map((u) => {
      const segId = u.source_segment_ids?.[0];
      const idx = segId ? G.kebanPipeline.segmentRawIndex(sub.items, segId) : -1;
      return {
        ...u,
        status: handledStatus.get(unresolvedKey(u)) || u.status || "pending",
        time: idx >= 0 ? sub.items[idx].t : null,
      };
    });
    const now = Date.now();
    const changed = applied.records.length > 0;
    const subtitleRevision = changed || !sub.record ? now : sub.record.version;
    const model = cfg.model;
    const promptVersion = G.kebanPrompts.PROMPT_VERSION;
    const qualityStatus = sub.record?.qualityStatus || "ready";
    const basedOnUnconfirmed = qualityStatus === "suspect" || qualityStatus === "need_retranscribe";
    await db.savePrevious(key);
    await db.saveDocumentGeneration(key, {
      subtitle: {
        version: subtitleRevision,
        source: sub.source,
        items: applied.items,
        fromPublic: changed ? false : sub.fromPublic,
        title: sub.title,
      },
      document: {
        segments,
        title: info.part,
        meta: {
          ...meta,
          corrections_applied: meta.corrections_applied || [],
          unresolved_items: unresolved,
          prompt_version: promptVersion,
          model,
          subtitle_revision: subtitleRevision,
          based_on_unconfirmed_subtitle: basedOnUnconfirmed,
        },
      },
      corrections: applied.records.map((r) => ({ ...r, createdAt: now })),
    });
    const mergedGlossary = mergeProposedGlossary(glossaryEntries, meta.discipline_context || [], {
      bvid: info.bvid,
      cid: info.cid,
      items: sub.items,
    });
    if (mergedGlossary.changed) await saveGlossaryEntries(db, cloudApi, courseKey, mergedGlossary.entries);
    return { ok: true, subtitleItems: applied.items };
  }

  async function runOutline({ db, cloudApi, info, snapshot = true, onProgress }) {
    const key = `${info.bvid}:${info.cid}`;
    const doc = await db.getDocument(key);
    if (!doc?.segments?.length) throw new Error("需先生成精读文稿");
    const cfg = await G.kebanLLM.getConfig();
    const { entries: glossaryEntries } = await ensureCourseGlossary(db, cloudApi, info);
    const sub = await db.getSubtitle(key);
    const subItems = sub?.items?.length ? sub.items : [];
    const glossary = G.kebanPipeline.matchedGlossary(glossaryEntries, subItems);
    const nodes = await G.kebanPipeline.generateOutline(info.part, doc.segments, info.title, {
      glossary,
      catalog: info.episodes || [],
      currentBvid: info.bvid,
      currentCid: info.cid,
      onProgress,
    });
    const prevOutline = await db.getAnalysis(key);
    const hasPrevOutline = !!(prevOutline?.nodes && !Array.isArray(prevOutline.nodes));
    if (snapshot && hasPrevOutline) await db.savePrevious(key);
    const handled = new Map();
    for (const u of prevOutline?.nodes?.unresolved || []) {
      if (u && (u.status === "resolved" || u.status === "dismissed")) {
        handled.set(outlineUnresolvedKey(u), u.status);
      }
    }
    nodes.unresolved = (nodes.unresolved || []).map((u) =>
      handled.has(outlineUnresolvedKey(u)) ? { ...u, status: handled.get(outlineUnresolvedKey(u)) } : u,
    );
    await db.saveOutlineGeneration(key, {
      outline: {
        nodes,
        title: info.part,
        meta: {
          subtitle_revision: doc.meta?.subtitle_revision ?? null,
          prompt_version: G.kebanPrompts.PROMPT_VERSION,
          model: cfg.model,
          created_at: Date.now(),
          manually_edited: false,
        },
      },
    });
    return { ok: true };
  }

  // 单段重整理：只重跑该段覆盖的字幕区间，替换原段落（多段时首段沿用原 paragraph_id）
  async function runRepair({ db, cloudApi, info, paragraphId }) {
    const key = `${info.bvid}:${info.cid}`;
    const subRec = await db.getSubtitle(key);
    if (!subRec?.items?.length) throw new Error("未找到字幕，无法重新整理");
    const doc = await db.getDocument(key);
    if (!doc?.segments?.length) throw new Error("未找到精读文稿");
    const idx = doc.segments.findIndex((s) => s.paragraph_id === paragraphId);
    if (idx < 0) throw new Error("未找到对应的文稿段落");
    const target = doc.segments[idx];
    const cfg = await G.kebanLLM.getConfig();
    const existing = await db.listCorrections(key);
    const rejected = existing.filter((c) => c.status === "rejected" && c.origin !== "user");
    const { entries: glossaryEntries } = await ensureCourseGlossary(db, cloudApi, info);
    const glossaryMatched = G.kebanPipeline.matchedGlossary(glossaryEntries, subRec.items);
    const { segments: fresh } = await G.kebanPipeline.regenerateSegment(
      info.part,
      subRec.items,
      info.title,
      target.source_segment_ids,
      { rejectedCorrections: rejected, glossary: glossaryMatched },
    );
    let next = doc.segments.reduce(
      (max, s) => Math.max(max, Number((/^p(\d+)$/.exec(s.paragraph_id || "") || [])[1] || 0)),
      0,
    );
    fresh.forEach((s, i) => {
      s.paragraph_id = i === 0 ? target.paragraph_id : "p" + String(++next).padStart(3, "0");
    });
    const segments = [...doc.segments.slice(0, idx), ...fresh, ...doc.segments.slice(idx + 1)];
    await db.updateDocument(key, {
      segments,
      meta: { ...(doc.meta || {}), prompt_version: G.kebanPrompts.PROMPT_VERSION, model: cfg.model },
    });
    await db.markOutlineStale(key);
    return { ok: true };
  }

  G.kebanGen = { runDocument, runOutline, runRepair };
})();
