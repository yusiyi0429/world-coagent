# 实时链路隔离与外部持久化：最终执行方案（唯一文档）

> 状态：已批准执行的方案基线。源码核查基线 commit `24ad6862845d4a34c2edd9045adf4d0e53026e08`。
> 本文档是本次改造的唯一方案来源；实现切片（ticket）定义见第 10 节，各切片以此文档为契约。

## 1. 目标与既定决策

同时解决两个问题：数据库与业务 I/O 不再阻塞实时控制链路；持久化具备外部权威数据库、版本化迁移与可核对切换路径。用户已明确四项决策：

1. **“独立 Worker”的含义与取舍**：此前提案中的 Worker 指 `worker_threads.Worker`（同进程内独立 JS 线程与事件循环，非独立服务）。经复核，事故根因是同步 `node:sqlite` 阻塞；改用异步 PostgreSQL 驱动后，数据库等待本身不再阻塞事件循环。按 KISS/YAGNI，**首版不引入 Worker**：持久化引擎以异步驱动 + 注入式接口（Seam）实现，接口保持不变，将来若实测存在批量序列化 CPU 阻塞，再在该接口后替换为 Worker，调用方无需改动。
2. **删除旧 SQLite writer**：线上写入路径、默认测试中的 `node:sqlite` 全部移除；不保留双写、不保留“故障回退写 SQLite”。迁移用途仅允许独立、离线、只读的 legacy importer，不得被运行时导入。删除的是写入代码路径，旧数据文件的保留与销毁按第 8 节迁移治理单独执行。
3. **消息模型区分 user / assistant / tool**：现有 `events.payload` 无消息角色概念，模型上下文与生命周期事实混在一起。新增显式消息模型（第 4 节），后端与数据库对应设计，事件仍是事实源，消息为派生投影。
4. **核验 provider 契约**：飞书字幕事件/修订身份、实时语音事件、模型 tool-call 语义必须以真实脱敏样本或官方接口定义核验，不得以字段猜测补齐；未核验项显式标记（第 5 节）。

硬约束（不可协商）：

- 独立管理的外部 PostgreSQL 是唯一权威存储；禁止应用内嵌 SQLite 作为权威存储。
- 应用 Compose、发布栈、默认测试不启动项目自带数据库容器。
- 实时线程只操作有界内存投影；HTTP 保存型成功响应必须等待 PostgreSQL 提交确认（receipt）。
- reset、stop、切会、重启恢复不自动重放音频、Chat、入会或未完成问题。
- 有限内存 + 任意长数据库故障 + 无限接收 + 零丢失不可兼得：采用有界接纳与故障关闭，不静默丢弃权威事件，不宣称内存队列具备 crash durability。

依据：内部的容器部署和外部数据库规范。本方案不将“移走 SQLite”等同于宿主机磁盘问题已修复。

## 2. 架构

```text
主线程（事件循环）
├─ 音频 PCM、PTT、stop、FastSlow、HTTP 控制
├─ MeetingStore：同步内存投影（非权威）+ 接纳边界
│    同步保留：event.id / event.seq / revisionOf / reset 边界
└─ PersistenceEngine（异步，注入式驱动接口）
     ├─ 有界队列（按 meeting 独立 lane）
     ├─ receipt 登记 / 查询 / unknown 处理
     └─ 驱动适配（首版异步 pg；接口后可换 Worker，调用方不变）

外部 PostgreSQL（独立管理）
├─ 权威事件、消息模型、receipt、checkpoint、owner lease
└─ 版本化 schema，由独立 migration CLI 管理（应用启动不建表）
```

### 2.1 实时线程允许 / 禁止

允许：有界 payload 验证与复制、ID/seq 分配、增量索引更新。禁止：业务 SQL、同步文件写、全历史 JSON 解析、逐字幕全历史扫描。

`MeetingSession.transcript()/append()/resetContext()` 保持同步返回形状。`events()` 仅访问已加载活动 handle 的投影；历史查询走异步分页 `readEvents()`（此范围变化显式修改调用方与测试）。reset 释放旧 context 的内存，不删除数据库历史。

### 2.2 不新增的能力

首版不引入 Redis/Kafka/通用 outbox/自动主从切换/双写/本地持久 spool；业务文件仅一种受控目录实现；离线 fixture 使用显式 `MemoryPersistence` 且 live/deployed 配置失败时不得回退到它。

