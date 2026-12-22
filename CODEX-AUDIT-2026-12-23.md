# Codex 审计交接说明（2026-12-23）

> 本文档为公开仓库安全版本：不含任何 API Key、个人本机绝对路径、局域网地址或聊天原文。
> 请 Codex 在审计时以**代码实证**为准，区分「已确认 Bug」「边界风险」「可维护性建议」。

## 1. 当前存档基线

- **分支**：`main`
- **基线提交**（本文件提交前）：`9b14840`（`[bot] Bump deps`）
- **关键历史提交**：
  - `9408022`：`feat(导演台): v1.0 三机位视觉裁判/色卡/歌单BGM/豆包语音叠图与悬浮工作台+设置抽屉`
  - `3ee4e14`：合并远端依赖更新
  - `58f37ed`：`[bot] bundle`
  - `81b29cd`：`Fix director story, gallery, BGM and TTS regressions`（来自独立分支 `repair/director-four-regressions`，附 17/17 独立回归门禁测试）
  - `2b3794a`：`chore(工具): 忽略 .env.local 并让启动与自启脚本自动加载本地环境配置`
  - `9b14840`：`[bot] Bump deps`（`package.json` / `pnpm-lock.yaml` 更新，尚未在本机重跑全量构建核验）
- **当前阶段**：`8000` 开发环境与局域网真机 UI 验收已通过；**尚未放行部署到纯玩生产酒馆实例**。

## 2. 项目目标与架构红线

- **核心原则**：监听 SillyTavern 新楼正文，交由外部导演 Agent（ST-bridge / DSH）自主决定现实感官呈现（画面 / BGM / 角色短台词语音提示音），**绝不修改酒馆正文 AI 的提示词或聊天原文**。
- **架构**：
  1. **酒馆助手脚本**：`src/导演台/index.ts` + `src/导演台/workbench.ts` → 打包为 `dist/导演台/index.js`
  2. **酒馆动态加载入口**：`src/导演台/导入到酒馆中.json`（按 `window.parent?.location?.hostname || location.hostname` 动态 `import()` 加载 `http://<host>:5500/dist/导演台/index.js`）
  3. **零依赖本地服务**：`工具/本地服务.mjs`（默认监听 `127.0.0.1:5500`，通过本地私有 `.env.local` 或环境变量注入外部路径与服务地址，见 `工具/本地服务配置.md`）

## 3. 核心文件清单

| 文件 | 行数 | 职责 |
| --- | ---: | --- |
| `src/导演台/index.ts` | 3756 | 楼层监听队列、导演工具往返协议、6 机位硬轮换与 3 机位并发出图、图库归档与刷新恢复、TTS 叠层/药丸与播控、BGM 搜歌防竞态、色卡与服装锁定、`actionLog` 作废、`DirectorWorkbenchBridge` |
| `src/导演台/workbench.ts` | 2040 | 挂载到 `window.parent.document` 的两块 UI：扩展菜单原生 `.inline-drawer` 设置抽屉 + 可拖动场记板悬浮球与三主题（跟随/日间/夜色）工作台、Lightbox、两段式撤图确认 |
| `src/导演台/导入到酒馆中.json` | 7 | 酒馆助手脚本导入元数据（支持 PC/手机局域网动态 hostname） |
| `工具/本地服务.mjs` | 2032 | 静态资源/素材只读服务 + `/api/*` 能力代理（ST 桥转发、生图、视觉裁判、色卡、BGM、TTS、姿势库） |
| `工具/本地服务配置.md` | 15 | 可移植环境变量配置说明 |
| `工具/palettes.json` | 71 | 8 套精选洁净赛璐璐色卡库 |
| `工具/bgm-playlists.json` | 33 | 精选歌单 ID 配置（无密钥） |
| `工具/voices.json` | 56 | 角色到音色 ID 映射（无密钥） |
| `工具/启动-8000开发环境.cmd` | 63 | ASCII-only 一键启动脚本，自动加载 `工具/.env.local` |
| `工具/安装-5500开机静默自启.ps1` | 41 | 生成 UTF-16LE Startup `.vbs`，自动读取 `工具/.env.local` 静默启动 |
| `tests/director-regression/` | — | 4 组共 17 个独立回归测试夹具（详见 `tests/director-regression/README.md`） |

### 3.1 导演工具列表（12 个，`src/导演台/index.ts`）

- 演出类：`nothing`、`show_image`、`play_music`、`speak`
- 查询/状态类：`get_poses`、`pick_palette`、`get_bgm_candidates`、`get_story_context`、`get_character_info`、`get_outfit`、`get_wardrobe`、`set_outfit`

### 3.2 脚本变量与聊天变量键

