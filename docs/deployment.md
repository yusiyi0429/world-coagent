# 独立飞书演示部署

演示实例使用 `nexus-feishu-demo` 容器、独立数据目录和固定镜像版本。正式参会容器及其配置保留，会后 Worker 保持原运行状态。同一个 Nexus 账号同时只允许一个参会实例控制。

容器的 PID/线程数上限为 1024，CPU 上限为 3 核，内存上限为 2 GiB。持续参会检查需要同时观测当前 PID/线程数及其上限。

## 构建与启动

基础镜像包含 Chromium、虚拟显示、noVNC、字体、PulseAudio 和 lark-cli，由 `deployment/base.Dockerfile` 从公共镜像 `node:24.18.0-bookworm-slim` 构建。国内主机可加 `--build-arg APT_MIRROR=mirrors.aliyun.com`。

```sh
docker build -f deployment/base.Dockerfile -t registry.example/nexus-base:<date> deployment
```

推送后用它的摘要作为发布镜像的 `NEXUS_BASE_IMAGE`。发布构建必须显式传入经批准的 `@sha256:` 不可变摘要；Dockerfile 不提供默认 tag，缺少批准摘要时构建应失败。构建前核对来源镜像 ID。构建上下文不包含 `.env`、登录态、业务数据库、测试记录或本地依赖。

```sh
docker build \
  --build-arg NEXUS_BASE_IMAGE='registry.example/nexus-base@sha256:<approved-digest>' \
  --build-arg SOURCE_REVISION=<full-commit> \
  -t nexus-feishu-demo:<commit> .
NEXUS_DEMO_IMAGE='registry.example/nexus-feishu-demo@sha256:<built-digest>' NEXUS_DEMO_DATA=<dedicated-data-directory> NEXUS_DEMO_ENV=<private-env-file> npm run release:check
# staging 中写入完整提交与实际镜像摘要，再以新 release ID 原子安装；脚本不会覆盖旧 release。
printf '%s\n' '<full-commit>' > <staging>/REVISION
printf '%s\n' 'registry.example/nexus-feishu-demo@sha256:<built-digest>' > <staging>/IMAGE
NEXUS_RELEASE_ROOT=<release-root> NEXUS_RELEASE_ID=<release-id> NEXUS_RELEASE_SOURCE=<staging> NEXUS_DEMO_IMAGE='registry.example/nexus-feishu-demo@sha256:<built-digest>' deployment/install-release.sh
NEXUS_DEMO_IMAGE='registry.example/nexus-feishu-demo@sha256:<built-digest>' NEXUS_DEMO_DATA=<dedicated-data-directory> NEXUS_DEMO_ENV=<private-env-file> docker compose -f <release-root>/current/deployment/compose.yaml up -d
```

私有环境文件通过 Compose `env_file` 注入，不复制进镜像，也不作为普通 volume 挂载。镜像只保存源码和锁定依赖。运行环境指定 `NEXUS_DATA_DIR=/data`。启动器派生 `/data/control-token` 和 `/data/camera-token`，供既有演示控制助手使用。

镜像同时包含独立会后 Worker。桌面入口继续只启动会中程序。会后 Worker 由独立进程使用同一镜像运行 `npm run start:after-meeting`，并配置独立队列、只读会议事件源和已授权的 Nexus 身份。纪要发布、通知与本体写入需显式启用。更换桌面镜像不等于已更新会后 Worker。

飞书专用 Chromium、Nexus CLI 身份与 reader 资料在正式参会控制停止、确认没有活跃会议后复制到独立目录。演示运行时使用独立活动 profile。原身份目录、配置文件和队列不覆盖、不回写。

## 存储与关停治理

Compose 栈不包含任何数据库 service：权威 PostgreSQL 由独立管理的外部实例提供，应用启动不建表。运行时只挂 app role secret，迁移 job 只挂 migration role secret；连接配置使用 `POSTGRES_APP_URL(_FILE)` 与 `POSTGRES_MIGRATION_URL(_FILE)`，同用途直值与 secret-file 互斥。部署前用 `npm run config:check` 预检，输出只含布尔、错误码与来源标记，不打印 URL 明文。相关语义见[配置说明](configuration.md)与[执行方案](realtime-persistence-execution-plan.md)第 8 节。

容器日志为有界 json-file（`max-size 5m`、`max-file 2`）；`start.sh` 内子进程日志直写容器 stdout/stderr，不再向 `/data` 追加无界日志文件。关停时 `start.sh` 向子进程发信号后有界等待（10 秒内轮询退出，超时强制终止）；超时未退出的进程如实残留，不宣称 flush 完成。

