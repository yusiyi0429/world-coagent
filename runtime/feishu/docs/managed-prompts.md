# 本场 Langfuse 提示词实验

更新：2026-11-10。候选代码已接官方 `@langfuse/client` 6.1.1；离线测试不代表真实项目已接通。真实项目、区域和受控配置由运行侧确认，不查找历史凭据、不上传真实会议，不改共享标签或部署。

## 默认和实验模板

默认人格和模式仍从本地 persona Markdown 读取。平台只保存实验模板，例如 text 类型 Prompt：

```text
{{base_system}}

本场实验：先讲结论，再给一条依据。
```

必须且只能包含一次字面 `{{base_system}}`，不支持其他变量或 chat 类型。程序用官方 `prompt.get` 和 `compile` 将当前本地完整底稿注入。底稿不另复制到平台，不做双向同步。默认不选平台模板，仍用内置指令。

显式启用 `NEXUS_LANGFUSE_PROMPTS=true`，并由授权运行配置提供 `LANGFUSE_PUBLIC_KEY`、`LANGFUSE_SECRET_KEY`、`LANGFUSE_BASE_URL`。Prompt 读取与 `LANGFUSE_TRACING=true` 分开控制，互不自动开启。域名沿用追踪适配器的 Langfuse 云 HTTPS 限制；自托管地址尚不支持。密钥所属项目才是实际项目，`LANGFUSE_PROJECT` 仅是追踪标签。

选择必须给明确正整数 version 或非 production 的测试 label，不能只给 name，也不能同时给两个。读取关闭 SDK 缓存和自动重试，默认最多等待 2 秒；测试标签在下一次需要解析时重新取版本。

本轮新增整套输入分块、本场简报/材料控制与调用查看，见[输入调试](input-debugging.md)。`prompt.load` 记录请求、加载及编译时间、SDK缓存禁用/cacheHit=false和失败阶段，不能把“保存了新版本”当“测试label已移动”或“当前连接已更新”。

## 本场入口和时点

本地页面“本场提示词实验”可选角色、名称、固定版本或测试标签，并恢复本场全部默认。当前仅支持：

| 角色 | 生效时点 | 证据 |
| --- | --- | --- |
| `slow-quick` 慢思考 | 下一次新提问构造请求时 | 本次实际 transport 的 system/instructions 和执行记录 |
| `slow-deep` 深度研究后的改写 | 下一次执行改写时 | 改写的实际请求；不改变前置研究服务的提示词 |
| `fast` 语音快口 | 下一次安全重连的 StartSession | 当前实时连接的 system 和版本；不是每个语音包的完整请求快照 |

同题慢思考重试/备用共用已解析版本。正在说话的连接不因选择改变而更新。恢复默认遵循相同时点。清空 context、换场后丢弃本场选择；不改变全局默认。快口自动断线重连会使用新选择；需要立即验证时先结束当前回答，再经既有语音关闭/开启流程重连，避免打断正在回答。

事实准备判定 fast-readiness、会中纠错、视觉生成和研究服务自己的指令本轮不接此选择。mock、注入夹具或本地文字 TTS 不声称语音快口模板已生效。

本地 HTTP：`GET /api/prompts`，`POST /api/prompts`。复用回环 Host/Origin 校验。飞书控制 HTTP：`GET /prompts`，`POST /prompts`，位于既有 control Bearer 校验之后且拒绝 Origin。不会为该功能新增无鉴权服务。

先 GET 取 `scopeKey`，再 POST：

```json
{"action":"select","role":"slow-quick","selector":{"name":"nexus-test","version":7},"expectedScope":"从当前GET原样复制"}
```

测试标签用 `"label":"test-demo"` 替代 version。恢复某个角色用 `{"action":"restore","role":"slow-quick","expectedScope":"当前scopeKey"}`；省略 role 恢复全部。旧 scope 返回 409，非法选择返回安全错误码。选择只保存在当前进程内；HTTP 200 表示本场选择已接纳，不代表取词、调用或追踪上传成功。

## 看实际版本

状态分三部分：`selections` 是下一次解析的选择；`last` 是最近解析结果；`activeFast` 是当前已打开实时连接使用的版本。三者不能混称“已发出”。页面保留未保存的输入，不自动提交实验或重跑问题。

慢脑本地执行快照含 `record.prompt`，包括 source、requested、name/version、isFallback、reason、底稿/编译 hash、selectionRevision 和 scopeKey。`compiledHash` 按实际发送的 system/instructions 计算。通用记录同时映射到 Langfuse：Input 含 request/sources/omissions/inputPolicy；Metadata 含 prompt 和 execution_id。

成功加载的 generation 绑定官方 prompt name/version/isFallback 属性。回退内置时不伪造平台版本绑定；原因保留在 metadata.prompt。快口绑定明确标为 `realtime_session`，慢脑标为 `request`。callId 对应 metadata.execution_id，不等于平台 Trace 或 observation ID，不能据此拼假链接。

## 明确回退和取消

缺开关/配置、非法云地址、读取/编译失败、版本不符、底稿占位不符、超长等均回退内置，并记录 `PROMPT_*` 原因码和原请求选择。快口模板编译后超过 3600 字符则回退，不静默截掉实验内容。不会把 SDK 的私有错误正文暴露为用户消息。

取消或换 context 期间的迟到结果不会安装或继续发往模型。SDK 请求本身使用有界 timeout；外层取消停止本次等待，底层 HTTP 不承诺立即断开。已在途的旧请求完成后不会覆盖新 context 状态。

## 验证范围

`managed-prompts.test.mjs` 验证官方 SDK 的离线 get/compile、明确版本/标签、配置缺失、模板校验、超时、取消和换场。`managed-prompt-execution.test.mjs` 验证两种模型请求、同题重试、真实 WebSocket 帧替身的 StartSession 和官方属性映射。`execution-sdk-wire.test.mjs` 用已安装 SDK 和本地 exporter 核对 Prompt 属性；`local-managed-prompts.test.mjs` 验证实际 HTTP 控制与 reset。

真实项目取词、模型调用、追踪上传及同次读回仍需明确项目和受控测试范围。飞书 runtime 的静态装配检查不等于真实飞书或语音服务验收。旧 d8d8423e 仅代表上一固定快照，新交付以本轮 validation 清单为准。