## 3. 核心契约

### 3.1 同步接纳的原子性

每个公开变更先生成受限不可变 plan，安装前完成：身份与 generation 校验、字段验证、payload 复制、事件数/字节预算与队列容量预留、requestId/ID/seq 分配。plan 成功后一次性安装事件、revision、capture/current、seenRequests 与 context 索引；拒绝不得留下半状态（“revision 增了但事件没接纳”“任务已开始但 answer.started 未接纳”）。副作用与 observer 在安装后执行；observer 失败不能把已接纳操作伪装成未接纳。`FastSlowAgent.emit` 吞同步回调异常，持久化失败必须走独立状态通道，不能依赖 throw。

### 3.2 accepted / committed / unknown / rejected

| 状态 | 含义 |
|---|---|
| accepted | 进入有界队列并发布内存投影；崩溃可能丢失。实时 ASR 可用此低延迟语义，但状态必须同时暴露 acceptedThroughSeq 与 committedThroughSeq |
| committed | PostgreSQL 确认 COMMIT，或重连查询证明该操作已提交 |
| unknown | COMMIT 后连接丢失、结果不确定。冻结该 meeting 后续写入推进，保留原批次与 receipt，查询或用相同不可变批次重试；未消除前不得跳过缺口继续宣称连续提交 |
| rejected | 接纳前验证/容量失败（无投影变更），或数据库确定拒绝后该 lane 故障关闭（不删除坏事件、不跨缺口继续） |

数据库异常期间 PCM、stop、mute 不等待 SQL；提交滞后超阈值时关闭新问题/PTT down/入会/会中 Chat 接纳并停止自动发言；PTT up、stop、leave 的安全部分始终可执行。不可背压的输入停止记录并暴露 gap 起止与未接纳计数，不伪装零丢失。

### 3.3 seq 语义（显式变更）

现 SQLite seq 全局自增；实际消费点均在同一 meeting 内比较。新契约：**meeting 内单调 seq**，导入保留原 seq 数值与稀疏间隔，新事件从该 meeting 最大 seq+1 起；不承诺跨 meeting 全局顺序。同步分配依赖 hydration high-water 与账户单 writer fence。SQL 用 bigint，转 Number 前必须 `Number.isSafeInteger` 校验。

### 3.4 有界预算（初值，压测后校准）

| 边界 | 初值 |
|---|---|
| 普通待提交队列 | 全局 4096 条且 16 MiB；单 meeting 2048 条且 8 MiB |
| in-flight / unknown | 计入同一预算 |
| 单批次 | 128 事件且 256 KiB |
| 终态控制预留 | 64 条且 256 KiB（普通事件不可占用；耗尽仍先静音并标记未记录） |
| durable 等待者 | 全局 256，超限拒绝新等待，不取消共享事务 |
| 历史读取分页 | 256 条且 512 KiB，独立并发限制 |
| 活动投影 | 单 meeting 5 万事件且 64 MiB 估算预算；进程总预算另设 |

容量统计含对象与副本、重试批次、去重索引、定时器、receipt 缓存。payload 限制用字段白名单与有界遍历计费，禁止先 stringify 再判断大小。diagnostics 允许独立小环有损但必须有 dropped counter。

## 4. 消息模型（user / assistant / tool）

### 4.1 概念划分

| 对象 | 表达什么 |
|---|---|
| Conversation | 一个 meeting context 内的对话序列 |
| Message | user / assistant / tool 三种角色的对话内容 |
| ToolCall | assistant 发起的工具调用及其执行关联 |
| Event | 接纳、停止、失败、播放等生命周期事实（事实源，保持现有事件流不变） |
| Transcript | 会议原始发言、说话人、时间与修订链（来源记录，不机械升格为 user 消息） |

关键语义：

- assistant 发起工具调用与 tool 返回结果必须可关联（tool 结果持有 toolCallId，不以工具名代替调用 ID）。
- 并行工具调用、失败、取消、未知结果分别表达。
- assistant 的“已生成 / 已发送 Chat / 已播放”是不同事件，不能以一条 assistant 消息证明用户已听到。
- 工具返回中引用的人类文字仍是 tool 内容，不升格为 user 指令。
- 模型上下文由后端显式组装（`buildModelContext`），不把全部事件直接当消息发送。

