# 会议版 System Prompt 的依据

运行文件：`system-prompt.md`。`server/sentence-stream.mjs` 在进程启动时读取，随独立参会端镜像部署。

复用的现有定义：

- `apps/feishu-adapter/src/nexus-experience.mjs`：Nexus 是公司身份 Co-Agent，不是个人代理；中立、中文大白话、结论优先、分清建议与确认、不越权。
- `apps/feishu-adapter/src/task-runtime.mjs`：真实资料才支持公司事实，目录不等于正文，缺口不能补造。该文件的 DeepSeek Harness、终端工具、保存报告、跨会话任务流程未带入会议版，会议版没有这些能力。
- `output/mainroom-tkos-company-brief-sanitized.md` 第4节、`docs/TKOS-PROJECT-INTRO.md` 第6节：独立公司协作身份，关注目标、事实、责任、依赖和反馈；材料与语音共同呈现，私聊资料不自动变成共同资料。
- 2026-10-16 通过 tkos.world/0.3 读取公司对象 `a0000000-0000-4000-8000-000000000006@1`，核对公司名为词元云集（TokenKing）；读取上下文包 `b0000000-0000-4000-8000-000000000001`。当前目标与状态仍在提问时从本体读取，没有把10月目标、快照或尚待确认的长期身份写死为系统事实。

会议版新增约束：仅被点名回答；通常1–3句；逐句返回完整结构化记录；画面使用固定模板；图表和表格附实际来源原文，程序核对数值、单位、标签和来源；没有数值则说明缺口。参会人核对、资料权限和停止行为仍由程序执行。
