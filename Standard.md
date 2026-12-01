# 工程规范

以本仓库实际目录、语言和运行入口为准。授权、TDD、诊断与交付流程见 [AGENTS.md](AGENTS.md)。范围为新增或实质修改的代码；未触及的代码保持原样，不为套用本规范批量搬迁、重排或补注释。

## 结构与运行

| 路径 | 职责 |
| --- | --- |
| `apps/feishu/` | 飞书会中进程：入会、控制端口、装配会中各模块 |
| `apps/local/` | 本地离线测试台，浏览器页面在 `public/` |
| `apps/ptt-client/` | 会议室 Mac 上的按键说话助手（Node 与 Swift），经 SSH 中继控制会中进程 |
| `packages/meeting/` | 会中装配：两个入口共用的模型、追踪与 `FastSlowAgent` 装配函数 |
| `packages/dialogue/` | 实时对话：唤醒与取题、快答、慢答与慢答队列、打断、纠正、播放记录、人设提示词 |
| `packages/knowledge/` | 公司知识：常驻简报、每题资料包、术语与热词、会议材料与附件 |
| `packages/feishu/` | 飞书平台适配：音频、字幕、名单、中继、会议身份；浏览器扩展脚本在 `src/camera/`、`src/autojoin/` |
| `packages/observability/` | 追踪与执行记录：LangSmith、Langfuse、轮次追踪、模型执行记录、Prompt 管理 |
| `packages/session/` | 会话事件、持久化、语音、World 读取 |
| `packages/config/` | 环境变量与配置解析 |
| `packages/world/` | world 接入层：唯一知道 world 路径、请求头、超时和错误模型的地方（TypeScript） |
| `packages/claims/` | 结论候选 `Claim` 及会后候选判定规则（TypeScript） |
| `after-meeting/` | 会后纪要、对象关联与 World 回流 |
| `config/` | 手工维护的配置资料 |
| `db/migrations/` | PostgreSQL 迁移 |
| `deployment/` | 镜像、Compose 与发布脚本；`base.Dockerfile` 从公共镜像构建会中基础镜像 |
| `scripts/` | 检查、预检、冒烟与运维脚本 |
| `test/`、`test-integration/` | Node 行为测试；集成测试需要 PostgreSQL 或运行中的 world |
| `docs/` | 配置、部署、调试文档与重构方案 |

Node 端代码使用 ES 模块，现有文件是 `.mjs`，新模块可以写成 `.ts`（见下文 TypeScript 一节）。浏览器脚本和注入浏览器的扩展脚本保持 `.js`。Node 版本、依赖和运行命令以根目录 `package.json` 与 `package-lock.json` 为准，使用 npm 安装锁定依赖。

Node 直接运行源码，`.ts` 由 Node 的类型擦除执行，不需要编译或 `dist`。会议事件的权威存储为独立管理的外部 PostgreSQL，应用进程内只保留有界内存投影，不内嵌 SQLite 作为权威存储；方案与切换路径见 [docs/realtime-persistence-execution-plan.md](docs/realtime-persistence-execution-plan.md)。测试默认使用内存投影，不依赖数据库。

## 模块职责与依赖

沿用现有按职责拆分的模块，不引入原仓库的 `src/domain`、`src/application`、`src/adapters` 目录或强制三层迁移。

- 状态与规则模块负责会议状态、转录上下文、提问与取消条件；纯规则尽量不依赖网络、数据库、环境变量或真实时钟。
- 编排模块负责步骤顺序、预算、幂等、超时、取消及未知结果处理。外部能力沿用现有函数参数、构造参数或适配器对象注入方式。
- 外部适配模块负责 HTTP、WebSocket、模型、语音、本体、飞书与数据库协议，以及外部字段到内部对象的转换和边界校验。
- 运行入口负责读取配置、装配依赖、启动及关闭资源。模块导入不自动发起业务请求或加入会议。
- 新模块放在实际使用它的服务目录内，按业务职责命名。跨服务共享逻辑前先核实语义和生命周期一致，不为目录对称迁移代码。
- 包之间只按以下方向依赖，`npm run check` 拦截反向导入：`meeting` → `claims`、`dialogue`、`observability`、`session`；`dialogue` → `knowledge`、`observability`、`session`；`knowledge` → `world`；`feishu` → `knowledge`、`session`；`session`、`claims` → `world`；`observability`、`world`、`config` 不依赖其他包。`apps/`、`after-meeting/`、`scripts/`、测试可以依赖任何包，包不依赖它们。
- 修改模块接口时检索所有调用方，同步更新测试和夹具；替代实现确认无调用后删除。
- 外部协议字段、错误码和状态取值以实际调用方及测试为准。HTTP 状态映射留在 HTTP 边界，不把供应商字段扩散成业务规则。

## 抽象与可读性

### 抽象