### 4.2 数据库结构

```sql
conversations(
  id uuid PK, meeting_id FK, context_id uuid, created_at
)
messages(
  id uuid PK, conversation_id FK,
  role text CHECK (role IN ('user','assistant','tool')),
  turn_id uuid,            -- 同一问答轮关联
  parent_message_id uuid,  -- tool 消息回指发起它的 assistant 消息
  content jsonb,           -- [{type:'text',text}] 等有界分段
  status text,             -- generated/spoken/sent/failed 等按角色区分
  created_at
)
tool_calls(
  id uuid PK, conversation_id FK,
  caller_message_id FK,    -- assistant 发起消息
  name text, arguments jsonb,
  result jsonb, status text,  -- pending/succeeded/failed/cancelled/unknown
  started_at, finished_at
)
```

### 4.3 派生规则（事件 → 消息）

事件仍是事实源；messages/tool_calls 是 commitBatch 时在同一事务内派生写入的投影，可从事件重建。映射起点（实现时按实际事件流枚举校准）：

- `user`：被采纳的提问文本（answer.started 的 question）、本地输入。
- `assistant`：answer.generated / 会中回复文本。
- `tool` + `tool_calls`：retrieve（检索）、slowBrain（慢思考）、visualGen（板书）、factCheck 等调用的请求与结果，从对应 `fastslow.*` 事件与证据事件提取。

映射器（`message-model.mjs`）为纯函数，输入事件数组、输出消息与工具调用行，独立单测。

## 5. Provider 契约核验（实现前置门槛）

不猜测字段。核验对象与方式：

1. **飞书字幕**（`/open-apis/vc/v1/bots/events`）：真实脱敏样本确认——稳定事件 ID / sentence_id / 修订身份；同一句修订的可靠顺序；分页重复、迟到事件、末页 continuation token；token 失效与重启恢复规则；空 poll、限流、权限错误响应。核验前，修订去重不宣称无损（见 6.2 降级）。
2. **实时语音**（volc realtime）：输入/输出/打断/完成事件的完成语义。
3. **模型 API**：role、tool call、流式增量与运行标识。

每个切片中与 provider 相关的解析必须严格校验（未知形状显式报错，不静默吞）。真实样本核验作为独立验收项记录在案；未完成前，相关行为标记 `provider contract unverified`，不得作为无损语义交付。

## 6. HTTP ACK 与字幕协议

### 6.1 响应语义

| 操作 | 新语义 |
|---|---|
| `/native-events` | 200 仅表示该批完整验证后的权威输入、receipt 与 checkpoint 原子提交 |
| 保存型操作（/api/context、/reset 等） | 200/201 等待对应 receipt；503 区分 unavailable / commit_unknown |
| `/api/question` | 202 = 命令已持久接纳，不代表模型完成或已播放 |
| `/join` | 持久接纳后才发布入会意图；ready 与 verified joined 分离 |
| stop / mute / leave | 先执行安全动作；响应分别描述 stopped 与 recording |
| 旧 generation 命令 | 409 STALE_BINDING；历史重复返回原 receipt，不重新作用 |

HTTP 超时/断开只取消该请求的 ACK 等待，不移除共享写。unknown 返回稳定 operationId + 错误码 + retryable，不泄漏 URL/凭据/原始 stderr。

### 6.2 字幕协议 v2

最危险路径：字幕进入内存 seen → 提交等待超时 → relay 重试 → seen 判重 → 返回 200 → cursor 前进但字幕从未持久化。**规则：重复输入绑定原 receipt，重复不等于成功。**

发送方 envelope（未确认页面保留不可变 envelope，失败先重发它；transport correlation ID 与 operationId 分开）：

```js
{ protocolVersion: 2, instanceId, bindingGeneration, ownerEpoch,
  operationId, expectedCheckpointVersion, cursorBefore, cursorAfter, events }
```

