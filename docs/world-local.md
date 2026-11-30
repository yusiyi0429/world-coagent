# 本机 world 联调环境

开发 world 接入层和飞轮时，用 world-ontology 仓库自带的隔离验收栈（PostgreSQL 加 MinIO，跑在 Docker 里），不连任何线上实例。2026-12-01 在 world-ontology `d784858a` 上实测可用：coagent 用到的读接口都返回 200，会后回流的提交、读结果、更正完整走通一轮。

下文的 `$WORLD_SRC` 是 world-ontology 的检出目录，`$W` 是你选的一个本机状态目录（不在任何仓库里）。凭证只写进 `$W` 下权限为 600 的文件，不打印。

## 一次性准备

1. 复制 `$WORLD_SRC/acceptance/runtime/infra.py` 和同目录的 `compose.yaml` 到 `$W`，改三个常量：`ROOT` 指向 `$WORLD_SRC`，`STATE` 指向 `$W/state`，`PROJECT` 改成 `coagent-world-local`（`compose.yaml` 的 `name` 同改）。用独立的项目名，不会碰到 world 自己的验收容器。
2. 建 Python 环境，不动 world 仓库自己的 `.venv`：

   ```sh
   (cd "$WORLD_SRC" && UV_PROJECT_ENVIRONMENT="$W/venv" uv sync --frozen --extra s3)
   export WORLD_ACCEPTANCE_PYTHON="$W/venv/bin/python"
   python3 "$W/infra.py" up
   ```

3. 按 `$WORLD_SRC/deploy/world-02/provision-and-install.sh` 第 5 步的顺序供给一个 scope 并签发凭证，契约版本用 `world/0.3`。world-control 通过 `infra.py run --migration -- "$W/venv/bin/world-control" ...` 调用。spec 照 `deploy/world-02/spec.example.json` 写，另加两个 Agent：
   - 只读身份，签发时加 `--read-only`，给 coagent 读 world 用（`MEETING_WORLD_READ_TOKEN`）。
   - 会后回流身份，用 `configure-source-service` 绑定一个来源，`target_task_ids` 列出允许写入的 Task。
4. 启动 API，再用 world 自带的冒烟脚本播种一条 0.3 主干：

   ```sh
   (cd "$WORLD_SRC" && "$W/venv/bin/python" -m uvicorn memory_service_app.main:app --host 127.0.0.1 --port 18010)
   (cd "$WORLD_SRC" && "$W/venv/bin/python" deploy/world-02/smoke.py http://127.0.0.1:18010 "$W/out" --contract-version world/0.3)
   ```

   冒烟脚本建完的 Task 都已结束。要有一个进行中的 Task 作为回流目标，需在同一个 Mission 下再建一个，依次执行 `world_assign`、`world_confirm_task_plan`、`world_start`。

## 日常启停

```sh
python3 "$W/infra.py" start   # 幂等，重跑迁移与授权
# 再启动上面的 uvicorn
python3 "$W/infra.py" stop    # 保留数据卷
```

彻底删除数据卷（不可逆）：`docker compose -p coagent-world-local down -v`。

## coagent 的配置

```sh
MEETING_WORLD_URL=http://127.0.0.1:18010
NEXUS_LOCAL_WORLD=1
```

`MEETING_WORLD_READ_TOKEN` 填只读身份的令牌。会后回流的令牌文件路径写在 `--world-config-file` 指向的配置里。

## 已知的坑

- 回流路由没有来源 ID 这一段，是 `/v1/world-service/sources/connection`、`/imports` 这些。来源由令牌绑定的授权决定。
- 写 Task 时 `field_key` 必须是 `state/current_state`，写 Mission 时是 `record/progress`。别的值会停在待核，原因是 `field_unknown`。
- 只读身份调 `connection` 返回 403。绑定了来源的 Agent 不能再走通用的 `/v1/actions` 写入。所以读和回流用两个身份。
- MinIO 镜像已从上游删除。新机器要按 world 仓库 `acceptance-smoke.yml` 的做法，设 `WORLD_ACCEPTANCE_MINIO_IMAGE` 和 `WORLD_ACCEPTANCE_MC_IMAGE`。
- 只启动了 API，没启动 world 的 worker。回流不依赖 worker，但来源提醒这类异步效果没有验证。
