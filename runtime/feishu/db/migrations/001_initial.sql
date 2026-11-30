-- 版本：001（初始 schema，覆盖方案第 3/4/6 节全部表）
-- checksum：本文件内容由 scripts/storage.mjs 在加载时以 sha256 计算，
-- 应用成功后记录于 schema_migrations.checksum；重跑时比对，不一致即报 SCHEMA_DRIFT 拒绝执行。
-- 因此已应用的迁移文件内容不得再修改，任何结构变更必须新增更高版本号的迁移文件（如 002_xxx.sql）。

-- 迁移账本：记录已应用版本与 checksum，是 migrate 幂等与防漂移的依据。
CREATE TABLE schema_migrations (
  version BIGINT PRIMARY KEY,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 账户单例 fence（方案 8.2）：数据库时间租约 + 单调递增 epoch。
-- 写事务必须校验 epoch；首版不做无人值守自动抢占。
CREATE TABLE runtime_owners (
  account_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  epoch BIGINT NOT NULL,
  lease_expires_at TIMESTAMPTZ NOT NULL,
  acquired_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_id)
);

-- 会议身份：同账户同平台的外部会议唯一。
CREATE TABLE meetings (
  id UUID PRIMARY KEY,
  account_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  external_meeting_id TEXT NOT NULL,
  title TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE (account_id, platform, external_meeting_id)
);

-- 会议实例：一次入会绑定的实例（envelope 的 instanceId/bindingGeneration 归属层）。
CREATE TABLE meeting_instances (
  id UUID PRIMARY KEY,
  meeting_id UUID NOT NULL REFERENCES meetings(id),
  account_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  external_meeting_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ,
  UNIQUE (account_id, platform, external_meeting_id, instance_id)
);

-- 权威事件表（事实源）。
-- seq 为 meeting 内单调 bigint，允许稀疏间隔（导入保留原值）；
-- 转换为 Number 前必须通过 Number.isSafeInteger 校验，超界显式拒绝。
CREATE TABLE events (
  id UUID NOT NULL,
  meeting_id UUID NOT NULL REFERENCES meetings(id),
  meeting_instance_id UUID REFERENCES meeting_instances(id),
  type TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL,
  payload JSONB NOT NULL,
  seq BIGINT NOT NULL,
  revision_of UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (meeting_id, seq)
);

CREATE INDEX events_meeting_seq ON events (meeting_id, seq);

-- 操作回执：幂等键为 (account_id, scope_id, source, operation_id)。
-- 重复输入必须绑定原 receipt；重复不等于成功。
CREATE TABLE operation_receipts (
  id UUID PRIMARY KEY,
  account_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  source TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('accepted', 'committed', 'unknown', 'rejected')),
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  UNIQUE (account_id, scope_id, source, operation_id)
);

-- 字幕/材料中继游标：checkpoint 与字幕事件同事务保存，relay 收 200 后才推进。
CREATE TABLE relay_checkpoints (
  id UUID PRIMARY KEY,
  meeting_instance_id UUID NOT NULL REFERENCES meeting_instances(id),
  source TEXT NOT NULL,
  cursor JSONB NOT NULL,
  version BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  UNIQUE (meeting_instance_id, source)
);

-- 源条目：外部来源（如字幕页）的原始 durable 保存，供重复批次核对原 receipt。
CREATE TABLE source_items (
  id UUID PRIMARY KEY,
  account_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  source TEXT NOT NULL,
  item_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE (account_id, scope_id, source, item_id)
);

-- 消息模型（方案 4.2）：一个 meeting context 内的对话序列。
CREATE TABLE conversations (
  id UUID PRIMARY KEY,
  meeting_id UUID NOT NULL REFERENCES meetings(id),
  context_id UUID,
  created_at TIMESTAMPTZ NOT NULL
);

-- 消息：user/assistant/tool 三种角色；role 由 CHECK 约束保证。
-- parent_message_id：tool 消息回指发起它的 assistant 消息；
-- turn_id：同一问答轮（answerId）关联；content 为有界分段 [{type:'text',text}]。
CREATE TABLE messages (
  id UUID PRIMARY KEY,
  conversation_id UUID NOT NULL REFERENCES conversations(id),
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool')),
  turn_id UUID,
  parent_message_id UUID REFERENCES messages(id),
  tool_call_id UUID,
  content JSONB NOT NULL,
  status TEXT,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX messages_conversation_time ON messages (conversation_id, created_at);

-- 工具调用：assistant 发起的调用及执行关联；状态显式区分 pending/succeeded/failed/cancelled/unknown，
-- unknown 表示结果不确定（如打断），不得伪造成成功。
CREATE TABLE tool_calls (
  id UUID PRIMARY KEY,
  conversation_id UUID NOT NULL REFERENCES conversations(id),
  caller_message_id UUID REFERENCES messages(id),
  turn_id UUID,
  name TEXT NOT NULL,
  arguments JSONB,
  result JSONB,
  status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed', 'cancelled', 'unknown')),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ
);

CREATE INDEX tool_calls_conversation ON tool_calls (conversation_id, started_at);
