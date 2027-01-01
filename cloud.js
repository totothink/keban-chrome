// 课伴云端访问（ADR 0007）：三级链拉取——本地缺失时先云端私人（登录）后云端公开（免登录）
// 运行于 content script（页面 origin），API 请求经 background 代理（附加 JWT）
(() => {
  function cloudApi(method, path, body, auth = true) {
    return chrome.runtime.sendMessage({ type: "KEBAN_API", method, path, body, auth });
  }

  // 按类型拉取云端内容：私人 404/空 → 公开 → 都没有返回 {ok:false}
  // includePrivate=false 时只读公开库（自动同步关闭时本地缺失不拉私人云端）
  async function fetchCloudContents(bvid, cid, types, { includePrivate = true } = {}) {
    if (includePrivate) {
      const priv = await cloudApi("GET", `/keban/videos/${bvid}/${cid}`, null, true);
      if (priv?.ok && priv.status === 200 && priv.data?.contents && Object.keys(priv.data.contents).length) {
        return { ok: true, contents: pickTypes(priv.data.contents, types), fromPublic: false };
      }
    }
    const pub = await cloudApi("GET", `/keban/public/${bvid}/${cid}?types=${types.join(",")}`, null, false);
    if (pub?.ok && pub.status === 200 && pub.data && Object.keys(pub.data).length) {
      return { ok: true, contents: pub.data, fromPublic: true };
    }
    return { ok: false };
  }

  // 云端内容结构统一为 {type: {content, version}}，只取请求的类型
  function pickTypes(contents, types) {
    const out = {};
    for (const t of types) if (contents[t]) out[t] = contents[t];
    return out;
  }

  window.kebanCloud = { cloudApi, fetchCloudContents };
})();