HEALTHCHECK 总 deadline 为 5 秒：`scripts/healthcheck.mjs` 的子检查（控制端 `/healthz`、控制端 `/readyz` 与 noVNC 桌面）并发执行，共享 4 秒总预算，避免串行请求超出容器超时。

两个健康端点语义不同：`/healthz` 表达缓存存活（进程与模式），`/readyz` 表达存储就绪。`/readyz` 只读引擎已发布状态，不查库、不做长查询：`NEXUS_STORAGE_BACKEND` 未启用（内存投影）时恒为 ready；启用引擎后，任一 meeting lane 因 unknown 未清空或故障关闭即返回 503，响应只含脱敏原因码（如 `LANE_UNKNOWN`）与会议编号，不含 URL 与凭据。

当前实现状态：存储预检、真实 `pg` 驱动、迁移执行器、schema `verify`、显式批准的 authority `cutover`、运行时接线（引擎装配、保存型端点 durable 等待、`/readyz`）、有界日志与有界关停已经实现并完成离线测试。`import-legacy`、真实数据库集成验收、备份恢复演练和生产部署尚未执行。

## 拉会与控制

容器启动后等待新邀请。watcher 将日程、私聊会议链接、邀请卡片和会中呼叫统一发送到本实例 `/join`，随后绑定会议实例并启动字幕与名单中继。所有子进程从同一根目录配置读取本机控制凭证。

控制端口只监听容器内 `127.0.0.1:14682`。`/state`、`/identity`、`/ptt`、`/wake-mode`、`/join`、`/leave` 保留内部 Bearer 鉴权。`/ptt` 接受 `down`、`up`、`stop`。`/identity` 返回演示目标 ID 与镜像构建提交。

noVNC 只发布在宿主回环 `127.0.0.1:14691`。现有演示键盘助手可以通过独立 forced-command 通道连接固定容器 ID；本部署不修改正式默认 relay，也不安装新的 SSH 授权键。

## 运行检查

检查健康状态、镜像构建提交、watcher 身份核验、字幕与名单目标，以及两个音频总线。LangSmith 配置读取项目 `nexus-meeting-nov`，追踪开关为 `true`。`NEXUS_LARK_CLI` 固定为已验证的 `/usr/local/bin/lark-cli`。

上线检查与真人会议验收分别记录。真人测试由使用者通过飞书直接呼叫 Nexus 或发送新的会议链接进行。Chat 独立深入研究保持原配置；本次未开启新的身份映射或研究权限。

## 备份、恢复与回退

上线前由数据库管理方使用 migration 身份或专用备份身份生成一致性备份，记录数据库、schema、备份时间、制品 SHA-256、恢复命令与保留期限。备份文件不得进入源码、镜像或 `/data`；不得使用 app role 执行备份。必须先在隔离恢复目标完成恢复演练，执行 `node scripts/storage.mjs verify`，再以 `NEXUS_ACCOUNT_ID=<account> POSTGRES_RECONCILE_URL_FILE=<read-only-secret-file> npm run storage:reconcile`（若 DBA 未提供专用只读身份，才回退使用 migration secret） 核对会议数、事件数、回执数及事件最大 seq；工具只输出计数和水位，不输出业务正文。未完成恢复演练不得 cutover。

应用回退只停止 `nexus-feishu-demo`，保留其专属数据目录、日志和数据库内容，不运行 `compose down -v`、`docker volume prune` 或 `docker system prune`。若新版本已经写入 PostgreSQL，禁止直接回滚到不识别当前 schema 的旧镜像；先检查迁移兼容范围和 `schema_migrations` checksum。确认兼容后，以 `NEXUS_RELEASE_ROOT=<release-root> NEXUS_ROLLBACK_RELEASE_ID=<old-id> NEXUS_ROLLBACK_IMAGE='repository@sha256:<old-digest>' NEXUS_ROLLBACK_APPROVAL=APPROVE_APPLICATION_ROLLBACK deployment/rollback-release.sh` 原子切换指针，再使用目标 release 的 Compose 重建演示容器。authority 回切必须使用同一显式批准流程取得新 epoch，不能手工复用旧 epoch。

先让演示实例离会并停止演示容器，再确认相关子进程退出。正式容器、Co-Agent 数据和会后服务保持原状。恢复正式参会控制前由其持有者核对目标与登录状态，避免两个实例同时控制同一账号。
