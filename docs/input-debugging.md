# 整套模型输入调试

2026-11-10。代码沿当前会中候选增量实现；真实飞书/TokenHub/Langfuse仍须现场验证，不以本地夹具代替上线或会议验收。

## 本轮做了什么

慢思考的最终请求现在分为独立材料块：自动简报或本场人工覆盖、每份公司/会议资料、转录、前半场摘要、预判、快答/研究结果和运行说明。本题仍是最后独立内容块；已播历史沿既有角色/权限窗口；system保持独立字段，公共和模式底稿只读，实验补充沿 [Prompt Management](managed-prompts.md)。材料没有提升为system，也没有伪装成已播assistant。

每次实际transport捕获 `inputComposition`，包含块类别、来源引用/版本、实际消息/内容位置、正文hash、范围、裁剪或排除原因和本场设置修订。内容直接从当时发送体读取，不在平台导出或本地读取时重建。Langfuse generation Input同时带request、sources、inputPolicy、inputComposition和采集omissions；模板/实际system/材料各自区分。历史缩减、来源权限和发送前过滤继续执行。

旧无messageWindow的独立调用保留字符串内容协议，按发送体字符范围定位。当前会中慢脑使用内容块。旧记录没有分块事实时明确显示“旧记录未采集”，只能看原始请求。

## 怎样使用

本地调试台的“输入与指令调试”统一入口：

- “本场材料与简报”：可用操作者提供、未独立核实的本场简报覆盖自动简报。也可不带简报、资料、转录、摘要、中间结果、预判或合法历史，只减少原可用输入，不增加权限。首版按类别开关，不支持逐份资料或逐句编辑。
- “每次真正发出的输入”：先读当前context调用目录，再点一次callId。分别展开实际system、公共/模式只读底稿、合法历史、每个材料块、本题、取舍和原始发送体。失败/重试/备用分别查看。
- “本场提示词实验”：选择平台测试版本/label，或恢复默认；不复制一套公共人格。

本地 `/api/inputs` GET状态、POST保存/恢复；`/api/executions`只返回至多16条当前可见调用元数据，单条读取沿既有 `/api/executions/<callId>` 完整权限与来源重验。飞书控制服务对应 `/inputs`、`/executions`、`/executions/<callId>`，均在原control Bearer校验后，拒绝Origin。该本地页面不自动连入或接管服务器的真实会议；现场使用飞书控制接口与同次平台记录验证。

保存示例（scopeKey从当前GET原样复制）：

```json
{"action":"save","expectedScope":"当前scopeKey","briefingOverride":"本场人工简报","excluded":["summary","anticipation"]}
```

`briefingOverride:null` 表示使用自动简报，空字符串表示人工覆盖为空；`excluded`只允许 briefing/sources/transcript/summary/intermediate/anticipation/history。`{"action":"restore","expectedScope":"当前scopeKey"}`恢复本场材料默认，不修改平台模板。旧scope返回409。

保存后下一次新逻辑调用冻结设置；同题重试/备用保留修订，413/拒答仍按原缩减策略。未提交编辑框不代表已采用。清空、换context、进程重启均恢复默认；同场进程恢复不会重装旧覆盖。过去执行仍反映当时真实设置，不把过去记录当下一题配置。页面保留未提交草稿，不自动提交或重跑。

## 来源与仍有的边界

- 自动简报记录实际文本hash、常驻简报更新时间和可用来源引用；这些引用是简报来源元数据，不等于每份全文都发给模型。不能将hash当作真实最新版本证明。
- 转录保留候选发言ID、实际发送文本及缩减范围。摘要的新生成记录保留源发言ID、上游范围、上一摘要身份；旧摘要没有谱系时直接标未记录。源ID列表指上游文本，是否进入实际摘要输入还需结合尾部40000字符范围，不能声称摘要等于完整原文。
- 深改写透传执行scope、发前来源核验和onExecution，并记录研究conversation/run身份及状态。前置研究服务自身输入、审核、视觉和实时快口材料不是这些开关的覆盖范围，不能宣称所有模型入口已统一调节。
- 平台读取禁用SDK缓存：记录请求/加载/编译完成时间、cachePolicy、cacheHit及失败阶段。保存新版本但测试label仍指旧版，会继续解析旧版；不缓存不代表自动修改label。实时连接仍保持连接版本直到下次重连。
- 来源撤权、改版、换会及脱敏不因本场覆盖放宽。目录只有元数据，正文仍必须经单条读取授权。已失效或归档不足时明确拒读/显示omissions。
- 自动简报的会前完整编辑、原始资料正文编辑、逐份/逐句选择及研究服务自己的提示词不在本轮最小能力内。质量改善与真实会议体验需另以实际结果判断。

## 发布装配

实际会中入口是 `deployment/start.sh` -> `apps/feishu/main.mjs` -> `apps/feishu/runtime.mjs`（具体启动依现有配置）；完整Dockerfile沿 `COPY apps/packages` + package/lock + npm ci 安装闭包，会包括managed-prompts、input-controls、model-context、personaSections及客户端依赖。不要原样复用 `docs/v17-deployed-overlay.Dockerfile` 的旧五文件overlay；它没有本轮依赖和session模块闭包。基底摘要、源清单、具名容器切换与单owner恢复由QA上线方案明确，本轮没有构建或部署。

独立会后b854仍在另一个checkout，不是本会中目录已集成内容。其真实入口 `runStandaloneCli(args,{dri})` 可由受控部署装配注入DRI核验器，`--dri-port`只开同Worker队列的HTTP；没有注入则明确拒绝。直接node CLI不会凭空得到真实DRI适配器，合成example不能当生产入口。旧队列无standalone_meta且已有jobs/effects/watch会拒绝，必须先只读核现场，再确定兼容方案；不能造meta、换空队列、改lease或新消费者绕过。root after-meeting依赖root server/feishu-client，不能覆盖V17同名目录。DRI/World未齐可以保持关闭完成会中最短实测链，不能据此报唯一Worker已接通。