- 脚本变量：`导演台设置`（`DIRECTOR_CONFIG_KEY`）、`导演台工作台UI`（`DIRECTOR_WORKBENCH_UI_KEY`）、`导演台动作登记表`（`ACTION_LOG_KEY`）
- 聊天变量（按 `chatId` 分片）：`导演台当前色卡`、`导演台最近成图`、`导演台最近机位`、`导演台楼层剧照索引`、`导演台楼层语音索引`

### 3.3 本地服务路由（`工具/本地服务.mjs`）

- `POST /api/bridge`、`POST /api/generate-image`（支持 `?dry=1`）、`POST /api/judge-shots`
- `POST /api/sakuga-palette`、`GET /api/palettes`、`POST /api/palettes/save`
- `GET /api/bgm-candidates`、`POST /api/bgm-search`
- `POST /api/tts`
- `GET /api/poses`
- `GET /assets/wardrobe.json`、`GET /assets/characters.json`、`GET /assets/*`（只读）

## 4. 已完成的重点修复（供回归复核）

1. **剧情竞态（`81b29cd`）**：新增 `activeReview` + `sourceIsCurrent()`，首答返回前、工具执行前、重试前均校验聊天未切换、swipe 未变、文本未被编辑/删楼；`readFloorInput()` 兼容旧版 `msg.message` 与新版 `msg.swipes[swipe]`。
2. **图库归档与切机位竞态（`81b29cd`）**：引入 `generationId` 与 `activeShootingFloors` Map（带 `cancelled`），`archiveFloorShot()` 二次校验同代/同图/未撤图后才写回 `galleryUrl` 并原地换 `img.src`；`savePersistedFloorShot()` 合并保留同代其他机位已归档 URL。
3. **BGM 并发切歌乱序与暂停复活（`81b29cd`）**：引入 `pendingBgm` 单通道意图令牌，仅最新意图可落盘播放；暂停/关开关/切聊天/`pagehide`/确认当前曲目均作废在途搜索。
4. **TTS 同秒同楼同 swipe 文件名覆盖（`81b29cd`）**：文件名拼接 `requestId` 并以 `{ flag: 'wx' }` 独占写入。
5. **跨端与 UI 精修（`9408022`）**：`resolveDirectorMediaUrl` 与 `toRelativeVoicePath` 统一归一 `/out/` 路径；两段式撤图确认（3s 自动复原）；中文色卡名映射；宣纸日间主题按钮隔离防全局样式穿透；390px 窄屏左右对称 8px 且开面板隐藏悬浮球；语音播放态就地更新不闪图；新增手动重审/重拍（独立 `request_id` 防 409）。
6. **去本机硬编码与私有配置分离（`81b29cd` + `2b3794a`）**：外部路径与上游 URL 全改环境变量驱动，本机值仅存于 gitignored 且静态服务 404 拦截的 `工具/.env.local`。

## 5. 已知待确认 / 重点审计清单

请 Codex 重点审计以下 5 个维度：

### A. 安全性与边界（`工具/本地服务.mjs`）
1. **静态文件与路径穿越**：复核 `resolveSafe` 与 `isDenied`（编码绕过、大小写、符号链接、`out/` 目录暴露范围、`/assets/` 白名单是否严密）。
2. **局域网暴露面（`HOST=0.0.0.0`）**：`Access-Control-Allow-Origin: *` + 无鉴权的 `/api/bridge`、`/api/generate-image`、`/api/judge-shots`、`/api/tts`、`/api/palettes/save` 是否存在被局域网任意页面滥用的风险？是否应加 Origin 校验 / token 或限制仅受信任来源？
3. **请求体与资源防护**：检查各 POST 路由是否都有 body 体积上限、超时、参数校验；`ffmpeg` / 外部 URL 抓取是否存在命令注入或 SSRF 风险（如 `pose` URL / Sakugabooru 下载）。
4. **`req.headers.host` 拼接 URL**：`handleTtsSpeak`（及生图返回 URL）使用 `req.headers.host` 拼接绝对 URL，是否存在 Host header 注入或反向代理/HTTPS 场景失真（前端已做相对路径归一，但服务端返回值值得核查）。
5. **文件写入并发**：`/api/palettes/save` 写入 `工具/palettes.json` 是否有原子写入（temp + rename）、结构校验与并发锁？
6. **日志脱敏**：是否还有未脱敏的敏感参数、凭据或正文片段被打印到控制台。

