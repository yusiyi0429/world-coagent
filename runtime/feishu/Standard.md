# 工程规范

以本仓库实际目录、语言和运行入口为准。授权、TDD、诊断与交付流程见 [AGENTS.md](AGENTS.md)。范围为新增或实质修改的代码；未触及的代码保持原样，不为套用本规范批量搬迁、重排或补注释。

## 结构与运行

| 路径 | 职责 |
| --- | --- |
| `server/` | Google Meet Demo 的 HTTP 服务、会议状态、模型、语音及本体读取 |
| `client/` | 浏览器控制页、音频播放页及样式，使用原生 JavaScript、HTML 和 CSS |
| `feishu-client/` | 飞书独立参会端、转录与听众核对、唤醒、回答编排、播放及观测 |
| `feishu-client/genui-build/` | OpenUI 解析器的独立构建入口 |
| `feishu-client/vendor/` | 已打包的外部代码、模型资源及许可证 |
| `decision-service/` | 独立的 StartLux 分类服务实验；启用条件和验证边界见其 README |
| `test/` | Node 行为测试、协议替身与测试夹具 |
| `tools/` | 探测、评测、运维和本机辅助工具，包含 JavaScript、Python、shell 与 Swift |
| `assets/` | 静态资源 |

主服务和参会端使用 **JavaScript ES 模块**，不是 TypeScript 项目。Node 端和测试使用 `.mjs`，浏览器脚本使用 `.js`。Node 版本、依赖和运行命令以根目录 `package.json` 与 `package-lock.json` 为准，使用 npm 安装锁定依赖。

主服务直接运行源码，不需要 TypeScript 编译或 `dist`。会议事件的权威存储为独立管理的外部 PostgreSQL，应用进程内只保留有界内存投影，不内嵌 SQLite 作为权威存储；方案与切换路径见 [docs/realtime-persistence-execution-plan.md](docs/realtime-persistence-execution-plan.md)。测试默认使用内存投影，不依赖数据库。

## 模块职责与依赖

沿用现有按职责拆分的模块，不引入原仓库的 `src/domain`、`src/application`、`src/adapters` 目录或强制三层迁移。

- 状态与规则模块负责会议状态、转录上下文、提问与取消条件；纯规则尽量不依赖网络、数据库、环境变量或真实时钟。
- 编排模块负责步骤顺序、预算、幂等、超时、取消及未知结果处理。外部能力沿用现有函数参数、构造参数或适配器对象注入方式，不为 JavaScript 额外建立 TypeScript 接口。
- 外部适配模块负责 HTTP、WebSocket、模型、语音、本体、飞书与数据库协议，以及外部字段到内部对象的转换和边界校验。
- 运行入口负责读取配置、装配依赖、启动及关闭资源。模块导入不自动发起业务请求或加入会议。
- 新模块放在实际使用它的服务目录内，按业务职责命名。跨服务共享逻辑前先核实语义和生命周期一致，不为目录对称迁移代码。
- 修改模块接口时检索所有调用方，同步更新测试和夹具；替代实现确认无调用后删除。
- 外部协议字段、错误码和状态取值以实际调用方及测试为准。HTTP 状态映射留在 HTTP 边界，不把供应商字段扩散成业务规则。

## 抽象与可读性

### 抽象

- 提取函数应有独立业务职责、使调用处更清晰、隔离外部依赖或复用现有逻辑的依据；仅转发或改名的包装直接内联。
- 无状态规则写成函数。持有连接、定时器、缓存等生命周期资源，或聚合共享依赖的服务，沿用相邻模块的 class 或工厂函数模式。
- 多阶段状态使用有明确取值的 `kind` 或 `status` 字段，避免多个布尔值产生无效组合；在状态进入边界验证取值并测试分支，不使用 TypeScript 的 `never` 穷尽检查。
- 共享逻辑放进所属业务模块，按职责命名，不建 `utils`、`helpers`、`common` 一类收纳文件。
- 优先复用现有模块和 Node 标准库。新增依赖须有当前需求，不为类型、格式化或简单校验引入新工具链。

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
- 文件名、缩进、引号和空格沿用相邻模块，语句保留分号。不为统一风格批量修改无关文件。
- 默认 `const`，需要重赋值时使用 `let`。使用严格相等，明确区分缺失、零、`false` 与空字符串。
- 对象与数组使用字面量。仅在缺失值需要默认值时使用 `??`；确实要把所有假值视为空时才使用 `||`。
- 参数和返回值使用普通 JavaScript 对象，不写 `interface`、`type`、类型注解、`import type`、`as`、`satisfies` 或非空断言等 TypeScript 语法，也不为此引入 `tsconfig.json` 或编译步骤。
- 外部 JSON、HTTP 请求、WebSocket 消息、环境变量和模型输出在进入业务逻辑前做运行时校验。沿用当前模块的解析函数、守卫和已安装依赖，检查对象形状、字段类型、取值范围与大小；不把 `JSON.parse` 成功当成契约有效，不强制引入 TypeBox。
- 内部对象的可变性由实际共享方式决定；`const` 不等于对象只读，需要运行时冻结时显式实现，不假设存在 `readonly` 保护。
- 自有代码抛出 `Error` 或子类。捕获后判断异常形状，转换异常保留 `cause`；可预期失败沿用已有状态或错误协议，不返回默认成功值。
- Promise 由 `await`、返回值或有错误处理和关闭路径的后台机制接管。后台失败不得变成未处理拒绝，也不得伪造业务成功。
- 流、模型和工具调用沿用 `AbortSignal` 传递取消。连接、定时器和会话经 `finally` 或生命周期方法释放；取消不能报告成功，超时和重试遵守业务契约。
- 迟到的转录、模型输出和播放回执须核对所属会议、上下文或任务代次，不能复活已取消或被替代的回答。
- 供应商 API 和 SDK 以实际安装版本为准；浏览器端不导入 Node 专用模块或服务端凭据。

