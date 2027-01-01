// 课伴同步原语（ADR 0014）：内容哈希、载荷归一、共同基准版本判断
(() => {
  const TYPES = ["subtitle", "document", "outline"];
  const TYPE_LABELS = { subtitle: "原始字幕", document: "精读文稿", outline: "分集纲要" };

  function canonicalStringify(value) {
    if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
    if (Array.isArray(value)) {
      return "[" + value.map((v) => (v === undefined ? "null" : canonicalStringify(v))).join(",") + "]";
    }
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined && typeof value[k] !== "function")
      .sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalStringify(value[k])).join(",") + "}";
  }

  async function hashContent(value) {
    const bytes = new TextEncoder().encode(canonicalStringify(value));
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }

  // 本地记录 → 上传/哈希用的内容载荷（与云端 content 同形）
  function localPayload(type, row) {
    if (!row) return null;
    if (type === "subtitle")
      return row.items?.length ? { items: row.items, source: row.source || "platform_ai" } : null;
    if (type === "document") return row.segments?.length ? { segments: row.segments, meta: row.meta || {} } : null;
    if (type === "outline") return row.nodes && !Array.isArray(row.nodes) ? row.nodes : null;
    return null;
  }

  function normalizeOutline(content) {
    if (!content || typeof content !== "object" || Array.isArray(content)) return null;
    if (content.nodes !== undefined) {
      return content.nodes && typeof content.nodes === "object" && !Array.isArray(content.nodes) ? content.nodes : null;
    }
    if ("sections" in content || "argument_structure" in content || "one_sentence_summary" in content) return content;
    return null;
  }

  function cloudPayload(type, content) {
    if (!content || typeof content !== "object") return null;
    if (type === "subtitle")
      return content.items?.length ? { items: content.items, source: content.source || "platform_ai" } : null;
    if (type === "document")
      return content.segments?.length ? { segments: content.segments, meta: content.meta || {} } : null;
    if (type === "outline") return normalizeOutline(content);
    return null;
  }

  // 共同基准版本判断：localHash/cloudHash 为 null 表示该端没有这份资料
  // 返回：none | upload | download | in_sync | confirm | conflict
  function decide({ localHash, baseVersion = 0, baseHash = null, cloudVersion = 0, cloudHash = null }) {
    const hasLocal = !!localHash;
    const hasCloud = !!cloudHash;
    if (!hasLocal && !hasCloud) return "none";
    if (hasLocal && !hasCloud) return "upload";
    if (!hasLocal && hasCloud) return "download";
    const localChanged = !baseHash || localHash !== baseHash;
    const cloudChanged = cloudVersion !== baseVersion;
    if (!localChanged && !cloudChanged) return "in_sync";
    if (localChanged && !cloudChanged) return "upload";
    if (!localChanged && cloudChanged) return cloudHash === localHash ? "confirm" : "download";
    return cloudHash === localHash ? "confirm" : "conflict";
  }

  // 按资料同步状态：conflict / failed / pending / synced（内容脚本与管理页共用）
  function deriveItemStatus(localHash, state = {}) {
    if (state.status === "conflict") return "conflict";
    const changed = !state.base_hash || state.base_hash !== localHash;
    if (!changed) return "synced";
    if (state.status === "failed" && state.error) return "failed";
    return "pending";
  }

  window.kebanSync = {
    TYPES,
    TYPE_LABELS,
    canonicalStringify,
    hashContent,
    localPayload,
    cloudPayload,
    normalizeOutline,
    decide,
    deriveItemStatus,
  };
})();
