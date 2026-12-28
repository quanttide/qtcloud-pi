-- qtcloud-pi 控制面台账初始化 DDL（PostgreSQL）
-- 基线见 docs/dev-guide/provider.md §2.2
--
-- 执行方式：由 provider 启动时迁移执行，或一次性 psql 执行：
--   psql "$QTCLOUD_PI_DB_URL" -f src/provider/migrations/001_init.sql
-- 重复执行安全（全部语句带 if not exists）。

-- 会话台账：一个 piSession 一行
create table if not exists pi_sessions (
  id               text primary key,              -- piSessionId，qtcloud-pi 签发，不透明
  status           text not null default 'active', -- active | expired | deleted
  model            text,
  template         text,
  nas_dir          text not null,                 -- 该会话在 NAS 上的根目录
  caller           text,                          -- 调用方标识（qtcloud-work / qtcloud-code ...）
  external_ref     text,                          -- 调用方侧会话/对话标识（仅引用，不解析）
  fc_instance_id   text,                          -- 当前亲和的 FC 实例（软亲和，仅加速）
  lease_owner      text,                          -- 当前持有该会话写权的实例/进程
  lease_expires_at timestamptz,                   -- 租约到期时间，过期可被其他实例接管
  created_at       timestamptz not null default now(),
  last_active_at   timestamptz not null default now(),
  expires_at       timestamptz,
  deleted_at       timestamptz
);

-- 审计与生命周期事件
create table if not exists session_events (
  id         bigserial primary key,
  session_id text not null references pi_sessions (id),
  type       text not null,                       -- created | resumed | leased | released | expired | gc | error
  actor      text,
  detail     jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_pi_sessions_status_active on pi_sessions (status) where status = 'active';
create index if not exists idx_session_events_session on session_events (session_id, created_at);
