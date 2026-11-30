# world-coagent

Nexus 会议 Co-Agent：一个以独立账号参加飞书会议的会议 Agent。它持续听会；被点名时先由实时语音模型在一两秒内作答，再由推理模型补充更深的判断，同时把图表画到自己的摄像头画面上，把较长的内容发到会议聊天框。公司事实来自外部的本体服务。

> 这是脱敏后的公开版本。代码和文档里的服务器地址、账号 ID、人名、域名、会议号以及“公司进展”正文都是占位值，不对应任何真实环境。部署前需要换成你自己的配置。

## 目录

| 路径 | 内容 |
| --- | --- |
| `runtime/feishu/` | 现役代码：会中快慢脑（npm workspaces），自带本地离线测试台 |
| `feishu-client/`、`server/`、`client/` | 早期版本：飞书参会端和最初的 Google Meet 原型，保留作参考 |
| `after-meeting/` | 会后纪要与事实回流的早期版本 |
| `decision-service/` | 断句与推理强度分类的实验服务 |
| `tools/` | 自动入会、按键说话、探测与评测脚本 |
| `test/` | 早期版本的测试 |

## 快速开始

需要 Node.js 24 及以上。

```sh
cd runtime/feishu
npm ci
npm start
```

打开 http://127.0.0.1:4318 。默认是离线夹具模式，不需要任何凭证，也不调用真实模型和语音。可以输入“测试接口何时交付？”看快速回答，输入“请分析发布风险”看思考回执和慢思考。

运行测试：

```sh
cd runtime/feishu
npm test
npm run check
```

根目录的早期版本另有一套测试：在仓库根目录执行 `npm ci` 和 `npm test`。

## 文档

- [runtime/feishu/README.md](runtime/feishu/README.md)：现役代码的结构、配置和运行方式
- [runtime/feishu/docs/](runtime/feishu/docs/)：配置、部署、输入调试、提示词实验和持久化方案
- [INTEGRATION.md](INTEGRATION.md)：早期版本的整体链路，以及回答服务可以接入的位置
- [after-meeting/README.md](after-meeting/README.md)：会后事实回流

真实会议、真实模型和语音都需要你自己的账号与凭证，配置项见 `runtime/feishu/.env.example`。

## 许可证

本仓库以 [MIT 许可证](LICENSE) 发布。`feishu-client/vendor/` 下打包的第三方代码和模型资源沿用各自的许可证，见该目录里的许可文件。
