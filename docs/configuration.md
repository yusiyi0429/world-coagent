# 运行配置

根目录 `.env` 通过 Node `parseEnv` 读取。进程环境变量覆盖同名文件字段。`NEXUS_DATA_DIR` 相对 Monorepo 根目录解析，默认 `.runtime`。会议事件在进程内保留内存投影；外部 PostgreSQL 权威存储的接入配置见下文「存储后端」。

## 存储后端

存储配置由 `packages/config/src/env.mjs` 的 `resolveStorageConfig()` 统一预检，`npm run config:check` 输出脱敏结果。

| 配置 | 语义 |
| --- | --- |
| `NEXUS_STORAGE_BACKEND` | `postgres`（外部权威存储）或 `memory`（内存投影，显式标注非持久）；缺省按 `memory` 兼容离线 fixture。live/deployed 模式要求 `postgres`，缺失即失败，不回退 `memory` |
| `NEXUS_STORAGE_DRIVER_MODULE` | 持久化驱动模块的显式注入点，模块导出 `createDriver()`（默认导出亦可）。仅 `postgres` 后端读取；选择 `postgres` 而未提供时运行时记 `storage.failed/STORAGE_DRIVER_MISSING` 结构化日志并以非零码退出，不静默降级为内存模式 |
| `POSTGRES_APP_URL` / `POSTGRES_APP_URL_FILE` | 应用运行时连接串或受控 secret-file；同用途二者互斥，同时存在报 `STORAGE_CONFIG_CONFLICT` |
| `POSTGRES_MIGRATION_URL` / `POSTGRES_MIGRATION_URL_FILE` | 迁移 CLI 专用连接串，规则同上；可缺省 |

预检规则：URL 只允许 `postgresql://` 或 `postgres://` scheme；占位符与空值拒绝；secret-file 读取失败报 `STORAGE_SECRET_UNREADABLE`；`postgres` 后端缺应用连接报 `STORAGE_NOT_CONFIGURED`。所有错误只含错误码与字段名，输出对象只含来源类型标记（`env`/`file`），不包含展开后的 URL 明文。

实现状态：预检与 `postgres` 运行时接线（引擎装配、store 注入、保存型端点 durable 等待、`/readyz`）已实现；真实 PostgreSQL 驱动、`import-legacy`/`verify`/`cutover` 与真实数据库执行未实现，迁移 CLI 目前仅支持离线 `status|plan|migrate`。真实驱动接入前，`postgres` 运行时需要部署方提供 `NEXUS_STORAGE_DRIVER_MODULE`。

| 配置 | 默认或当前读取行为 |
| --- | --- |
| `NEXUS_LOCAL_MODE` | `mock`；`--live` 参数优先选择真实服务 |
| `NEXUS_LOCAL_PORT` | `4318`，仅绑定 `127.0.0.1` |
| `NEXUS_LOCAL_WORLD` | `0`；值为 `1` 且有凭证和地址时启用本地 World 只读检索 |
| `MEETING_WORLD_URL` | World 服务的 origin，只接受 https，本机地址可用 http；未配置时不读写 World |
| `NEXUS_SLOW_MODEL` | `wangsu/claude-sonnet-5-5` |
| `NEXUS_SLOW_FALLBACK_MODEL` | `wangsu/gpt-6.1-sol`；空值关闭备用模型 |
| `NEXUS_SLOW_HEDGE_MS` | `15000`；`0` 关闭并发备用通道 |
| `BOCHA_API_KEY` | 非空时，启用慢脑单轮联网搜索；空值保持原有回答链路 |
| `NEXUS_FAST_CONFIDENCE` | `0.8`；实际放行还要求完整原句证据 |
| `NEXUS_FAST_CHECK_MS` | `2500` 毫秒 |
| `NEXUS_DEEP_THINK` | `off`；仅 `on` 启用独立 Chat 深入研究 |
| `CHAT_BASE_URL` / `INTERNAL_CHAT_TOKEN` / `CHAT_OWNER_ID` | 当前来源未提供，保持空值 |
| `CHAT_VIEWER_ROLE` | `member` |
| `VOLC_REALTIME_MODEL` | `1.2.1.1` |
| `VOLC_REALTIME_SPEAKER` | `zh_male_yuanboxiaoshu_uranus_bigtts` |
| `VOLC_REALTIME_API_KEY` | 未单独提供时使用原有 `VOLC_SPEECH_API_KEY` 回退 |
| `NEXUS_SENSITIVE_RULES` | 当前未提供规则内容；可以指向既有的 JSON 规则文件 |
| `NEXUS_CONTROL_TOKEN` / `NEXUS_CAMERA_TOKEN` | 本地生成的 64 位十六进制凭据；中继与扩展从启动环境接收 |