接收方顺序：整批验证（含跨会身份）→ 查原 receipt/source item → 复核 generation → 同步接纳 plan → 等待持久化 → 返回原结果。零新增字幕的重复批次仍等待原 receipt。checkpoint 与字幕事件同事务保存；relay 收 200 后才 `cursor.accept()`；重启从持久 checkpoint 恢复。跨页面同一句修订不能仅用 `speaker+sentence+text` hash 去重（合法 A→B→A 会重复文字）——须核对 provider 稳定修订 ID 或可证明发布顺序；未核验前降级：原始页面 durable 保存、字幕投影标记 degraded、不确定修订不进事实纠正；实时 ASR 与 stop 不依赖它恢复。整页先验证；同页 caption 与 materials 的 ACK 范围在 receipt 中明确（materials/roster 可作为可重建投影），不先执行一半副作用再失败重试。

## 7. 代际隔离与恢复（先修竞态，再加 await）

已核查竞态：本地 reset 在真正 reset 前 await，期间新问题可进入；飞书 reset 未停止真正运行的 FastSlow turn；迟到回调读取 mutable 全局 session 可能把旧会议事件写入新会议；earlier summary 无代际保护。

### 7.1 短转换边界（不跨 await）

应用内部 `MeetingBinding`：`{accountId, instanceId, contextId, generation, ownerEpoch, session, abortController}`。reset/切会第一步同步进入 transitioning 并关闭新问题接纳；立即停止旧 FastSlow/fastWake/音频副作用；容量允许时同步安装 context.reset 与新 generation；之后才异步关闭捕获的旧资源、等待 receipt；不得 await 后再经可变 `agent.rt` 关闭新对象。异步 join hydration 用捕获的 transition token，发布前 CAS 校验；旧句柄 drain，未提交旧事件不移入新 session。

### 7.2 回调归属

模型、ASR、earlier summary、materials、onChat、board 回调的来源身份在**任务创建时**捕获。旧 generation 的播放/展示/纠错/context 更新被抑制；允许的晚到审计事件写回来源会议并带 stale 标记，不写入新会议。`resetEarlier()` 增加 generation token；旧 Promise 的 then/catch/finally 均校验（finally 不得清除新任务的 busy 状态）。

### 7.3 恢复

恢复只构造状态，不调用 transcript ingestion、onEntry、handleQuestion、ensure、join、TTS、Chat。legacy `answer.started` 与 `fastslow.question.accepted` 等生命周期分别定义终止态；未完成任务记一次确定性 recovery marker（interrupted / playback unknown），不推断已播完；旧 durable accepted command 不自动重放。

## 8. 部署、配置与迁移

### 8.1 配置（唯一来源）

采用规范变量 `POSTGRES_APP_URL`（或受控 secret-file `POSTGRES_APP_URL_FILE`，同用途二者互斥）与迁移专用 `POSTGRES_MIGRATION_URL(_FILE)`。live/deployed 要求 `NEXUS_STORAGE_BACKEND=postgres`；fixture 显式 `memory` 且标注非持久。runtime 只挂 app role secret（仅所需 DML/SELECT），迁移 job 只挂 migration role secret（DDL）；应用启动不建表。预检验证 TLS/角色/连接数/目标库 schema/checksum/来源冲突，输出脱敏布尔与错误码。`readConfig()` 的根 `.env` 合并在部署模式改为显式 env-only。Compose 插值来自调用环境或受控 `--env-file`。不打印展开后的 secret、URL、driver 原始异常。

### 8.2 账户单例 fence

`runtime_owners`（数据库时间租约 + 单调 epoch），范围覆盖同一账户的 watcher/controller/browser/relay 与出站操作。写事务校验 epoch；主线程以最近成功续约计算保守本地截止，超界即故障关闭并静音（不逐音频查库）。飞书/音频设备不校验数据库 fence：首版**不做无人值守自动抢占**，新 owner 接管前由 supervisor 确认旧容器及全部子进程已停；不能确认则失败关闭。

### 8.3 迁移与回退

独立 `scripts/storage.mjs` CLI：`status|plan|migrate|import-legacy|verify|cutover`。流程：盘点 → 一致备份（含 WAL 的正确 backup/checkpoint，非仅复制主文件；权威文件同步快照校验；外部 PG 由管理方备份并恢复到独立外部目标演练）→ schema migration（独立角色/锁/checksum）→ 幂等导入（保留 UUID/seq/at/payload/revisionOf/reset 边界，不重新生成）→ 对账（逐 meeting 计数与 canonical digest、ID/seq、外键/修订链、实例映射、文件字节/digest、checkpoint、未知 Chat run）→ 停旧 writer → 最终差量 → 人工批准 authority epoch → 切换 → 真人验收 → 旧源只读保留（删除另授权，禁止 down -v/全局 prune）。