- 提取函数应有独立业务职责、使调用处更清晰、隔离外部依赖或复用现有逻辑的依据；仅转发或改名的包装直接内联。
- 无状态规则写成函数。持有连接、定时器、缓存等生命周期资源，或聚合共享依赖的服务，沿用相邻模块的 class 或工厂函数模式。
- 多阶段状态使用有明确取值的 `kind` 或 `status` 字段，避免多个布尔值产生无效组合；在状态进入边界验证取值并测试分支；`.ts` 模块用联合类型表达取值。
- 共享逻辑放进所属业务模块，按职责命名，不建 `utils`、`helpers`、`common` 一类收纳文件。
- 优先复用现有模块和 Node 标准库。新增依赖须有当前需求。类型检查用 TypeScript，格式与静态检查用 Biome，不再引入同类工具。

### 可读性与命名

- 先用卫语句处理异常和边界，主路径保持在最外层缩进。
- 一行一个语句，变量逐行声明。复杂条件使用 `if` 或 `switch`，三元表达式只用于单层二选一。
- 长表达式拆成有业务含义的中间变量；单行约 120 字符内，超出时按参数、属性或链式调用分行。
- 有业务含义的阈值和协议常量使用具名常量，来源与约束记录在相关文档或测试中。
- 参数超过三个，或多个同类型参数容易混淆时，优先使用具名对象参数。
- 新文件先放导出入口，再放内部步骤。函数或文件明显过长时检查是否混合职责，不为行数指标机械拆分；单文件超过 2000 行时按 AGENTS.md 审查职责边界。
- 业务术语沿用相邻模块和相关 README；本仓库没有 `CONTEXT.md`，不引用不存在的术语表。
- 类使用 PascalCase，函数和变量使用 camelCase，模块级常量使用 CONSTANT_CASE。外部协议字段和数据库列名保留原契约。
- 函数以动词开头，布尔值以 `is`、`has`、`can`、`should` 开头，计量值带单位，如 `timeoutMs`、`maxBytes`、`budgetChars`。
- 使用可独立理解的名称，避免 `result2`、`tmp` 等无法说明业务含义的名字。

## 注释与契约说明

遵循 [AGENTS.md](AGENTS.md)：新增和实质修改的代码使用命名、职责与测试表达意图，不新增代码注释，也不要求为既有函数补齐 JSDoc。外部协议特殊行为、安全约束、取值来源和已知限制写入相关 README 或契约文档；既有注释与代码不符时同步修正或删除。

## JavaScript

- 使用 ES 模块和命名导出。Node 相对导入保留实际 `.mjs` 后缀，浏览器导入保留实际 `.js` 后缀；ES 模块自带严格模式。
- 缩进、引号、空格和换行由 Biome 格式化决定（`biome.json`），不手工调整。
- 默认 `const`，需要重赋值时使用 `let`。使用严格相等，明确区分缺失、零、`false` 与空字符串。
- 对象与数组使用字面量。仅在缺失值需要默认值时使用 `??`；确实要把所有假值视为空时才使用 `||`。
- 外部 JSON、HTTP 请求、WebSocket 消息、环境变量和模型输出在进入业务逻辑前做运行时校验。沿用当前模块的解析函数、守卫和已安装依赖，检查对象形状、字段类型、取值范围与大小；不把 `JSON.parse` 成功当成契约有效，不强制引入 TypeBox。
- 内部对象的可变性由实际共享方式决定；`const` 不等于对象只读，需要运行时冻结时显式实现，不假设存在 `readonly` 保护。
- 自有代码抛出 `Error` 或子类。捕获后判断异常形状，转换异常保留 `cause`；可预期失败沿用已有状态或错误协议，不返回默认成功值。
- Promise 由 `await`、返回值或有错误处理和关闭路径的后台机制接管。后台失败不得变成未处理拒绝，也不得伪造业务成功。
- 流、模型和工具调用沿用 `AbortSignal` 传递取消。连接、定时器和会话经 `finally` 或生命周期方法释放；取消不能报告成功，超时和重试遵守业务契约。
- 迟到的转录、模型输出和播放回执须核对所属会议、上下文或任务代次，不能复活已取消或被替代的回答。
- 供应商 API 和 SDK 以实际安装版本为准；浏览器端不导入 Node 专用模块或服务端凭据。

## TypeScript

- 新模块和被拆分、实质重写的模块写成 `.ts`；未触及的 `.mjs` 保持原样，不为转换而转换。
- `packages/knowledge/src` 与 `packages/dialogue/src` 已全部是 `.ts`，`npm run check` 拦住其中新出现的 `.mjs`、`.js`。
- 只用可擦除的语法：不写 `enum`、`namespace`、参数属性和 `import =`。`tsconfig.json` 打开了 `erasableSyntaxOnly`，类型检查会拦住它们。
- 相对导入写实际后缀，包括 `.ts`。`.mjs` 可以导入 `.ts`，因此可以逐个模块迁移。
- 仅类型的导入写 `import type`（`verbatimModuleSyntax`）。
- 外部数据在边界解析成类型化对象，内部信任类型，不重复防御。

Python、shell 与 Swift 仅在已有服务或工具的职责内维护，不把主服务改成其他语言，也不为文档约定新增打包体系。

