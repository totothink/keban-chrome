// 课伴 LLM 调用（OpenAI 兼容接口，BYOK；默认 deepseek）
(() => {
  const DEFAULT_BASE = "https://api.deepseek.com";
  const DEFAULT_MODEL = "deepseek-flash";

  async function getConfig() {
    const c = await chrome.storage.local.get(["llmBaseUrl", "llmKey", "llmModel"]);
    return {
      baseUrl: c.llmBaseUrl || DEFAULT_BASE,
      key: c.llmKey || "",
      model: c.llmModel || DEFAULT_MODEL,
    };
  }

  async function chat(systemPrompt, userContent) {
    const cfg = await getConfig();
    if (!cfg.key) throw new Error("未配置 API Key，请先在设置中填写");
    const resp = await fetch(cfg.baseUrl.replace(/\/$/, "") + "/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + cfg.key,
      },
      body: JSON.stringify({
        model: cfg.model,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userContent },
        ],
        temperature: 0.3,
        max_tokens: 16384, // 默认 4096 会截断长输出（精读文稿单次可达 9k+ 字），显式放宽
      }),
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new Error(`LLM 请求失败 ${resp.status}: ${text.slice(0, 200)}`);
    }
    const json = await resp.json();
    return json.choices?.[0]?.message?.content || "";
  }

  // 从 LLM 输出中提取 JSON（兼容代码块包裹、首尾杂文本、多余闭合、格式瑕疵、截断）
  function extractJson(text) {
    const t = text.trim();
    const fenced = t.match(/```(?:json)?\s*([\s\S]*?)```/);
    const candidate = fenced ? fenced[1] : t;
    const start = candidate.indexOf("{");
    if (start === -1) throw new Error("LLM 输出未包含 JSON");
    let firstErr = null;
    const tryParse = (s) => {
      try {
        return JSON.parse(s);
      } catch (e) {
        firstErr = firstErr || e;
        return null;
      }
    };
    // 1) 从后往前尝试最多 10 个可能的结束位置（模型常在 JSON 后多打闭合符或附杂文本）
    const ends = [];
    let idx = candidate.length + 1;
    while (ends.length < 10 && (idx = candidate.lastIndexOf("}", idx - 1)) >= start) ends.push(idx);
    for (const e of ends) {
      const parsed = tryParse(candidate.slice(start, e + 1));
      if (parsed) return parsed;
    }
    // 2) 保守修复常见格式瑕疵（尾逗号/属性名缺冒号/未加引号键）
    const repaired = (ends.length ? candidate.slice(start, ends[0] + 1) : candidate.slice(start))
      .replace(/,\s*([\]}])/g, "$1")
      .replace(/([{,]\s*)"([^"{}\\]{1,64})"\s+(?=")/g, '$1"$2": ')
      .replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)\s*:/g, '$1"$2":');
    const parsed1 = tryParse(repaired);
    if (parsed1) return parsed1;
    // 3) 结构不闭合（截断）：按字符串安全的括号栈补全缺失闭合符
    const closer = missingClosers(repaired);
    if (closer) {
      const parsed2 = tryParse(repaired + closer);
      if (parsed2) return parsed2;
    }
    const pos = ((firstErr && firstErr.message.match(/position (\d+)/)) || [])[1];
    throw new Error(
      `JSON 解析失败（${firstErr ? firstErr.message : "未知"}）片段: ${repaired.slice(Math.max(0, (pos || 0) - 60), (pos || 0) + 60)}`,
    );
  }

  // 括号配对扫描（忽略字符串内容）：返回缺失的闭合符序列；结构不匹配返回 null
  function missingClosers(s) {
    const stack = [];
    let inStr = false,
      esc = false;
    for (const ch of s) {
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{" || ch === "[") stack.push(ch === "{" ? "}" : "]");
      else if (ch === "}" || ch === "]") {
        if (stack.pop() !== ch) return null;
      }
    }
    return inStr ? null : stack.reverse().join("");
  }

  (typeof window !== "undefined" ? window : globalThis).kebanLLM = { getConfig, chat, extractJson };
})();
