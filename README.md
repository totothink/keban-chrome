# 课伴（keban）Chrome 扩展

B 站高校公开课学习辅助：原始字幕 → **精读文稿**（整理后的授课讲稿）→ **核心纲要**（论证结构知识骨架）。字幕、文稿、纲要默认保存在本地，LLM 调用为 BYOK（自带 LLM API key，OpenAI 兼容接口，默认 deepseek-flash）；可选登录云端同步，本地缺失时按「本地 → 云端私人 → 云端公开 → B 站字幕」获取。

> 内容纠错方案（`adr/0011-content-correction.md`）阶段 0–6 已于 2026-12-19 实施：文稿+纲要同组生成、删除 legacy 纲要；字幕纠错账本与存疑清单；字幕行内改字与文稿选中定位（改文稿/改字幕原文）；平台字幕漏句初筛；个人/公共术语表；个人文稿正文与段落标题编辑；个人核心纲要编辑。纠错账本目前仅本地 IndexedDB 存储。

![课伴侧边栏：B 站课程页右侧展示精读文稿](docs/images/sidepanel-example.jpg)

## 下载安装（推荐）

1. 打开课伴 Web 的下载页 [https://keban.51rumen.com/download](https://keban.51rumen.com/download)（或 GitHub Releases 下载 `keban-extension-<version>.zip`）
2. 解压到一个固定目录，得到 `keban-extension/` 文件夹（内含 `manifest.json`）
3. Chrome 打开 `chrome://extensions`（Edge 打开 `edge://extensions`），开启右上角**开发者模式**
4. 点击**加载已解压的扩展程序**，选择 `keban-extension/` 文件夹
5. 工具栏固定「课伴」图标，打开任意 B 站视频页面，点击工具栏图标即打开侧边栏并确认「听课」这门课（记课程级听课状态，不注入页面 DOM）。侧边栏分两个场景：【听课】看精读文稿 + 字幕流，【预复习】只看核心纲要；听课场景有播放控制条（暂停/继续、回退 5 秒、重听本段、倍速、截屏、当前时间）、文稿跟随播放自动滚动（手动滚动后 6 秒恢复）、文稿字号档位；生成文稿/纲要在后台 service worker 中进行，可继续听课记笔记，进度显示在文稿卡；文稿里划选文字可一键记为 `? 疑问`、`★ 重点`、`想法`（本集笔记，预复习时回顾）或 `编辑` 该段文字；顶部「视频字幕」开关控制叠加在视频画面上的上一句 / 当前句 / 下一句字幕层（与场景无关，默认开，无字幕的集置灰）。侧边栏已开着切到另一门未听课的课时显示空态「开始听课」，点面板内按钮（或再点一次图标）即可；侧边栏右上「☰」菜单里有账户（登录/同步/退出）、本机内容（管理页：按课程查看 / 删除 / zip 备份 / 导入备份）和课伴设置（API Key / 模型；未配置时菜单按钮带橙点、生成区与状态栏可直达）

更新：下载新版 zip 覆盖原文件夹内容 → 回到扩展页点课伴卡片上的**刷新**按钮 → 刷新 B 站页面。登录状态与本地数据保留。

> 开发者模式扩展在 Chrome 启动时可能提示"请停用以开发者模式运行的扩展程序"，属正常现象；本插件为本地安装版，不会自动更新，请从上述官方地址下载。

## 从源码加载（开发）

1. `chrome://extensions` → 开启**开发者模式** → **加载已解压的扩展程序** → 选择本 `extension/` 目录
2. 改动代码后回扩展页点**刷新**，再刷新 B 站页面

## 配置 API Key（首次使用必做）

LLM 调用为 BYOK（自带 Key，OpenAI 兼容接口），Key **仅保存在本地**（`chrome.storage.local`），直接请求你配置的 LLM 服务，不经过第三方。

1. 打开设置页：`chrome://extensions` → 「课伴」卡片 → **详细信息** → **扩展程序选项**（或右键工具栏图标 → 选项）
2. 按需填写：

| 字段 | 说明 |
| --- | --- |
| API Key（必填） | OpenAI 兼容接口的密钥。默认对接 DeepSeek（`api.deepseek.com`），到 [platform.deepseek.com](https://platform.deepseek.com) 注册后在「API Keys」页面创建（格式 `sk-...`） |
| Base URL（可选） | 兼容 OpenAI 的网关地址，不填默认 `https://api.deepseek.com` |
| 模型（可选） | 模型名，不填默认 `deepseek-flash` |

3. 点**保存**，状态栏出现「已保存」即生效

改错填项随时重进设置页修改；不需要 Key 时可留空，但生成精读文稿/核心纲要时会提示「未配置 API Key」。

## 云端登录与同步

- 侧边栏顶部「登录」：默认**验证码登录**（邮箱 + 验证码，未注册邮箱验证码通过后自动创建账号），也可切到密码登录
- 登录后本地内容自动同步到云端（新内容防抖上传、首次登录全量补传），账户面板也可「同步全部本地内容到云端」；不登录也可正常使用本地功能
- 云端接口默认 `https://keban.51rumen.com`；本地联调可在 `chrome.storage.local` 设 `kebanApiBase: "http://localhost:8001"`

### 云端接口

扩展经 background 代理调用（JWT 存 `chrome.storage.local`，需登录接口带 `Authorization: Bearer <token>`）：

| 接口 | 用途 |
| --- | --- |
| `POST /api/v1/auth/send_code` | 发送邮箱验证码（`purpose=login`） |
| `POST /api/v1/auth/login` | 邮箱 + 密码登录 |
| `POST /api/v1/auth/login_code` | 邮箱 + 验证码登录（未注册邮箱自动创建账号） |
| `GET /api/v1/keban/videos/{bvid}/{cid}` | 拉取云端私人内容（需登录） |
| `POST /api/v1/keban/videos/{bvid}/{cid}` | 上传/覆盖云端内容（需登录）；body：`version`、`title`、`page`、`series_id`、`course_title`、`sort_order`、`cover_url`、`contents`、`confirm` |
| `POST /api/v1/keban/series/sync` | 上报分P/合集元数据，云端未归课视频自动归入课程（需登录） |
| `GET /api/v1/keban/public/{bvid}/{cid}?types=subtitle,document,outline` | 拉取云端公开版（免登录） |

## 目录结构

```
extension/
  manifest.json      MV3 清单（content_scripts 加载顺序即依赖顺序）
  db-core.js         IndexedDB 数据核心（扩展 origin，单库；ADR 0015/0016）
  db.js              content script 数据代理（经消息转发到 background）+ 老库迁移（槽位折叠）
  library.html/js    本机内容管理页（按课程查看 / 按集按课删除 / zip 备份 / 导入备份）
  backup-zip.js      最小 zip 读写（store / deflate-raw，零依赖）
  llm.js             LLM 调用（OpenAI 兼容、BYOK）+ JSON 提取五级兜底
  prompts.js         提示词模板（修改提示词只动这里，勿改 pipeline.js）
  pipeline.js        内容管线（清洗 → 精读文稿 → 核心纲要，程序侧控制）
  cloud.js           云端读取（三级链：本地 → 云端私人 → 云端公开）
  bili.js            B 站课程目录映射（单 BV 多 P / 合集单 P BV / 合集多 P BV）
  content.js         content script（页面识别、字幕获取、消息处理、自动同步）
  sidepanel.html/js  Side Panel UI（听课 / 预复习场景 + 视频字幕叠加层）
  background.js      service worker 消息路由 + 持有本地库（importScripts db-core.js）
  options.html/js    设置页（API Key / base URL / model）
  tests/             node:test 测试套件（stub 契约测试 + 真实 LLM 集成）
```

加载顺序：`db.js → llm.js → prompts.js → pipeline.js → cloud.js → bili.js → content.js`（window 全局挂载，勿乱序）。

## 开发命令

```bash
npm install        # 安装 devDependencies（eslint / prettier）
npm test           # stub 模式契约测试（不调 LLM）
npm run test:real  # 真实 LLM 集成测试（需 DEEPSEEK_API_KEY 环境变量）
npm run lint       # ESLint 检查
npm run format     # Prettier 格式化
npm run pack       # 打包发布 zip 到 dist/（含 SHA256）
```

## 管线设计要点

- **溯源链**：字幕行持久编号（`id: s0001..`，ADR 0021）→ 精读文稿段落（paragraph_id + source_segment_ids）→ 核心纲要节点（paragraph_ids）；程序校验所有引用真实存在，非法引用丢弃并重试
- **时间戳程序反查**：模型不输出时间，start/end 由程序按 id 从字幕索引计算（防幻觉）
- **纠错落字幕层**：LLM 按课程名 + 字幕上下文推断纠错；high 置信度纠错校验原文命中后应用到当前字幕行，并写入 `corrections` 纠错账本（before/after、origin、status）；medium/low 保留原样进 `unresolved_items` 存疑清单；用户可确认/撤销，撤销后文稿/纲要标记待更新；用户字幕行内改字为 `origin=user`
- **术语表**：服务端课程公共术语表首次打开课程时作为默认种子；个人课程术语表本地 IndexedDB 保存（登录同步私有云）；模型新词 `suggested`，用户确认后 `confirmed` 才强约束注入；注入时只匹配当前视频字幕命中的条目
- **漏句初筛**：拉取平台字幕时检测时间戳间隙（≥30s）疑似区间，用户听片段确认；`suspect` 不阻断生成，跳过生成标记基于未确认字幕；确认漏句引导下载音频/外部转写/整份上传替换
- **同组生成**：一次生成连续调用文稿、纲要，两者都成功才原子保存替换当前内容；失败保留当前内容
- **长内容分块与完整性**：单次文稿调用输入上限 3000 字（按停顿与字符上限切块、批次间不重叠）；模型输出被截断或有遗漏段时，按未被任何段落引用的字幕区间（新调用上限 1500 字）补生成，仍不全则对半拆分递归补全；除片尾 <30 条小尾巴外，最终仍有字幕未被覆盖则生成失败报错（不静默保存残缺文稿）
- **JSON 容错**：`llm.js` 的 `extractJson` 依次尝试——多结束位置、格式瑕疵修复（尾逗号/缺冒号/未引号键）、括号栈补全截断；失败时带上下文重试一次

## 数据模型

IndexedDB `keban` 库（扩展 origin，background 持有；单库、无账号槽位；当前态，不保留历史版本；`meta` store 记 `legacyMigrated` / `schemaVersion` / `synced_owner`）：

| store             | 内容     | 结构                                                                                                                                                      |
| ----------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `subtitles`       | 字幕     | `{items:[{id,t,end?,text}], source, version}`；`id` 为 `sXXXX` 持久行号（ADR 0021），删行留缺口不复用                                                                        |
| `video_documents` | 精读文稿 | `{segments:[{paragraph_id,title,content,source_segment_ids,start,end}], meta:{corrections_applied,unresolved_items,quality_report,prompt_version,model,subtitle_revision}, status}` |
| `video_analysis`  | 核心纲要 | `{nodes:{one_sentence_summary,course_position,core_questions,argument_structure,key_concepts,key_judgments,misunderstanding_points,quality_report}, meta:{subtitle_revision,prompt_version,model,manually_edited}, status}` |
| `corrections`     | 纠错账本 | `{videoKey, segmentId, before, after, originalText, correctedText, kind, origin, status(applied/confirmed/rejected), reason, time, createdAt}`                  |
| `glossaries`      | 个人课程术语表 | `{courseKey, entries:[{id, term, aliases, explanation, evidence, source(course_public/model/user), status(suggested/confirmed/rejected)}], updatedAt}` |
| `courses`         | 本地课程元数据 | `{courseKey(seriesId 或 bvid), platform, seriesId, title, author, cover, studiedAt, updatedAt}` |
| `episodes`        | 课程目录与归属 | `{videoKey, courseKey, bvid, cid, title, page, order}`；索引 `courseKey` |
| `notes`           | 本集笔记 | `{videoKey, kind(question/keypoint/thought), quote, text, paragraphId, paragraphTitle, time, status, createdAt, updatedAt}`；索引 `videoKey` |

字幕变更（改字 / 删行 / 整份替换）后当前文稿/纲要标记 `status=stale`；重新生成成功才整体替换当前内容。字幕行可删除（行上「删除」或改字清空），其 `id` 不复用，旧文稿/纠错对它的引用成为悬挂引用、查询时忽略。
