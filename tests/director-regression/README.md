# 导演台修复：独立回归门禁
用途：在**冻结基线和已构建候选**上分别执行完全相同的行为断言。这里没有修改产品代码，不需要账号、真实酒馆或付费服务。四组共 17 个命名 case。单项记录中“pass”指符合修复后行为，所以冻结基线应为红色。凡是套件超时、缺失用例、崩溃都不能算绿。

## 快速复跑
先让被测 checkout 包含配套的 `dist/导演台/index.js`、`src/导演台/导入到酒馆中.json` 和 `工具/本地服务.mjs`；脚本不会替你构建或修复，不需安装仓库项目本身的 npm 依赖。在 QA 目录运行：

```sh
# 依赖须事先准备好；路径仅为占位，替换为当前机器的已安装副本。
export NODE_PATH="<node_modules，内含 playwright>"
export ZOD_FIXTURE="<已解包的 zod 4 ESM 包目录，含 index.js、v4 等>"
export JQUERY_FIXTURE="<jquery.js 的绝对路径>"
export CHROMIUM_FIXTURE="<Chromium 可执行文件的绝对路径>"
python3 gate.py "<被测 git checkout>" "<本次的新证据目录>"
```

Python 需安装 playwright、Pillow，命令行需有 Node、Git 和 ffmpeg。实跑环境：Linux，Chromium 158.0.8127.0，Node 24.24.0，Node Playwright 1.57.0、Python Playwright 1.62.0、Pillow 13.0.0、Zod 4.6.7、ffmpeg 7.1.6。业务时间固定仅用于 TTS 文件同秒测试；浏览器不使用假时钟。测试使用本地合成数据，不需要出网。运行目录必须可写并允许启动无头浏览器、绑定 127.0.0.1 临时端口。不要使用真实酒馆配置。

`summary.json` 记录被测 git 提交、已跟踪文件改动状态、发布 JS/导入 JSON/本地服务的 SHA-256、六个门禁文件的 SHA-256、逐项结论。四份 `.log` 带实际调用及观察值。退出 0 代表全部通过；非 0 先看用例是否都真正执行（all_expected_cases_measured）。红→绿对比应核对两次 harness_sha256 全等。

## 实测什么
- **剧情 / 5**：从仓库导入 JSON 启动实际发布 JS，把首个导演答复拦在途上，然后分别编辑、换 swipe、删楼；放回后不能出现旧台词 TTS 调用、旧索引、播放、语音按钮或仍“已提交”的旧登记。正对照是未编辑的旧句正常出声及已登记后编辑仍能作废；“出声”是实际本地合成音频发出浏览器 playing 事件，未监听扬声器。
- **相册 / 4**：在真实页面按钮选择 A，再切 C 或双击确认删除；分别按正序/逆序放回上传响应。在动作完成、所有响应回来，以及刷新为**全新 Document** 后检查所选索引、序列化存储、工作台选中态和楼层图片。存储使用合成酒馆变量并以 sessionStorage 跨刷新。
- **音乐 / 4**：无在途暂停、确认一首歌可以播放、在途暂停后返还旧结果、暂停后明确发起新的播放、A 后 B 且先返 B，再返 A；同时校验无页面错误或意外请求。断言是浏览器发往宿主 playAudio/pauseAudio 的调用序列；不宣称测试了实际用户音响。
- **语音归属 / 4**：真实服务在回环端口运行；TTS 上游返回两条频率不同的合成音频。冻结服务端同一秒，分别同层同 swipe 顺序/并发提交各 5 轮，按两个原返回地址独立 GET，比较真实音频字节 SHA-256；另测不同楼和不同 swipe 各 1 组。必须在第二次生成后仍能各自回读正确字节。

## 什么未测
不接真实 SillyTavern、DSH、视觉生成、云配音、网易云，不检查真实账号、账单、扬声器、线上部署或 Windows。17 项只验本次四类回归，不是整个平台全面验收。图库跨刷新是模拟宿主的真实浏览器刷新，不是实际酒馆存储引擎。此夹具的 TTS 服务拷入隔离临时目录，不会向被测仓库写入媒体或配置。

判定红绿对照可运行 `python3 compare.py baseline/summary.json candidate/summary.json`，只在基线恰好重现全部 9 个已知故障、8 个对照一直为绿、候选 17 项全过且门禁本体完全相同时才签发 VERIFIED。

## 审计补充隔离回归（Windows / 跨平台）

以下用例全部运行在隔离临时目录与 `127.0.0.1` 动态端口，不读取仓库外配置，不触及真实 `5500` / `8000` / `8001` 与业务网络（脚本里出现的 `:5500` 只是被夹具重映射到本机动态端口的地址推导目标，没有监听）：

- **服务端隔离回归（12 项）**：`node --test --test-timeout=20000 tests/director-regression/audit-server.test.mjs`
  覆盖同秒同楼多机位不覆盖、并发色卡保存原子性、非法色码/ID 拒绝、默认远程色卡屏蔽（mood/reason/tags 不外发）、静态白名单与跨源控制、Host 头不参与地址推导、同秒并发 TTS 字节一致性；另补第三方图片直链与 `302` 重定向禁访私网及 `localhost` DNS 边界（P1-06 / P1-04）、色卡库 200 上限与损坏/结构异常防覆盖（P2-07 + P2-08 + P2-03）、视觉裁判空占位及单非零下标有效候选（P2-11 + P2-02）。
- **前端时序隔离回归（12 项）**：`node --test --test-timeout=20000 tests/director-regression/audit-story.test.mjs`
  覆盖等正文/首答期间手动重审发 `-m` 请求、关闭 TTS 后旧响应不合成、A→B 切聊天后迟到出图与换装不写入 B；另补 swipe 到新分支后新出图/配音照常执行并各自落盘（P0-01）、同 swipe 编辑重写使用独立 `-v<rev>` request_id（P1-05）、导演主动 `pick_palette` 成功落库并回填 `ok`（P1-01）、不同楼层连续手动重审不丢第二个（P1-02）、TTS 在途关开关与 `A→B→A` 都不复活旧语音（P1-03 + P1-04）、跨刷新重载后再编辑同一楼层仍成功（P0-01）、同楼重审执行期间连点只发一次（P1-01）、排队期间切换 swipe 取消旧重审（P1-02）、导演等响应期间关再开 TTS 旧决策不执行（P1-03）。
  Windows PowerShell 下两种形态都要跑：`node --test --test-timeout=20000 tests/director-regression/audit-story.test.mjs` 与 `$env:AUDIT_FORCE_SOURCE='1'; node --test --test-timeout=20000 tests/director-regression/audit-story.test.mjs`（后者用 Node 内置类型擦除在内存里转译 `src/导演台/index.ts`；脚本按 `win.c/fc/z` 等全局取依赖，不联网、不落盘）。
- **BGM 扩展时序回归（9 项）**：`node tests/director-regression/bgm-extra.cjs "<repo>"`（需 `NODE_PATH`、`JQUERY_FIXTURE`、`CHROMIUM_FIXTURE`）。
- **端到端语音集成回归**：`node tests/director-regression/entry-integration.cjs "<repo>" candidate`（需 `PW_PATH`、`CHROMIUM_PATH`、`JQUERY_PATH` 及本机 `ffmpeg`；Windows 下已使用 `pathToFileURL` 加载 `--import` 桩）。