## 观测与 LangSmith、Langfuse

- 慢思考实际请求记录位于 [packages/observability/src/model-execution.mjs](packages/observability/src/model-execution.mjs)，公共事件映射位于 [packages/observability/src/turn-tracer.mjs](packages/observability/src/turn-tracer.mjs)。两者不加载平台 SDK；平台模块独立配置与适配同一执行事实。快照、权限与未验边界见候选说明（内部文档，未包含在公开版本）。
- 仅为真实执行创建节点，沿用当前 Thread、Turn、Span 关联和 `model:*`、`retrieve:*`、`tool:*`、`agent:nexus-meeting` 命名；新增节点同步更新相关测试。
- 追踪由业务事件驱动，上传不阻塞回答；后端故障与业务结果分开处理，队列、超时和关闭路径保持有界。
- 仅在 `LANGSMITH_TRACING=true` 且存在 key 时加载并启用 SDK；关闭时不上传。
- 整套慢脑输入分块位于 `model-context.ts`，本场材料控制位于 `input-controls.ts`；角色、来源、发前权限与过滤不因调试放宽。实际发送位置、裁剪与设置修订随同次执行捕获，查看时不重建；范围与恢复契约见[输入调试](docs/input-debugging.md)。
- 本场 Prompt 读取与编译位于 [packages/observability/src/managed-prompts.mjs](packages/observability/src/managed-prompts.mjs)，默认底稿保留单一来源；显式版本/测试标签、生效时点和回退见[提示词实验](docs/managed-prompts.md)。读取开关独立于追踪，成功版本才绑定官方 generation.prompt，失败使用内置并留证据。
- Langfuse 上报位于 [packages/observability/src/langfuse-trace.mjs](packages/observability/src/langfuse-trace.mjs)，行为约束由 [test/langfuse-trace.test.mjs](test/langfuse-trace.test.mjs) 验证。仅在 `LANGFUSE_TRACING=true` 且成对密钥齐备时启用；OTel 观测沿用同一命名规则与用量口径，`session.id` 对应会议线程。当前保留 LangSmith 和 Langfuse，各自按明确配置启用；不强制双传，不自动移除任一平台。
- 输入输出只记录获准处理的内容，凭据不得进入追踪。用量与延迟以真实服务事件为依据，不估算缺失数据，不把模型首包当作参会人听到声音。

## 配置与文档

真实配置只放在运行环境或权限受限的配置文件；POSIX 凭据文件权限为 600。`.env.example` 只含占位值。云端配置字段保存原始值，避免将 shell 引号存成值的一部分。

凭据、浏览器登录态和业务导出不进入 Git、镜像或日志，也不暴露给浏览器脚本。`.gitignore` 不保护已跟踪凭据。各参会端、分类实验和其他项目使用独立配置、数据与生命周期，不复用个人授权或擅自重启其他服务。

正式新文档使用小写英文连字符文件名；既有入口及用户指定的 `Standard.md` 保留名称。中文使用短句、具体动词与统一术语。实现完成、测试替身、真实调用和会议验收分开表述；当前入口和验证边界以对应模块文档为准。

## 验证入口

- 安装与完整 Node 行为测试：`npm ci`、`npm test`。测试直接导入源码，不要求先生成 `dist`。
- 单项行为测试：`node --test test/<名称>.test.mjs`。使用 `node:test` 和 `node:assert/strict`，沿用已有依赖注入与协议替身。
- world 契约测试：`npm run test:world`，需设置 `WORLD_CONTRACT_URL`、`WORLD_CONTRACT_READ_TOKEN_FILE` 与 `WORLD_CONTRACT_SOURCE_TOKEN_FILE`（只读身份与已绑定来源的服务身份的令牌文件）；未设置 URL 时跳过。会向该 world 提交并更正一条来源导入，跑一遍飞轮验收场景（`test-integration/flywheel.test.mjs`：合成会议 → 会后回流 → 下一场小抄带上该事实 → 本地测试台提问），再跑会中线索场景（`test-integration/flywheel-clues.test.mjs`：纪要没选中的一句经会中线索复核后回流并读回），每次多写三条事实，只对本机或验收环境运行。
- 语法、导入、循环依赖与包依赖方向检查：`npm run check`；类型检查：`npm run typecheck`；静态检查：`npm run lint`。CI 依次执行 `npm test` 和这三项。
- 格式化：`npm run format`。
- shell 脚本按实际解释器使用 `sh -n` 或 `bash -n`；Swift 按 `swiftc` 验证。
- 测试不读取真实 `.env`、个人浏览器配置或业务数据库，不自动入会或调用收费服务。真实产品验证单独记录入口、授权身份、资源及结果。
- 文档变更核对路径、引用和命令，并执行 `git diff --check`。
- 核对真实退出码，不以 `head`、`tail` 等管道末端的退出码代替检查结果。原型与临时资料放独立目录，不将其他工作区绝对路径混入正式运行入口。
