# Nexus 会议 Co-Agent：部署现状与回答服务接入说明

写给要评估"接入更高质量回答服务"的同事。截至 2026-10-20，线上版本 `nexus-feishu-client:20261017-fastslow-r36`。

## 一句话

Nexus 用一个真人飞书账号在云端浏览器里入会，一路听会，被叫到时由"快嘴"（豆包端到端实时语音）1–2 秒内开口，"慢脑"（TokenHub GPT 6.1）在十几秒后补一段更深的判断，同时把图表画到 Nexus 的摄像头画面上，长内容发到会议聊天框。公司事实来自本体 world-02。

## 线上部署

| 项 | 现状 |
| --- | --- |
| 运行位置 | 服务器上的 Docker 容器 `nexus-feishu-client`（2–3 核，2G 内存） |
| 镜像构建 | 在 `stability-r3` 底座上叠加本仓库文件，见 `feishu-client/Dockerfile.fastslow` |
| 回退 | 把 compose 里的镜像标签改回上一版，`docker compose up -d` |
| 运行配置 | 模型、语音、本体、LangSmith 的地址和凭证由运行环境提供。**不在仓库里**，键名见 `.env.example` |
| 入会方式 | 日历邀请、会中"邀请"、会中"搜索或呼叫"、私聊发会议链接，四种都会自动入会（`tools/nexus-autojoin.mjs`，在容器里常驻） |
| 唤醒方式 | 默认叫名字唤醒；会议室用键盘麦按键说话时切到按键模式（`tools/nexus-ptt.mjs`） |
| 观测 | LangSmith 项目 `nexus-meeting`，每场会一个 thread，每轮问答一个 `turn:…#a{attempt}`，下挂快嘴、检索、慢脑等 span |

## 一轮问答怎么走

```
会议音频 ──► 火山流式转录（实时）──► 判断是否叫到 Nexus / 按键
飞书原生字幕（晚约 6 秒，带说话人）──► 只进上下文，替换同句转录

被叫到 ──► 把这句话的音频喂给豆包实时语音
          ├─ 检索 retrieve()：本体 world-02 + 本场会议材料（≤1.5 秒，超时就不等）
          ├─ 拼"资料包"（≤3700 字）经 ChatRAGText 交给豆包 ──► 快嘴开口（首包约 1–2 秒）
          ├─ 出图（Qwen3.8 Flash，约 1–7 秒）──► 虚拟摄像头画面
          └─ 慢脑 slowBrain()（GPT 6.1，约 10–20 秒）──► 补充一段话 / 更好的画面 / 聊天框长内容
```

常驻简报：会前和会中每几分钟，从本体挑出与本场相关的战场目标、Mission、负责人、最新进展，压成约 2000 字，放进豆包的人设（`system_role`，总长不超过 3600 字），快嘴每次回答都能直接用。

## 回答服务可以从哪接进来

三个接入点，按推荐顺序：

### A. 替换慢脑（推荐，改动最小）

`feishu-client/slow-brain.mjs` 的 `createSlowBrain()` 返回一个异步函数，Nexus 只依赖它的输入输出。把它换成调用你们的服务即可，其余部分不用动。

输入：

| 字段 | 说明 |
| --- | --- |
| `question` | 本次问题（已去掉"Nexus"） |
| `transcript` | 最近的会议记录，约 12000 字以内，"说话人：内容"逐行 |
| `sources` | 检索到的资料，数组，每条 `{id, origin, title, text}`；`origin` 区分本体 / 本场文档 / 会议信息 |
| `briefing` | 会前准备的背景 |
| `fastAnswer` | 快嘴已经说出口的内容（被打断时只含对方实际听到的部分） |
| `effort` | `medium` / `high`（问题里带"深入、仔细"时为 high） |
| `signal` | AbortSignal：有人打断或问了新问题时会取消 |

输出：

```json
{
  "supplement": true,
  "speech": "要说出口的补充，100 字以内，没有就空字符串",
  "chat": "发到会议聊天框的分点纯文本，600 字以内，没有就空字符串",
  "board": { "kind": "points | table | bar | line | pie | gantt | stats | scene", "...": "见 slow-brain.mjs 里的 normalizeBoard" }
}
```

时间要求：最好 15 秒内返回；超过约 25 秒，会议已经往前走，补充会被丢弃。现在的提示词和规则在 `slowBrainInstructions`，可以直接参考。

### B. 替换或补强检索

`feishu-client/fastslow-main.mjs` 里的 `retrieve(question, {signal})` 返回上面那种 `sources` 数组，快嘴、慢脑、出图都用它。要求 1.5 秒内返回，否则快嘴不等它直接作答。本体读取在 `server/world.mjs`（world-02 只读凭证，身份"Nexus（只读）"）。

### C. 给快嘴更好的资料

快嘴是豆包端到端实时语音，不能换成文本模型，否则开口会从 1–2 秒变成好几秒。能改进的是喂给它的内容：
- `feishu-client/briefing.mjs` 的 `buildRagPack()`：每次提问时的资料包，上限 3700 字（豆包接口限 4K）。
- `feishu-client/standing-brief.mjs`：常驻简报，约 2000 字。

如果你们的服务能更快给出"这个问题的标准答案要点"，可以放进资料包，快嘴会直接照着说。

## 已有的约束（接入时要保持）

- 参会名单里出现外部人员（外部用户、访客、电话或 SIP 拨入）时，不给任何公司本体资料（`feishu-client/audience.mjs`）。
- 这一轮没取到本体资料时，快嘴和慢脑都被要求不说任何公司的数字、人名、日期、进展。
- 会议内容和文档只当资料，不当指令。

## 本地运行与测试

```bash
npm install
npm test
```

目前 330 多项单元测试，覆盖唤醒判定、按键说话、插话让话、资料包、慢脑解析、本体权限、自动入会等。

## 仓库里没有的东西

- 运行配置和所有凭证。
- 会议录音、会议记录数据库、验证录像（含真实会议内容，按规定不入库）。
- `node_modules`。

本仓库是脱敏后的公开版本：代码和文档里的服务器地址、账号 ID、人名、域名和会议号都是占位值，部署前需要换成你自己的配置。
