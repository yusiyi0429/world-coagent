# 会后事实回流

本目录将实际 `nexus-after-meeting-worker` 使用的会后流程纳入仓库。基线来自 `db43-minutes-88fa953399d8` 发布目录，17 个必需模块共 926 行；准确文件及原始 SHA-256 见 `BASELINE.json`。另纳入其必需的 `feishu-client/redaction.mjs`，不含 providers、凭据、队列、原稿或其他运行数据。未引用的 audio-review、dry-run、end-worker 没有复制。

原流程继续负责读取会议材料、生成并独立复核纪要，以及在原开关授权下发布 Wiki/通知。新增流程复用同一 selector 调用、语义复核和私有队列：明确的普通事实归入批准对象，重要变更只形成由本人办理的候选。不会把 discussion/action 标签自动变成 fact，也不新增整场审批。

`worldCandidates` 单独保存在原 job checkpoint，不改变 Wiki 草稿的正文或发布授权。候选需要准确来源/版本、对象、字段、必要原话、真实发生时间、说话人及业务范围。缺项只列具体待核；技术缺口归维护方，业务范围归来源负责人。含需脱敏内容的原话需选定必要短引文，不将整段私人资料转存到公司。

对象只从两处读取：会议材料里写明对象 ID 的锚点，以及来源授权 `target_task_ids` 列出的 Task（开启回流时经 connection 读取，再用只读身份读对象头）。不搜索目录。授权内的 Task 只按规则对齐：本条事项的原话里恰好出现一个授权 Task 的标题或已声明别名才挂接；出现多个时列为待核（`target_ambiguous`），一个都没有时 `target_ref` 待核，不猜。模型提的对象仍须落在已挂接的对象里。

责任指派和正式完成使用有限 `SourceItem.operation`，只能是 decision 候选；受让人必须来自实际读取的人主体，未知不造 UUID。正式依赖只提交实际读到的 Task ref 新增项，由服务端合成保留原关系；实际读取的日期字段仅采用原话明确出现的 ISO 日期。它们都不由服务直接办理本人动作。

`world-source-return.mjs` 经 `@nexus/world` 只调用 `/v1/world-service/sources`：先核 connection 的真实绑定和来源选择，将准确请求、scope/actor、原选择基线头保存到既有 effects，再提交并独立读回。未知响应重用原请求；已知 import 先查原结果，未执行阶段沿原版本恢复。更正只走原 import 的 `/correct`，保留原 conclusion ID 和准确更正依据。不使用个人、天枢或 Chat 凭据，不调用通用业务动作。

本人办理后，独立读取 `decision_verification` 的公共业务回执和当前业务状态；不会读取个人确认正文或私有事项。已写入但仍待治理确认时显示 `needs_governance`，不重复要求原决定；已提交但读回不明时只核原回执。这里的 `completed` 只表示该来源提案已有核实结果，Task/Mission 是否正式完成仍以返回的实际业务状态为准，后续变化与来源失效也保留显示。

回流 `completed` 后，用会中读取 world 的只读身份（`MEETING_WORLD_READ_TOKEN`）按会中的读法再读一次：Task 的最新状态快照或未撤回的记录事件里出现这条事实的原值，`worldReturn.nextMeetingReadback` 记为 `readable`，否则 `not_readable`；没有只读身份或没有已完成的事实时为 `not_verified`。只在回流完成那一轮读一次，之后不重读。

会中线索（`claim.clue_noted` 事件，见 `packages/claims/src/meeting-clues.ts`）只是复核的起点。worker 按会议实例读取（SQLite 事件库扫描进 `meeting_clues`，或 Postgres 来源的 `clues` 查询，每场最多 500 条），在生成纪要的同一步用正式逐字稿复核：发言段 `[at, 下一段 at)` 与字幕时间重叠（两侧各放宽 30 秒时钟偏差），字幕的字二元组至少 60% 出现在该段原文里，该段说话人已核实且与线索相同，最佳匹配唯一。不满足的记入 job 的 `clues`，状态 `unverified` 并写明原因（`meeting_mismatch`、`no_turn_in_window`、`text_mismatch`、`speaker_mismatch`、`ambiguous_turn`），不进入候选。通过的线索按正式发言段生成事项：摘要、取值和原话都是该段原文，不用字幕文字；对象按上文的标题规则对齐；状态变化标 fact，决定、承诺、纠正标 decision，字段 `state/current_state`；再走同一套候选规则，`origin` 记为 `in_meeting`。与纪要候选 ID 相同的不重复提交。60% 的依据：标注集里同场其他发言的最高包含率 0.50，随机替换 10% 的字后 90% 以上仍不低于 0.6；真实字幕与正式逐字稿的差异尚未实测。