### B. 并发、状态机与协议一致性（`src/导演台/index.ts`）
1. **`activeReview` 与 `manualReviewFloor`**：手动重审并发多次点击、或在自动回合 `handleFloor` 正在等待正文（最多 60s）时插入重审，是否可能相互误伤 `activeReview` 或 `handled` 去重集合？
2. **跨聊天切换（`CHAT_CHANGED`）**：在途 `show_image` / `judge-shots` / `tts` / `bgm` / `archiveFloorShot` 返回时是否还有任何一处会污染新聊天 DOM 或新聊天变量（特别检查 `upsertDirectorImageCard`、`upsertDirectorVoicePill`、`activeVoicePlayback`）？
3. **动作登记与作废（`actionLog`）**：`actionKey` 已追加 `call.function.name`，但 `recordAction` / `voidActionsFor` 在 `forceManual` 重审（新 `reqId`）与旧 `void` 通知之间是否会有遗漏或重复告知？上限 100 条裁剪策略是否合理？
4. **多机位与撤图边界**：正在拍摄（loading 或 1/3）时用户撤图 → 后续第 2/3 台机位完成或裁判返回，是否确实不会把卡片或持久化记录重新复活？
5. **语音与剧照协同**：`speak`（1~2s）先到、`show_image`（60~90s）后到、用户撤图后语音退回底部 pill、切 `‹ ›` 机位、刷新页面 800/2500/5000ms 重试恢复，是否存在状态不一致或事件监听泄漏？
6. **ST-bridge 协议**：`postChatWithRetry`、`MAX_ROUNDS` 收尾回合、4xx 不重试、网络重试复用同 `request_id` 与同请求体（注意 `getActiveTools()` 若中途被用户改设置开关，重试时请求体是否仍保持一致？）。
7. **`currentBgmState` / `pendingBgm`**：当 `resolveBgmTrack` 返回 `null`、或 `playAudio` 抛错、或从 A 切到 B 又切回 A 时，状态与 UI 显示是否始终准确？另外检查 `pendingBgm` 时按钮文案「暂停配乐」是否适合改为「取消搜曲」。

### C. 前端 UI、DOM 安全与无障碍（`src/导演台/workbench.ts` & 内联卡片）
1. **XSS 与 URL 白名单**：核查 `workbench.ts` 和 `index.ts` 中所有 `innerHTML` 拼接点是否全部经过 `escapeHtml`，所有 `src` / `href` / `data-url` 是否严格限制协议（`http(s):`、`/user/images/`、`/out/`）。
2. **热重载与生命周期**：反复挂载/卸载 `mountDirectorUi` 时，`document`/`window` 监听、`ResizeObserver`、定时器、确认倒计时 `setTimeout` 是否全部清理干净？
3. **跨 iframe 事件与键盘焦点**：`onKeydown`（`Escape`）、`onSettingsClick`、`onRootClick` 在酒馆输入编辑态或 Lightbox 打开时行为是否正确？
4. **视觉与响应式**：检查 `workbench.ts` 中 CSS `!important` 范围、三主题对比度、手机窄屏（≤600px/≤520px）下长台词/长色卡名/长 BGM 曲名溢出处理。

### D. 可维护性、构建与发版准备
1. **单文件体积**：`src/导演台/index.ts`（3756 行）与 `工具/本地服务.mjs`（2032 行）已偏大，请评估哪些低风险模块边界最值得后续拆分（本轮审计只需给建议，勿大改）。
2. **构建与依赖一致性**：`9b14840` 更新了 `package.json` / `pnpm-lock.yaml`（依赖升级），核查是否需要重新构建 `dist/导演台/index.js` 并确认无 Zod / 类型 / 打包兼容性回归。
3. **调试开关**：`DEBUG_BEACON = true` 与 `window.__daoyantai` / `window.__daoyantai_m` 在正式纯玩环境上线前是否需要保留或收敛。
4. **启动脚本健壮性**：审查 `工具/启动-8000开发环境.cmd`（`for /f` 解析 `.env.local` 遇到含 `=`、`!`、`%` 或空格的 value 时的边界）与 `工具/安装-5500开机静默自启.ps1`（空 `.env.local` / 只有注释 / 单行 `HOST=` 等边界）。
5. **测试覆盖盲区**：对照 `tests/director-regression/README.md`，指出最值得补充的回归用例。

## 6. 建议复跑的本地验证命令

```powershell
# 1) 独立 17 项回归门禁（需按 tests/director-regression/README.md 准备 fixtures）
# python3 tests/director-regression/gate.py "<checkout>" "<evidence_dir>"

# 2) 构建校验（注意：仓库含示例项目，构建可能会刷新示例 dist/）
pnpm build

# 3) 语法快速检查
node --check 工具/本地服务.mjs
```

## 7. 期望 Codex 输出格式

请按以下结构输出审计报告：

1. **总结结论**（能否放行到纯玩环境 / 有无阻塞项）
2. **发现列表**（按 `P0 阻塞` / `P1 高危` / `P2 一般` / `P3 建议` 分级）：
   - 位置：`文件:行号`
   - 类型：`已确认 Bug` | `边界风险` | `安全隐患` | `可维护性建议`
   - 复现场景 / 影响
   - 最小手术式修复建议
3. **值得肯定的设计点**（避免后续重构误删）
4. **最小上线前 checklist**