回退：切换前可中止恢复原状态；切换后默认回退到兼容 PG/schema 的旧应用制品，**不得重启旧 SQLite writer 覆盖 PG 新写**；必须回退存储时冻结全部 writer、完整导出/表示所有切换后记录、恢复演练、重切 authority epoch；无法无损表示则禁止该回退，roll forward。禁止 destructive down migration。

### 8.4 健康与关停

- `/healthz`：缓存 liveness，不查库/provider/文件。
- `/readyz`：缓存的配置/schema/owner/队列与提交滞后/transitioning 状态；不发起实时依赖检查。
- capabilities：persistence、nativeCaptionReadable（registered 与首次实际读取成功分开；成功空 poll 也算 readable）、roster、audio、companyAccess。
- 关停：closing/停接纳 → 停 watcher/relay 与新回调 → 静音与停外部动作 → 收集可记录终态 → 有期限 drain（建议应用 10s / supervisor grace 20s / 容器 stop_grace 30s）→ 关 DB → await server.close 与子进程退出；超时如实报告 pending/unknown，不宣称 flush 完成。start.sh 以有界 stdout/stderr 替代无界文件重定向；healthcheck 总 deadline 明确且子检查并发不超容器 5s 预算。

### 8.5 文件治理

`NEXUS_DATA_DIR` 保留为私有资料根（注意 Feishu 入口追加 `/feishu`）；业务附件如需要用 `NEXUS_ARTIFACTS_DIR` 受控 bind，不放容器 writable layer。身份/登录态/token 独立私有目录，唯一 writer，不导入业务 DB、不进镜像/日志。日志字段白名单，不默认全量打印模型/证据/字幕 payload。

## 9. 测试与验收

- 默认 `npm test` 全离线：无 `.env`、无网络、无 DB 容器；MemoryPersistence + fake 驱动 + fake clock；测试与调用方使用相同接口。
- 必测清单：同步 ID/seq/reset/revisionOf；mutable payload 入队后修改不影响已接纳内容；接纳原子拒绝；队列 count+bytes/in-flight/预留/等待者；DB 或引擎阻塞时 PCM/stop/health 不等待（含“Promise 包同步仍阻塞”回归对照）；COMMIT 成功但响应丢失；超时后重复字幕被 seen 命中仍等待原 receipt；重启 cache 丢失；内容冲突 IDEMPOTENCY_CONFLICT；重叠页面、A→B→A、旧 checkpoint version；双 meeting 独立 lane；unknown 不被跳过；永久拒绝不静默丢弃；reset 与 question 并发、双 join 逆序、旧回调不串会；重启恢复不重播；lease 丢失/旧 epoch；错误配置脱敏；关停未 drain 的诚实结果；消息模型映射纯函数。
- 外部 PG 集成：单独 opt-in 命令与测试文件（`test/*.test.mjs` glob 之外），显式隔离外部 test URL + allowlist；验证 DML role 无 DDL、checksum drift、fence/并发、unknown 重试、导入 parity、切换后回退限制；不向默认生产 schema 清理。
- 发布门槛：离线+集成通过、迁移 dry-run/恢复演练/对账通过、旧 owner 退出、TLS/角色/挂载/镜像 provenance 核对。真实会议另验 PTT/打断/字幕 readable 与空 poll/ASR 回退/切会/reset/重启无重播/leave 对账。当前未完成这些验收，不得声称。

## 10. Ticket 拆分（垂直切片）

每个 ticket 独立交付：可导入、路径可运行、`npm test` 无新增失败（对照基线）、ticket 专属测试 green、TDD red→green 证据、独立 commit。并行波次内文件边界不相交。

### T1 内存投影存储（删除 SQLite writer）

