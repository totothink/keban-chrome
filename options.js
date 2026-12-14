// 课伴设置页：BYOK 配置（chrome.storage.local）
(() => {
  chrome.storage.local.get(["llmKey", "llmBaseUrl", "llmModel"], (c) => {
    document.getElementById("llmKey").value = c.llmKey || "";
    document.getElementById("llmBaseUrl").value = c.llmBaseUrl || "https://api.deepseek.com";
    document.getElementById("llmModel").value = c.llmModel || "deepseek-flash";
  });

  document.getElementById("save").addEventListener("click", async () => {
    await chrome.storage.local.set({
      llmKey: document.getElementById("llmKey").value.trim(),
      llmBaseUrl: document.getElementById("llmBaseUrl").value.trim() || "https://api.deepseek.com",
      llmModel: document.getElementById("llmModel").value.trim() || "deepseek-flash",
    });
    const s = document.getElementById("saved");
    s.textContent = "已保存";
    setTimeout(() => (s.textContent = ""), 2000);
  });
})();