Python、shell 与 Swift 仅在已有服务或工具的职责内维护，不把主服务改成其他语言，也不为文档约定新增打包体系。

## 观测与 LangSmith、Langfuse

- 慢思考实际请求记录位于 [packages/meeting/src/model-execution.mjs](packages/meeting/src/model-execution.mjs)，公共事件映射位于 [packages/meeting/src/turn-tracer.mjs](packages/meeting/src/turn-tracer.mjs)。两者不加载平台 SDK；平台模块独立配置与适配同一执行事实。快照、权限与未验边界见候选说明（内部文档，未包含在公开版本）。
- 仅为真实执行创建节点，沿用当前 Thread、Turn、Span 关联和 `model:*`、`retrieve:*`、`tool:*`、`agent:nexus-meeting` 命名；新增节点同步更新相关测试。
- 追踪由业务事件驱动，上传不阻塞回答；后端故障与业务结果分开处理，队列、超时和关闭路径保持有界。
- 仅在 `LANGSMITH_TRACING=true` 且存在 key 时加载并启用 SDK；关闭时不上传。
- 整套慢脑输入分块位于 `model-context.mjs`，本场材料控制位于 `input-controls.mjs`；角色、来源、发前权限与过滤不因调试放宽。实际发送位置、裁剪与设置修订随同次执行捕获，查看时不重建；范围与恢复契约见[输入调试](docs/input-debugging.md)。
- 本场 Prompt 读取与编译位于 [packages/meeting/src/managed-prompts.mjs](packages/meeting/src/managed-prompts.mjs)，默认底稿保留单一来源；显式版本/测试标签、生效时点和回退见[提示词实验](docs/managed-prompts.md)。读取开关独立于追踪，成功版本才绑定官方 generation.prompt，失败使用内置并留证据。
- Langfuse 上报位于 [packages/meeting/src/langfuse-trace.mjs](packages/meeting/src/langfuse-trace.mjs)，行为约束由 [test/langfuse-trace.test.mjs](test/langfuse-trace.test.mjs) 验证。仅在 `LANGFUSE_TRACING=true` 且成对密钥齐备时启用；OTel 观测沿用同一命名规则与用量口径，`session.id` 对应会议线程。当前保留 LangSmith 和 Langfuse，各自按明确配置启用；不强制双传，不自动移除任一平台。
- 输入输出只记录获准处理的内容，凭据不得进入追踪。用量与延迟以真实服务事件为依据，不估算缺失数据，不把模型首包当作参会人听到声音。

## 配置与文档

真实配置只放在运行环境或权限受限的配置文件；POSIX 凭据文件权限为 600。`.env.example` 只含占位值。云端配置字段保存原始值，避免将 shell 引号存成值的一部分。

凭据、浏览器登录态和业务导出不进入 Git、镜像或日志，也不暴露给浏览器脚本。`.gitignore` 不保护已跟踪凭据。各参会端、分类实验和其他项目使用独立配置、数据与生命周期，不复用个人授权或擅自重启其他服务。

正式新文档使用小写英文连字符文件名；既有入口及用户指定的 `Standard.md` 保留名称。中文使用短句、具体动词与统一术语。实现完成、测试替身、真实调用和会议验收分开表述；当前入口和验证边界以对应模块文档为准。

## 验证入口

- 安装与完整 Node 行为测试：`npm ci --workspaces=false`、`npm test`。测试直接导入源码，不要求先生成 `dist`。
- 单项行为测试：`node --test test/<名称>.test.mjs`。使用 `node:test` 和 `node:assert/strict`，沿用已有依赖注入与协议替身。
- JavaScript 语法检查：`node --check <文件.mjs或文件.js>`；shell 脚本按实际解释器使用 `sh -n` 或 `bash -n`。
- 仅修改 OpenUI 解析器构建入口或其依赖时，在 `feishu-client/genui-build/` 内按其锁文件安装依赖并执行 `npm run build`，核对生成的 `feishu-client/vendor/openui-parser.mjs` 和许可证。
- Python、Swift 和独立分类服务按对应工具或服务入口验证，不将其真实推理、下载或部署混入默认 Node 测试。
- 测试不读取真实 `.env`、个人浏览器配置或业务数据库，不自动入会或调用收费服务。真实产品验证单独记录入口、授权身份、资源及结果。
- 文档变更核对路径、引用和命令，并执行 `git diff --check`；本仓库没有 `scripts/verify.sh`、独立 lint 或 TypeScript 类型检查入口。
- 核对真实退出码，不以 `head`、`tail` 等管道末端的退出码代替检查结果。原型与临时资料放独立目录，不将其他工作区绝对路径混入正式运行入口。