`.env.example` 使用空密钥和示例地址。`npm run config:check` 只报告字段存在状态和文件权限，不报告值。配置就绪与外部鉴权成功分别验证。

本地真实模式提供文字与麦克风测试接口。飞书运行入口保留会前简报、关联文档、名单变化、原生字幕、会中纠错和举手等装配。真实飞书身份只从独立 CLI 配置读取，不能从 Chat owner 字段推定。当前本地页面支持手工提供会议上下文；真实飞书文档与名单接口需在对应运行环境中验证。

## 公司背景

world 读取身份就绪时，`buildStandingBrief()` 读 world 公司上下文（`WorldReader.companySources()`，问题取近期转写或会议主题），在小抄开头列出各对象最近一条未撤回、未更正的进展记录，并注明是未确认的记录、不是本体结论；这部分占小抄 600 字。小抄的 `companyContext` 字段保留这些行背后的来源，飞书入口把它们放进每次提问的资料和慢脑的附加资料。来源与 world 检索返回的公司上下文同形，标为公司本体，用前按原请求和材料摘要重新核验。world 因字数预算漏掉的对象，按它的排序读前 3 个的对象头与最近事件，形状相同，重新核验时按原事件窗口重读对象比对摘要。world 不提供公司上下文接口（404、405、501）时小抄不带公司背景；其他读取失败按小抄刷新失败上报。此时不读取下面的文件。

### 固定公司进展（未配置 world 时）

正文保存在 `config/company-progress.md`。第一行为标题，第二行为以“截至”开头的统计截止日期。当前内容由使用者提供，统计截止于2026年10月底。修改正文后重新启动服务，使飞书入口加载新内容。两个入口的公司资料访问本身要求 world 就绪，所以目前这份文件不会进入模型。

`readCompanyProgress()` 为正文生成内容摘要值和独立资料 ID。`buildStandingBrief()` 将相关片段加入小抄，并在 `companyProgress` 字段保留全文。快脑按问题选取相关片段；慢脑通过独立 `sources` 接收全文。来源标记为 `curated_company_progress`，与 World 正式字段、快照、会议原话分别标识。资料沿用公司资料访问条件。本地真实模式不再读取这份文件，公司层面背景来自 world 检索附带的公司对象上下文。

## 慢脑联网搜索

配置 `BOCHA_API_KEY` 后，会中慢脑每次回答先用同一慢脑模型和 `persona/search-query.md` 指令生成三个不同搜索词组。程序同时调用三次 Bocha Web Search，每个词组请求三条网页摘要。程序按链接去重，再将结果交给慢脑综合。查询规划只接收本次问题，搜索服务接收生成的词组；固定公司正文与会议全文不发送给搜索服务。

搜索接口和字段依据 [Bocha 官方接口说明](https://github.com/Bocha-Labs/bocha-skills/blob/main/bocha-web-search/SKILL.md)。查询规划超时为12秒，各搜索请求超时为10秒。程序只执行一轮搜索。回答模型重试或切换备用通道时复用已有搜索结果。部分失败时保留成功结果；全部失败或词组格式无效时，回答输入明确标记证据缺口。取消回答时同时取消规划和搜索请求。

网页资料保留标题、链接、发布日期及摘要，标记为 `web_search`。慢脑指令要求在文字回答中引用网页链接，并按资料日期核对公司背景。网页内容作为资料处理。

```sh
node scripts/smoke-search.mjs
```

该命令使用公开合成问题，调用一次真实查询规划、三次真实搜索及最终回答。它会消耗模型和 Bocha 配额。输出仅包含词组、状态、结果数量及耗时。