- **文件边界**：`packages/session/src/store.mjs`（重写为纯内存投影）、必要时 `packages/session/src/session.mjs` 最小适配、相关测试（`test/voice-loop.test.mjs`、`test/native-captions.test.mjs`、`test/question-feedback.test.mjs`、`test/low-latency-question.test.mjs` 等使用 MeetingStore 的用例）。
- **内容**：保留同步 API 形状（`create/require/list/append/events/close`）；构造函数兼容现有字符串路径入参（作为投影标签，明确非权威、不落盘）；seq 为进程内单调计数；每 meeting 事件数组 + 增量索引；删除 `node:sqlite`、mkdir/chmod/DDL；预留 `{persistence}` 注入口（T3/T5 使用）。`apps/*` 不改。
- **验收**：全库无 `node:sqlite` 运行时引用；现有 MeetingStore 相关测试全 green；新增测试覆盖：append 立即返回稳定 id/seq、events 与 append 顺序一致、close 后行为明确、构造兼容。
- **依赖**：无。

### T2 消息模型与 PostgreSQL Schema + 迁移 CLI

- **文件边界**：新增 `packages/session/src/message-model.mjs`、新增 `scripts/storage.mjs`、新增 `db/migrations/*.sql`（版本化、含 checksum 注释）；不改运行时调用方。
- **内容**：4.2/4.3 的表结构与纯函数映射器（事件数组 → messages/tool_calls 行）；CLI `status|plan|migrate` 以注入式 executor 实现（离线 fake executor 单测，真实 pg 执行标记 integration-pending）；SQL 覆盖第 3/4/6 节全部表：schema_migrations、runtime_owners、meetings、meeting_instances、events、operation_receipts、relay_checkpoints、source_items、conversations、messages、tool_calls。
- **验收**：映射器纯函数单测（user/assistant/tool/并行工具/失败/取消/未知）；SQL 语法可被 fake executor 解析并按版本排序；CLI 幂等重跑状态机单测；bigint/安全整数处理单测。
- **依赖**：无。

### T3 持久化引擎（receipt 契约，新文件，不接线）

- **文件边界**：新增 `packages/session/src/persistence.mjs` 及其测试；不改 store/session/apps。
- **内容**：`createPersistenceEngine(driver)`：有界队列（3.4 预算）、per-meeting FIFO lane、accepted/committed/unknown/rejected 状态机、`durable(receipt,{timeoutMs})`、`status()`、`close({drainTimeoutMs})`、commitBatch 协议（3.2/3.3：幂等 receipt 查询、hash 冲突、expectedThroughSeq、内容比较拒绝 `ON CONFLICT DO NOTHING` 式掩盖）、终态预留、未知结果冻结 lane 与重试。driver 为注入接口（`loadMeeting/commitBatch/lookupReceipt/readEvents`），fake driver 单测。
- **验收**：第 9 节必测清单中引擎相关全部（阻塞不传染、unknown 冻结与恢复、重复 receipt 原 result、容量原子拒绝、drain 诚实报告）。
- **依赖**：无（与 T1 并行；接线在 T5）。

### T4 代际隔离与 reset/join 竞态修复

- **文件边界**：`apps/local/app.mjs`、`apps/feishu/runtime.mjs`、`packages/meeting/src/fast-slow.mjs`（仅代际守卫）、`packages/meeting/src/native-captions.mjs`（仅 contextOnlyLoop 接纳门控）、相关测试（`test/local-app.test.mjs` 及新增）。
- **内容**：7.1 短转换边界（transitioning 同步临界区、捕获旧句柄异步关闭、CAS 发布）；7.2 回调归属（来源身份任务创建时捕获；earlier summary generation token；contextOnlyLoop 仅在事件被接纳后调用 onEntry）；飞书 reset 补全 agent.stop/fastWake 停止；旧 generation 审计事件写回来源会议。
- **验收**：reset 与 question 并发、双 join 逆序完成、旧 summary/ASR/board 回调不串会、resetEarlier 旧 finally 不清除新 busy；现有相关测试不回退。
- **依赖**：无（不依赖 T1-T3；不使用持久化能力，纯编排修复）。

### T5 字幕可靠输入 + 持久化接线（集成）