每场会在 watch 的 `payload.metrics` 记计数，并随每轮进度日志 `after_worker.progress` 输出：`itemsNoted`（纪要事项数加会中线索数）、`cluesNoted`（会中线索数）、`cluesVerified`（复核通过的线索数）、`candidatesFormed`（回流候选数）、`factsPlaced`（回流 `completed` 数）、`handedToPerson`（`needs_person` 或 `needs_governance` 数）。纪要就绪时记前四项，每次回流结果落盘时一起更新。

## 本地验证

需要 Node 24+；本目录源码只依赖 Node 内建模块。可运行：

```sh
node --test test/world-source-return.test.mjs test/after-meeting-return.test.mjs
```

这些测试使用合成材料、可控语义复核和模拟服务端，不访问真实会议、模型或凭据。`npm test` 覆盖仓库全部测试；既有 meeting-knowledge 模块已按原始 SHA 纳入 `feishu-client/vendor/nexus-knowledge`，无需仓库外的 sibling 文件。

## 启用边界

维护方仍需具备已核版本的 `lark-cli`、Nexus 本身的飞书配置、现有敏感规则、获准来源和独立受限 world 服务身份。这些是运行配置，不随源码提供或自动创建。原始材料由现有系统保留，不发送到 world 服务接口。

World 服务必须先发布对应接口。维护方可以通过 `standalone-worker.mjs` 的既有入口配置；新增 `--enable-world-return --world-config-file <本机私有配置路径>` 才开启回流，默认关闭。配置仅包含已批准的 `binding.scope_id`、`binding.principal_id`、实际 `source_id` 及独立凭据的 `token_file` 引用，不在命令行或日志中放 Token。来源选择和真实写权仍由服务端核验，配置文件不能扩大范围。

维护方可沿既有 `--meeting-context-file` 在 `meetings[meetingId].verbatimEvidence` 提供准确的 `meetingId/sourceId/sourceVersion/sourceHash/reference`、已核录音零点 `anchor` 和逐段 `classifications`，由原 parser 使用。只有绑定当前原稿才采纳；没有证据时保持时间/业务范围未知，不能用会议开始时间或处理时间补造。该文件只放来源证据与技术引用，不放 Token。它是处理依据，不增加资料权限或本人决定权。

同一已绑定证据可以提供明确版本关系：

```json
{
  "parent_version": "原实际来源版本",
  "parent_hash": "原实际来源正文Hash",
  "complete_diff": false,
  "changes": [{
    "turn_id": "新原稿段落ID",
    "target_id": "同一业务对象ID",
    "field_key": "原字段，或用operation表示有限动作类型",
    "correction_of": "原conclusion ID",
    "import_id": "原import ID",
    "reference": "source-correction:准确更正依据"
  }]
}
```

它放在 `verbatimEvidence.lineage`；明确新增用 `new:true` 代替 `correction_of/import_id`。关系只由已绑定来源证据提供，模型不能按相似文本猜。ready-hook 精确核对原队列、结论、版本、字段/动作及 import，再读取原 import 的实际版本后走受限 `/correct`；保留原 item ID 和新的真实来源版本、原话及发生时间。没有稳定关系的新版本标为 `lineage_unknown`，错误原 ID 不提交。`complete_diff:true` 仅在已核完整差异时表示未列项不变。

已有轮询只在上述准确证据发生变化时处理新版本，使用同一队列中的 world-only 增量 job；原 Wiki packet、job、发布/通知状态不变，不重新整卡确认。内部处理修订可包含证据摘要，`providerSourceRevision` 和实际 SourceItem/SourceIncrement 仍保留原提供方版本，不伪造来源版本或时间。来源变更与原结果未知重叠时先阻止新写并交维护方核原结果，不换身份、键或权限恢复。只有已有合法资料才会触发获取/提交；没有开启无限来源轮询。

本次未更改生产配置、发权、发布 Wiki 或发送通知；真实模型、实际会议归位和下次业务复用分别待验。Docker COPY 已改为仓库根上下文并包含本目录；私有基础镜像、CLI/策略/凭据挂载及真正上线版本仍须在发布计划中独立核定，不能据源码存在推定已发布。

飞书有两种逐字稿入口。独立文档使用文档修订号。内嵌格式调用官方 `note +transcript`，以 Note ID 及正文哈希绑定来源和版本。命令只在 Nexus 独立用户身份下读取，临时文件验证后立即清除。内嵌格式仅验证了合成 Markdown，目前仍需真实样本验证发言人和时间格式。
