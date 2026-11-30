# world-coagent

Nexus 会议 Co-Agent：一个以独立账号参加飞书会议的会议 Agent。它持续听会；被点名时先由实时语音模型在一两秒内作答，再由推理模型补充更深的判断，同时把图表画到自己的摄像头画面上，把较长的内容发到会议聊天框。公司事实来自外部的本体服务 [world-ontology](https://github.com/yusiyi0429/world-ontology)。

> 这是脱敏后的公开版本。代码和文档里的服务器地址、账号 ID、人名、域名、会议号以及“公司进展”正文都是占位值，不对应任何真实环境。仓库不包含真实 `.env`，部署前需要换成你自己的配置。

重构方案见 [docs/refactor-plan.md](docs/refactor-plan.md)。

## 结构

本项目将会中快慢脑抽为独立 npm workspaces。Node.js 24 及以上版本可以直接运行源码。本地测试台支持文字问答、浏览器麦克风、PCM 播放、会议上下文、证据展示、停止与清空。

## 本地启动

```sh
npm ci
npm start
```

打开 http://127.0.0.1:4318 。默认模式为离线夹具。输入“测试接口何时交付？”验证基于原文的快速回答。输入“请分析发布风险”验证思考回执和慢思考首答。右侧可以追加会议上下文。停止按钮取消当前任务；清空按钮开始新的上下文。

仓库不带 `.env`。需要真实服务时，先执行 `cp .env.example .env`，再填写所需凭证。离线模式可以使用空凭证运行。

## 真实模型与语音

```sh
npm run config:check
npm run start:live
```

停止占用同一端口的测试台后再启动另一种模式。可以通过 `NEXUS_LOCAL_PORT=4319 npm run start:live` 使用其他端口。

文字输入使用真实模型进行证据审核和慢思考，审核后的文本通过真实 TTS 播放。点击发送问题时浏览器启用音频。点击“开始语音”后，浏览器向本机后端发送 16 kHz PCM；后端接火山连续 ASR 和实时对话，回答通过浏览器播放。使用耳机可以减少回声。

真实模式会将输入发送到 `.env` 指定的现有模型和语音服务。`NEXUS_LOCAL_WORLD=1` 才会读取真实 World；默认值为 `0`。LangSmith 使用 `.env` 中的开关。Chat 深入研究保持关闭，只有合法的服务主体和全部连接字段齐备后才可启用。

配置了 world 读取身份时，小抄的公司背景来自 world 公司上下文（各对象最近一条进展记录，标为未确认）；`config/company-progress.md` 只在未配置 world 时作为公司背景。配置 `BOCHA_API_KEY` 后，会中慢脑先生成三个搜索词组，并行执行一轮联网搜索，再结合已有资料回答。配置和真实探测命令见[配置说明](docs/configuration.md)。

```sh
npm run smoke:live
npm run smoke:live -- --voice
```

真实探测仅使用公开合成测试句。第二条额外检查实时语音握手。探测不采集麦克风，不读取 World，不加入会议。浏览器麦克风、自然多人对话及真实参会听感需要单独验证。

## 目录与依赖

| Workspace | 职责 | 主要依赖 |
| --- | --- | --- |
| `apps/local` | HTTP/WebSocket 测试台、浏览器收音与播放、离线夹具 | meeting、dialogue、knowledge、session、config |
| `apps/feishu` | 原会中快慢脑运行入口、原生字幕和名单中继启动器 | meeting、dialogue、knowledge、feishu、session、config |
| `packages/meeting` | 两个入口共用的会中装配函数 | dialogue、observability、session |
| `packages/dialogue` | FastSlowAgent、实时对话、慢思考、打断、纠正、人设提示词 | knowledge、observability、session、ws |
| `packages/knowledge` | 常驻简报、资料包、术语与热词、会议材料与附件 | pdfjs-dist、fflate、saxes |
| `packages/feishu` | 音频、字幕、名单与中继、会议身份、摄像头与自动入会扩展 | knowledge、session |
| `packages/observability` | LangSmith、Langfuse、轮次追踪、模型执行记录、Prompt 管理 | langsmith、@langfuse/*、@opentelemetry/sdk-node |
| `packages/session` | MeetingSession、内存投影存储、持久化引擎、ASR/TTS、WorldReader | ws、Node 标准库 |
| `packages/config` | 根目录 `.env` 解析和必需字段检查 | Node 标准库 |

`FastSlowAgent` 保留来源基线的业务行为。本地程序通过构造参数注入输入、检索、模型与播放器。文字适配器逐字合成审核结果；语音适配器使用原 `RealtimeDialog`。离线夹具明确标为 mock，不代表模型质量或真实参会验收。

会后 Worker 位于 `after-meeting/`，沿用 Nexus main 的飞书来源校对、纪要交付和受控 World 回流。仓库不包含 Recall 服务、旧 Google Meet 服务入口和生产登录资料。少量旧 VoiceLoop 等模块属于源文件的传递导入闭包，保留其源码用于行为兼容；本地入口和飞书快慢脑入口均由 `FastSlowAgent` 编排回答。

[核心架构图](.archify/architecture-fastslow-20261102-200141/fastslow-architecture.html)说明输入、Agent、证据审核、慢思考、模型语音和事件存储的边界。图中的可核查源码引用固定在来源提交；本地测试台和包路径映射为本次工作区产物。HTML 可单独打开。

整套模型输入分块、本场简报覆盖与材料开关、受控调用目录及实际输入查看，见[输入调试](docs/input-debugging.md)。本地页面和飞书控制API各有入口；真实平台/飞书验收另记，不把合成测试当上线。

## 配置与凭证

根目录 `.env` 是运行配置入口。进程环境变量优先于文件。配置只读入后端，状态接口返回开关状态。`.env` 权限为 `600`，已由 Git 忽略。

| 字段组 | 当前配置与用途 |
| --- | --- |
| `MEETING_MODEL_API_KEY`、`MEETING_MODEL_BASE_URL` | 从授权配置文件导入，供模型调用 |
| `VOLC_SPEECH_API_KEY`、ASR/TTS resource ID | 从授权配置文件导入，供语音调用 |
| `MEETING_WORLD_URL` | world 服务的地址，只写 origin，如 `https://world.example.com`；本机验收环境可用 `http://localhost:<端口>`。读和会后回流共用 |
| `MEETING_WORLD_READ_TOKEN` | 从授权配置文件导入；本地读取由 `NEXUS_LOCAL_WORLD` 控制 |
| `LANGSMITH_*` | 从授权配置文件导入；离线模式不启用追踪 |
| `LANGFUSE_*` | Langfuse 云追踪，`LANGFUSE_TRACING=true` 且成对密钥齐备时启用；与 LangSmith 各自按明确配置开启 |
| `NEXUS_LANGFUSE_PROMPTS` | 显式 `true` 开启本场测试模板读取；复用授权 Langfuse 配置，独立于追踪开关；见[提示词实验](docs/managed-prompts.md) |
| `NEXUS_CONTROL_TOKEN`、`NEXUS_CAMERA_TOKEN` | 独立随机生成，供飞书本机控制和画面读取 |
| `VOLC_REALTIME_API_KEY`、实时应用字段 | 来源文件未提供；当前可使用 `VOLC_SPEECH_API_KEY` 的原有回退方式 |
| `CHAT_*`、`INTERNAL_CHAT_TOKEN` | 来源文件未提供，保持空值；`NEXUS_DEEP_THINK=off` |
| `NEXUS_SENSITIVE_RULES` | 可填写现有规则文件路径；未配置时报告规则缺失 |
| `NEXUS_STORAGE_BACKEND`、`POSTGRES_APP_URL(_FILE)`、`POSTGRES_MIGRATION_URL(_FILE)` | 外部 PostgreSQL 权威存储接入：直值与 secret-file 同用途互斥，预检脱敏输出；语义见[配置说明](docs/configuration.md) |

`MEETING_MODEL`、`MEETING_REASONING_EFFORT`、`VOLC_TTS_SPEAKER` 作为导入字段保留。当前快慢脑的实际模型、推理级别和音色沿用对应代码及 `NEXUS_SLOW_MODEL`、`VOLC_REALTIME_SPEAKER` 的设置。字段用途见 [配置说明](docs/configuration.md)。

存储改造按[执行方案](docs/realtime-persistence-execution-plan.md)分切片推进：会议事件权威存储为独立管理的外部 PostgreSQL，进程内只保留有界内存投影，禁止内嵌 SQLite 作为权威存储。当前已实现并完成离线测试：配置与 TLS 预检、真实 `pg` 驱动、schema 迁移与校验、owner fence/续租、事件/字幕来源/checkpoint/receipt 原子提交、HTTP durable 等待及手工批准的 cutover。真实隔离 PostgreSQL 验收、备份恢复演练与生产部署仍待获批数据库角色和 secret-file。

## 会议资料和会后 Worker

- 会邀必须匹配当前飞书会议实例。日程尚未匹配时，首轮在约 20 秒内重试。日程匹配后，首版小抄最多再等附件预读 20 秒，超时保留读取状态。会邀附件沿用 Nexus 专用资料身份。支持 8 MiB 以内的 DOCX、文字 PDF、PPTX 和 XLSX。Excel 只读取可见工作表的单元格，标明公式缓存值和未套用显示格式的数值。图片、图表和扫描内容仍标为未读取。在线文档与附件共用最多 6 份的预读上限。优先预读会邀直接关联的文档和可读附件，再读描述里的链接和会中共享文档。
- `npm run start:after-meeting -- <参数>` 启动独立会后 Worker。可用 `--meeting-id` 运行单场，或用 `--events-pg-url-file` 与 `--events-pg-account` 从账户受限的 PostgreSQL 读取新绑定。PostgreSQL 事件读取使用独立只读账号和 TLS。旧 `--events-db` 入口仍可用，两种事件源不能混用。实际散会由飞书状态确认。
- 会后优先等飞书智能纪要，按议题校对逐字稿后再整理。决定、待办和未决项分开，保留原文依据。正式发布和 World 写入默认关闭。World 的凭据、来源绑定和试点范围按 [会后回流说明](after-meeting/README.md) 单独配置。

## 验证命令

```sh
npm run check
npm test
# 仅使用获批的隔离数据库；缺少 allowlist 或 URL 时本命令明确失败
NEXUS_TEST_POSTGRES_ALLOW=isolated-nexus-test \
  NEXUS_TEST_POSTGRES_MIGRATION_URL_FILE=/run/secrets/nexus-test-migration-url \
  NEXUS_TEST_POSTGRES_APP_URL_FILE=/run/secrets/nexus-test-app-url \
  npm run test:postgres
npm run smoke:browser
```

`npm test` 运行当前抽离版本的行为检查，包含快答审核、慢思考、停止、清空、音频回执和既有稳定规则测试。自动测试不读取真实 `.env`，不调用真实模型和语音，不读取个人登录态。浏览器检查使用独立临时 profile，仅访问本地服务。macOS 默认使用已安装的 Google Chrome；其他系统通过 `CHROME_PATH` 指定浏览器。

## 飞书入口

```sh
npm run start:feishu
npm run relay:native -- <meeting_id> <meeting_no>
npm run relay:roster -- <meeting_id> <meeting_no>
```

飞书入口要求 Linux、PulseAudio、已配置的 `MeetingAudio`/`NexusMic`/`NexusMicrophone` 音频设备和专用 Chromium 身份。未设置 `NEXUS_MEETING_NO` 时保持等待邀请；也可在 `.env` 填写初始目标。启动器将扩展写入 `.runtime/feishu/`，扩展需由该环境的 Chromium 加载。控制端口为 `127.0.0.1:14682`。

`npm run start:watcher` 启动日程、私聊链接、邀请卡片和会中呼叫监听。容器启动器会自动启动它。

中继只连接本机控制端口。`NEXUS_FEISHU_CONFIG_DIR` 指向独立 Nexus CLI 身份目录；程序保留原有身份校验。`NEXUS_LARK_CLI` 指定关联文档 reader 使用的 CLI。浏览器登录态、CLI OAuth、虚拟设备和生产容器镜像需要运行环境提供，本次没有复制这些身份或启动真实飞书会议。

## 来源

本仓库由内部会中快慢脑代码抽离而来，发布前做过脱敏；内部的发布记录、校验清单和验证日志没有包含在公开版本里。部署步骤见 [部署说明](docs/deployment.md)。


## 许可证

本仓库以 [MIT 许可证](LICENSE) 发布。`packages/dialogue/src/vendor/` 下打包的第三方代码和模型资源沿用各自的许可证，见该目录里的许可文件。