- **文件边界**：`packages/meeting/src/native-relay.mjs`、`native-cursor.mjs`、`relay-transport.mjs`、`native-captions.mjs`（协议部分）、`packages/session/src/store.mjs`/`session.mjs`（接入 persistence）、`apps/feishu/runtime.mjs`、`apps/local/app.mjs`（live 模式接线与事件策略统一）、相关测试。
- **内容**：6.2 协议 v2（envelope、原 receipt 等待、checkpoint 原子、A→B→A 降级策略）；store.append 产生 receipt 入队；HTTP 等待 durable；`loadMeeting` hydration（含恢复标记，7.3）；本地 live 模式 FastSlow 事件纳入与飞书相同分类策略。
- **验收**：超时重试等待原 receipt、零新增批次等待原 receipt、重启从 checkpoint 恢复、整批验证后才接纳、双 lane 独立、HTTP 语义表全对齐。
- **依赖**：T1、T3、T4（合并后开工）。

### T6 配置预检与部署治理

- **文件边界**：`packages/config/src/env.mjs`、`scripts/config-check.mjs`、`deployment/compose.yaml`、`deployment/start.sh`、`Dockerfile`、`docs/configuration.md`、`docs/deployment.md`、`README.md`、`Standard.md`（SQLite/旧目录描述修订）、`.env.example`。
- **内容**：8.1 唯一配置来源与互斥、角色/预检脱敏输出；8.4 健康与关停（start.sh 子进程管理、有界日志、healthcheck deadline）；无应用 DB 容器声明；文档同步为实际状态（含“已实现/未实现/待真人验收”区分）。
- **验收**：预检冲突/占位/错误 scheme/角色越权用例；脱敏断言；文档与实现一致。
- **依赖**：T2（配置命名与 schema 状态）（可与 T5 并行）。

### T7 集成验证与 PR 级 review（Lead 执行）

按依赖合并各分支，解决契约冲突；运行 `npm test`、`npm run check`、`npm run config:check`；对照第 9 节验收清单核对；对固定基线做 Standards 与 Spec 双轴 PR 级 review，记录结果与修复证据；汇总真实限制与未执行路径。

## 11. 执行流程

1. 本文档提交为共享基线（仅新增本文档，不动用户已有改动）。
2. Wave 1（并行，独立 worktree）：T1、T2、T3、T4。
3. Wave 2（并行）：T5（依赖 T1+T3+T4）、T6（依赖 T2）。
4. Wave 3：T7 集成与 PR review。
5. 每个 subagent：读本方案所属 ticket 节 + AGENTS.md；先在未改动前跑基线测试记录既有失败；TDD（先 red 后 green）；只改边界内文件；完成后 ticket 级自查（Standards/Spec）；提交并报告 red/green 证据、commit SHA、真实限制。

## 12. T7 集成验证与双轴审查结果

### 12.1 集成与验证证据

- 合并顺序 T1 → T3 → T4（经 T5 基座）→ T5 → T2 → T6，全部无冲突；随后叠加修复分支 `t7-contract-fixes`、`t7-http-ack-wiring`。主检出 `demo/fastslow-monorepo-20261102` HEAD 为 `649587d`。
- `npm test`：301 通过 / 0 失败（基线 139，本批净增 162 项行为测试）。
- `npm run check`：`{"syntaxChecked":129,"failed":false}`。
- `npm run config:check`：主检出退出码 0，含脱敏 storage 段（不含 URL 明文）。
- `git diff --check`：干净；全库无 `node:sqlite` 运行时引用。
- `test:baseline`：38 项 27 通过 10 失败；在基线提交 `8d848a3` 用相同环境复跑，项名与结果逐项一致，判定为既有失败，与本批改动无关。

### 12.2 Standards 轴审查

发现并修复（提交 `5b3de28`）：

1. 英文注释残留（`native-relay.mjs`、`apps/feishu/runtime.mjs`）→ 改为中文短句，遵守用户显式指令。
2. `message-model.mjs` 导出入口置于内部函数之后 → 重排为导出在前；以行集合 diff 证明纯移动、零内容变更。
3. 业务阈值字面量（drain 10000、批次缓存 1000、close 轮询 2ms）→ 提取具名常量，并注明与 `start.sh` 宽限期对齐。
4. `apps/local/app.mjs` 静默 `catch{}` → 结构化失败日志，与 `fast-slow.mjs` 的 `emit` 口径一致。

保留项（判定为可接受）：世代围栏跨文件同形实现、`store.readEvents/hydrate` 纯透传（有驱动边界理由）、局部短命名。围栏聚拢列为后续事项。

### 12.3 Spec 轴审查

发现并修复（`t7-contract-fixes`：`0dd16f1`、`d08b393`、`2611061`、`63c130d`、`4804e32`、`8411724`、`cb6fb1c`；`t7-http-ack-wiring`：`16ef2dc`、`7b3e0c4`、`2eac398`、`79e413a`、`13a1246`、`48f913f`、`649587d`）：

1. unknown 查无回执后恢复定时器空转 → 到期主动重发同一不可变批次，不等后续 submit。
2. 引擎自造事件身份、seq 未接水位 → `eventId`/`seq` 由 store 分配透传，lane 起始 seq 取 `committedThroughSeq` 高水位。
3. `/native-events` 校验顺序反了 → 改为「整批验证 → 查原 receipt → 复核 generation → 接纳 → 等 durable」，旧世代重发返回原回执语义。
4. 引擎拒绝一律 `retryable:false` → 取 `PersistenceError.retryable`。
5. checkpoint 与字幕事件非同事务 → 新增 `submitBatch`，整批单次 `commitBatch`；checkpoint 未接纳则整批不接纳、HTTP 不宣称持久化。
6. envelope 夹带 `raw` 整页外发（越界）→ 外发体去掉 `raw`，原始页面留本地供游标推进。
7. 6.1 语义表仅 `/native-events` 具备 ACK → 保存型端点统一 `durable-command` 实现（202/201/200 成功语义、503 `COMMIT_UNKNOWN` 可重试、确定拒绝 503、旧世代 409）。
8. 持久化注入接缝缺失 → `NEXUS_STORAGE_BACKEND=postgres` 门控创建引擎，driver 经 `NEXUS_STORAGE_DRIVER_MODULE` 注入，缺驱动明确失败不静默降级。
9. live 未强制 postgres → `config:check` 按声明后端传 `live`，live 且非 postgres 计入失败。
10. `/readyz` 缺失 → 新增只读就绪端点（内存模式 ready；lane 冻结/关闭 503），纳入容器 HEALTHCHECK 并发子检查。
11. 7.3 恢复标记缺失 → hydration 成功后写 `storage.hydrated` 审计标记，失败 fail-closed 且不留标记。

过程中发现并修复的真实缺陷：mock 模式 `/api/question` 无条件等待 receipt 导致每问 5 秒；旧世代 409 残留忙标记导致后续提问被 `ANSWER_BUSY` 永久阻挡。

### 12.4 未执行路径（不得当作已验收）

- **无真实 PostgreSQL 执行**：仓库已实现内置 `pg` driver、迁移执行器、owner fence、预检及显式 `test:postgres` 验收入口，但当前缺少获批的隔离 app/migration 凭据，因此尚未对真实数据库执行任何语句。
- **飞书 HTTP 端点未端到端执行**：`apps/feishu/runtime.mjs` 顶层副作用使其不可导入，`/reset`、`/join`、`/readyz` 与启动 hydration 顺序仅源码级核对，行为证据来自本地同构端点。
- §4.3 `messages`/`tool_calls` 随 `commitBatch` 同事务派生写入未接线（映射器与 schema 已交付，无生产调用方）。
- §6.2 原始字幕已由 `source_items` 在 `commitBatch` 同事务持久化；其他来源仍须先有真实事件契约。
- §8.3 `verify` / `cutover` 已实现并离线验证；`import-legacy` 尚未实现，且未经备份恢复与真实数据对账不得切换。
- §8.1 配置已采用进程环境与 `_FILE` secret 来源；生产私密 env 文件由 Compose 显式传入且不得进入数据卷。
- §7.1 `transitioning` 显式状态未引入（以同步短临界区 + token 实现等效隔离）。
- 跨进程重启后的 unknown 回执查证已由 `lookupReceipt` 接线并离线验证；真实 PostgreSQL 重启恢复仍待隔离环境验收。
- provider 事件/修订身份未用真实样本核验，A→B→A 修订语义标记为 `degraded: revision_identity_unverified`。
- 编译型 Worker 方案按 KISS 决定不引入（首版异步驱动即可）。
- 既有遗留：`Standard.md` 结构表中与当前仓库不符的旧目录行未清理；`test:baseline` 的 10 项既有失败未处理。
