# 量潮云 Pi 适配器开发指南

`qtcloud-pi` 是云上的 **Pi Agent 服务**：对外提供创建会话、发送消息（SSE 流式）、读写工作区文件、释放会话的 HTTP 接口；对内负责运行 Pi 进程、管理会话状态与持久化。

它是一个**独立的 Agent 服务**，不是 qtcloud-work 的内置运行时。qtcloud-work、qtcloud-code 等都是它的调用方：调用方有自己的业务会话与资产，只在需要 Pi 的编码/执行能力时调用 qtcloud-pi，并持有一个不透明的 `piSessionId` 引用。

> **状态说明（2026-12）**：本文档描述 **0.1.2 目标架构**——Pi 直接运行在 FC 容器函数内，用 NAS / RDS / OSS 做存算分离。当前 `main` 上的 `0.1.2-alpha.1` 仍是「FC 薄适配 + E2B Agent Sandbox 远程沙箱」实现（见文末附录 A 的历史验证结论）。目标架构分阶段实施，见根目录 [ROADMAP.md](../../ROADMAP.md)；在 0.1.2 正式发布前，线上链路仍以当前代码与 `src/provider/ROADMAP.md` 为准。

## 1. 架构

### 1.1 目标链路（0.1.2）

```text
调用方（qtcloud-work / qtcloud-code / ...）
  → HTTP（内网触发器，VPC 内）
    → FC 3.0 Web 函数（qtcloud-pi-prod，自定义容器，空闲缩容到 0）
      ├─ provider（Hono/TS）：会话 API、SSE 透传、会话租约与对账
      ├─ Pi 运行时（容器内子进程）
      │    ├─ 一期：pi-remote（HTTP/SSE）+ pi --mode rpc
      │    └─ 二期（可选）：provider 直接 spawn pi --mode rpc（JSONL）
      ├─ NAS（独占文件系统，挂载 /mnt/qtcloud-pi）：会话事实、记忆、工作区文件
      ├─ RDS PostgreSQL（平台共享实例，独立库 qtcloud_pi）：会话台账、租约、审计
      └─ OSS 私有桶（qtcloud-pi-data）：归档、导出、产物交换
```

与 0.1.x 的根本差异：**不再为每个 Agent 创建 E2B 微虚拟机**。FC 容器本身就是隔离的 Linux 运行环境，Pi 进程、命令执行、文件读写都在容器内；会话的持久状态落到独立存储，FC 实例缩容/回收后，新实例挂载同一 NAS 目录、从 RDS 读台账即可冷恢复。

### 1.2 为什么去掉 E2B 沙箱

- 当前调用方是受控的内部服务（单租户），不运行不可信第三方代码，FC 容器隔离等级足够；E2B 的 VM 级强隔离与每会话沙箱账单在现阶段是过度成本。
- FC 自定义容器 / Web 函数支持 SSE 流式响应（按 `Transfer-Encoding: chunked` 判定），执行超时最长可到 86400 秒，能承接 Pi 的流式长对话。
- FC 支持挂载 NAS，且阿里云提供会话级动态挂载能力（按 SessionID 挂载专属 NAS 子目录、指定 UID/GID），覆盖多会话持久化与隔离需求。
- 去掉了 PrivateLink、E2B API Key、沙箱模板、沙箱 TTL 与孤儿沙箱清理这一整套外部依赖。

**明确接受的代价**：失去「删沙箱即清理 + VM 强隔离」。补偿手段是 NAS 每会话目录隔离与配额、RDS 会话租约、GC 对账任务，以及内网入口 + 调用方鉴权。若未来要运行不可信代码，再把「执行环境」抽象为 FC 本地 / E2B 可切换，当前不预先做这层抽象。

## 2. 存储拓扑（NAS / RDS / OSS / 本地盘）

沿用 qtcloud-gitea 已验证的三层分工范式：**要文件锁和原子改名的「活文件」上 NAS；要查询、事务、并发租约的结构化状态上 RDS；大文件、冷数据、归档上 OSS；可丢弃的程序与派生索引放容器本地盘。**

### 2.1 NAS：Pi 的在线权威文件存储

- 使用 **qtcloud-pi 独占的性能型 NFS 文件系统**（一应用一 NAS，与 qtcloud-gitea 的 `nas-gitea.tf` 同构），在应用主交换机创建挂载点，FC 挂载到 `/mnt/qtcloud-pi`。
- 应用使用独占根目录 `/mnt/qtcloud-pi/`，每个 piSession 一个子目录：

```text
/mnt/qtcloud-pi/
├── sessions/
│   └── <piSessionId>/
│       ├── agent/          # 作为 PI_CODING_AGENT_DIR（Pi 配置与会话/记忆根）
│       │   ├── sessions/   # Pi 会话事实 JSONL（按工作目录分子目录）
│       │   ├── pi-hermes-memory/   # MEMORY.md / USER.md / STANDING.md / sessions.db（索引，见 2.4）
│       │   └── projects-memory/     # 项目级 MEMORY.md
│       └── workspace/      # Pi 进程 cwd，Agent 读写的代码与工作区文件
└── ...（GC 清理过期会话目录）
```

- Pi 启动时设置 `PI_CODING_AGENT_DIR=/mnt/qtcloud-pi/sessions/<id>/agent`，工作目录切到 `.../<id>/workspace`；**去掉 0.1.x 注入的 `--no-session`**，让云端 Pi 与本机一样追加写自己的 JSONL 会话事实。
- 路径仍由 provider 做严格校验：文件接口的 `path` 必须是会话 `workspace/` 内的相对路径，拒绝绝对路径、反斜杠、空段、`.` 与 `..`（沿用现有 `normalizeWorkspacePath` 纪律）。
- NAS 目录属主固定为容器运行用户（参考 gitea 的 `1000:1000`），容器启动脚本首次运行时创建根目录并 chown。

### 2.2 RDS：qtcloud-pi 服务的控制面台账

- 复用 `quanttide-platform` 管理的**共享 RDS PostgreSQL 实例**（通过 `terraform_remote_state` 读 `rds_instance_id`、连接串与端口，与 qtcloud-gitea 的 `rds.tf` 完全一致）。
- 在共享实例上新建应用独立数据库 `qtcloud_pi` 与账号 `qtcloud_pi`，权限 `DBOwner`；不新建 RDS 实例。
- RDS 只存 **qtcloud-pi 适配服务自己的结构化状态**，不存 Pi 内部的对话内容（对话事实在 NAS 的 JSONL），也不替代调用方的业务库。

一期表结构草案（实施时以 migration 为准）：

```sql
-- 会话台账：一个 piSession 一行
create table if not exists pi_sessions (
  id              text primary key,              -- piSessionId，qtcloud-pi 签发，不透明
  status          text not null default 'active', -- active | expired | deleted
  model           text,
  template        text,
  nas_dir         text not null,                -- 该会话在 NAS 上的根目录
  caller          text,                         -- 调用方标识（qtcloud-work / qtcloud-code ...）
  external_ref    text,                         -- 调用方侧会话/对话标识（仅引用，不解析）
  fc_instance_id  text,                         -- 当前亲和的 FC 实例（软亲和，仅加速）
  lease_owner     text,                         -- 当前持有该会话写权的实例/进程
  lease_expires_at timestamptz,                 -- 租约到期时间，过期可被其他实例接管
  created_at      timestamptz not null default now(),
  last_active_at  timestamptz not null default now(),
  expires_at      timestamptz,
  deleted_at      timestamptz
);

-- 审计与生命周期事件
create table if not exists session_events (
  id          bigserial primary key,
  session_id  text not null references pi_sessions(id),
  type        text not null,                    -- created | resumed | leased | released | expired | gc | error
  actor       text,
  detail      jsonb,
  created_at  timestamptz not null default now()
);

create index if not exists idx_pi_sessions_status_active on pi_sessions(status) where status = 'active';
create index if not exists idx_session_events_session on session_events(session_id, created_at);
```

用途：FC 缩容到 0 / 多实例弹性时，会话是否存在、归属、租约、过期时间都以 RDS 为权威；替代 0.1.x 的进程内 `Map` 与「靠上游 OSS JSON 记 agentId」的过渡做法。

### 2.3 OSS：归档、导出与产物交换

- 新建应用私有桶 `qtcloud-pi-data`（私有、版本控制、服务端加密），FC 角色按前缀授予最小读写权限（参考 qtcloud-gitea 的 `oss.tf` RAM 策略）。
- 对象前缀建议：`exports/`（脱敏后的会话 JSONL/Markdown 导出）、`artifacts/`（工作区产物的对外交换副本）、`backups/`（台账导出与配置备份）。
- **不把 OSS 当在线工作目录**：ossfs/对象存储对文件锁、原子 rename、SQLite 与大量小文件不友好；在线热数据在 NAS，OSS 只做冷存储与跨服务交换。

### 2.4 容器本地盘：程序与可重建索引

- 容器镜像内预装 Node 22 与 `@earendil-works/pi-coding-agent`、`@k3_2o/pi-remote`（版本在镜像构建时锁定），不再像 0.1.x 那样每次启动在 `/tmp` 下载安装。
- `pi-hermes-memory` 的 `sessions.db`（SQLite 检索索引）是从 JSONL + Markdown **派生、可重建**的：一期放容器本地盘，不放在被多实例共享写的 NAS 上（SQLite 文件锁在共享文件系统 + 多写者下有损坏风险）。实例回收后从 NAS 的 JSONL/Markdown 重新导入即可。
- 若后续要求搜索索引跨实例保留，再把 `sessions.db` 放到该会话**独占的 NAS 子目录**（单会话单写者），属于优化项，不是一期必需。

## 3. 会话与进程模型

### 3.1 身份

- qtcloud-pi 对外签发自己的 `piSessionId`（不透明字符串，调用方不得解析其内容）；它内部对应 RDS 一行与 NAS 一个目录。
- 0.1.x 直接把 E2B `sandbox.id` 当 `agentId` 返回；0.1.2 起 id 语义变为 piSessionId，与底层运行位置解耦——会话可能在不同 FC 实例、不同 Pi 进程上恢复，但 piSessionId 不变。

### 3.2 热复用与冷恢复

- **热路径**：请求落到持有该会话租约的同一 FC 实例，且 Pi 子进程/pi-remote 仍存活，直接转发 SSE。
- **冷恢复**：实例被回收或落到其他实例时，provider 从 RDS 读台账、确认 NAS 目录存在，在该会话目录下重新启动 Pi（指向同一 `PI_CODING_AGENT_DIR` 与 `workspace/`），Pi 从 JSONL 恢复会话历史后继续。
- 恢复边界与社区 `zen8labs/pi-cloud-agent` 的结论一致：**只保证从最后一个完整完成的轮次恢复，不保证轮次中途续跑**；流式中断由调用方重试，provider 保证会话状态与文件不损坏。

### 3.3 单写者与租约

- 同一个 piSession 同一时刻只允许一个 Pi 进程写其 NAS 目录（沿用 qtcloud-gitea 对 NAS「单实例读写，不做多副本共享写」的纪律）。
- provider 在 RDS 用 `lease_owner` + `lease_expires_at` 实现软租约：实例处理会话前抢租约，处理期间/长连接期间续租；租约过期后其他实例可接管并启动恢复。
- FC 的实例亲和（SessionID/会话管理）只做**加速**，不作为正确性依赖；正确性由 NAS 持久化 + RDS 租约保证。
- 不同 piSession 使用不同 NAS 子目录，可分布在不同 FC 实例并发。

### 3.4 生命周期与 GC

- 创建会话：RDS 建记录 → 建 NAS 目录 →（惰性）启动 Pi。
- `DELETE /agents/{id}`（语义为删除/释放 piSession）：停止该会话 Pi 进程 → RDS 置 `deleted` → 由 GC 任务异步删除 NAS 会话目录并写 `session_events(gc)`；OSS 归档按保留策略处理。
- 过期：`expires_at` 到期的 active 会话由对账任务标记 `expired` 并回收目录；FC 删实例**不会**自动清 NAS，必须有这一步，避免存储泄漏（对应 0.1.x 的孤儿沙箱问题）。
- GC 与对账以 RDS 台账 + NAS 实际目录双向核对：有台账无目录（补建/告警）、有目录无台账（归属确认后清理）。

## 4. HTTP 接口

一期保持现有接口形状，降低调用方改动；`{id}` 语义改为 piSessionId：

```text
GET    /health
POST   /agents                          # 创建 piSession，返回 { "id": "<piSessionId>" }
POST   /agents/{id}/messages            # 发送消息，SSE 流式返回（token/thinking/tool_*/done/error）
DELETE /agents/{id}                     # 释放会话及其 Pi 进程（NAS 目录由 GC 清理）
PUT    /agents/{id}/files               # 写会话 workspace 内文件  { path, content }
GET    /agents/{id}/files?path=...      # 读文件
GET    /agents/{id}/files/list?prefix=  # 列文件
DELETE /agents/{id}/files?path=...      # 删文件
```

规划中（随控制面完善新增，不破坏现有接口）：

```text
GET    /sessions                        # 列会话（可按 caller/status 过滤）
GET    /sessions/{id}                   # 查会话状态、租约、最后活跃时间
```

错误语义：会话不存在或已被 GC 清理返回 `404`；调用方（如 qtcloud-work）收到 `404` 后应**新开一个 piSession** 并重试当前轮次，而不是假设旧 id 可复活。会话运行中的上游错误返回 `502`，参数错误 `400`。

## 5. 部署与 Terraform

### 5.1 FC 函数规格（起步值，按实测调整）

- 自定义容器（custom-container）Web 函数，监听 `0.0.0.0:3000`（或 `PORT`），内网 HTTP 触发器 `disableURLInternet = true`。
- 规格从 0.1.x 的 `0.5 vCPU / 512 MB` 上调：**建议 `2 vCPU / 4 GB` 起步**（Pi + Node + pi-remote + 工具链），按内存峰值实测调整；单实例并发会话数（`instance_concurrency`）降到 **1~3**，靠多实例水平扩展而非单实例堆会话。
- 函数执行超时上调到至少 `1800` 秒（长任务/长 SSE），SSE 依赖 chunked 流式响应，确保响应头不被缓冲。
- VPC 配置沿用平台 VPC、交换机与安全组（访问 RDS 与 NAS 挂载点需要）。

### 5.2 Terraform 资源

在现有 `manifests/terraform/` 上扩展（参考 qtcloud-gitea 目录）：

- `nas-pi.tf`：`alicloud_nas_file_system`（Performance/NFS，`prevent_destroy`）、Access Group/Rule、主交换机挂载点、输出挂载域名。
- `rds.tf`：通过 `data.terraform_remote_state.platform` 拿共享 RDS，创建 `alicloud_db_database(qtcloud_pi)`、`alicloud_db_account(qtcloud_pi)` 与 DBOwner 授权（`prevent_destroy`）。
- `oss.tf`：`alicloud_oss_bucket(qtcloud-pi-data)`（私有/版本控制/SSE）+ FC RAM 角色的最小 OSS 读写策略。
- `fc.tf`：函数增加 `nas_config`（挂载 `/mnt/qtcloud-pi` 到 NAS 挂载点根，配置 `user_id/group_id`）、RDS 与 NAS 所需环境变量、上调规格与超时。
- 环境变量：`PI_MODEL`、`DEEPSEEK_API_KEY`（敏感）、`GITEA_BASE_URL`、`GITEA_TOKEN`（敏感，可选）、`PI_CODING_AGENT_DIR` 根、NAS/RDS 连接（RDS 连接串与账号密码经环境变量注入，密码进 Terraform state 的问题与 qtcloud-gitea 相同，后续迁密钥管理）。
- 0.1.x 的 E2B 相关变量与 PrivateLink 终端节点资源（`e2b_*`、`service_*`、`endpoint_*`）在迁移验证期**保留不删**，作为回退；0.1.2 稳定后在独立提交中移除。

### 5.3 发布

- 沿用 `.github/workflows/deploy.yml`：推送 `provider/v*` tag 构建镜像推 ACR，再 `terraform apply` 更新 FC 与存储资源。
- 镜像必须在构建期锁定 Node 22 与 Pi/pi-remote 版本，容器启动不再依赖运行时联网安装（`pi-server.ts` 中 `/tmp` 下载逻辑在本地化改造中移除）。

## 6. 安全与凭据

- 入口仅内网：HTTP 触发器关闭公网 URL，只接受同 VPC 流量；调用方鉴权（服务 JWT / 令牌）由调用方侧与 qtcloud-pi 内网边界共同保障，qtcloud-pi 侧规划增加可选服务令牌校验。
- 模型与 Gitea 凭据只经 FC 环境变量注入子进程环境，**不写入 NAS 的 agent 目录、不写进会话 JSONL/记忆**；云端 Pi 禁止交互式 `/login`（避免真实凭据落盘）。
- NAS 按会话目录隔离，文件接口做路径逃逸校验；后续多租户时为每会话目录配置 NAS Directory Quota，并评估 FC 会话级动态挂载（独立 UID/GID）。
- 会话导出（CLI `session export`）必须先过脱敏规则再落 OSS/外发。

## 7. 与调用方（qtcloud-work 等）的边界

- qtcloud-pi 拥有：piSession 生命周期、Pi 会话事实（JSONL）、Pi 记忆、执行工作区（NAS）。
- 调用方拥有：自己的业务会话/对话历史、业务工作区产物正本（如 qtcloud-work 的 OSS 桶）、用户与租户模型。
- 调用方的会话记录里最多保存一个**不透明 piSessionId 引用**与必要的同步摘要；不再由调用方实现「agentId 映射、沙箱重建重试」等 Pi 运行时逻辑（0.1.x 中 qtcloud-work `assistant/sessions/<id>.json` 的 `agentId` 与 404 重建逻辑属于过渡集成态，0.1.2 后逐步收回到 qtcloud-pi）。
- 需要把 Pi 工作区成果沉淀为业务资产时，走调用方既有的 `workspace/changes` → `apply` 流程或 qtcloud-pi 的导出到 OSS，不把 NAS 当作跨服务的业务事实源。

## 8. 实施与验证要点

1. **存储底座**：Terraform 建 NAS / RDS 库表 / OSS 桶，FC 挂上 NAS，RDS 连通性与 NAS 读写、属主验证通过。
2. **provider 本地化**：把 `sandbox.ts` 的 E2B `SandboxHandle` 替换为容器内 `fs` + `child_process` 实现（run/writeFile/readFile/listFiles），根目录指向 NAS 会话目录；`AgentManager` 改为 piSession + RDS 台账 + 租约。
3. **持久化与冷恢复（最关键验收）**：去 `--no-session`、`PI_CODING_AGENT_DIR` 指 NAS；连续两轮对话后强制销毁 FC 实例/换新实例，用同一 piSessionId 继续，验证 JSONL 历史、记忆、workspace 文件均在，`sessions.db` 可从 JSONL 重建。
4. **并发与租约**：同一会话并发请求不产生双写；租约过期后能被另一实例接管恢复。
5. **GC 对账**：删除/过期会话后 NAS 目录被清理，RDS 与 NAS 无孤儿。
6. **调用方联调**：qtcloud-work 指向新 `QTCLOUD_PI_BASE_URL`，消息/文件/删除链路与 404 新开会话语义验证通过。

## 9. 社区方案依据（调研结论）

- **Pi 原生会话存储可重定向**：Pi 默认写 `~/.pi/agent/sessions/`，支持 `--session-dir` / `PI_CODING_AGENT_SESSION_DIR` / `PI_CODING_AGENT_DIR` 改位置；`--no-session` 才是完全不归档。这是把会话目录挂到 NAS 的官方抓手。
- **Kubernetes Agent Sandbox 的 Pi 示例**：用两个持久卷分别挂 `/workspace`（代码）与 `/root/.pi/agent`（Pi 设置与会话），印证「Pi 状态目录独立持久卷」是通用做法。
- **zen8labs/pi-cloud-agent 的云会话模型**：Postgres 存会话身份/事件/检查点，沙箱提供方存文件系统检查点；控制器不解析底层 id（不透明 `WorkspaceRef`）；每轮完成后做检查点、只从完整轮次恢复；reconciler 清理孤儿资源。本方案的 RDS 台账、不透明 piSessionId、租约与 GC 对账与之同构。
- **Pi Durable（官方，实验性）**：`@earendil-works/pi-durable` 提供存储接口（SQLite/JSONL/Cloudflare DO 等）与可替换执行环境，主张存储与执行分离、应用状态与对话在同一原子提交。方向正确但 API 不稳定、需换 harness，**现阶段不采用**，持续跟踪作为 0.3.x 之后的评估项。
- **E2B 官方 `pi-extension` 与腾讯 CubeSandbox 集成**：代表「每会话微虚拟机 + pause/resume 快照」路线；本方案选择 FC 容器 + NAS 而非该路线，但其「状态目录与工作区独立持久、凭据不进会话、单写者」的纪律仍然适用。
- **阿里云 FC + NAS**：FC 支持挂载 NAS（单函数最多 5 个 NAS 挂载点，本地目录建议 `/mnt`、`/data` 等），并支持按 SessionID 的会话级动态挂载与 UID/GID 隔离（动态挂载/会话隔离能力需确认白名单）；一期用静态挂载共享 NAS + 应用层会话分目录。

## 附录 A：0.1.x E2B 阶段历史验证结论（存档）

以下为 2026-12 在「FC 薄适配 + Agent Sandbox 极速版（E2B 兼容）」路线下已验证的事实，作为改造前基线保留；0.1.2 落地后本节仅作历史参考。

### A.1 本地验证（pi-remote 0.5.0 + Pi 1.10.0）

- `POST /v1/chat` 返回 SSE，`token` 事件逐段到达增量文本，`done` 结束。
- 显式创建会话并在后续请求携带同一 `sessionId`，多轮上下文可保持。
- 中断需经 WebSocket 发送 `{"type":"command","requestId":"...","payload":{"type":"abort"}}`，`agent_end` 返回 `stopReason=aborted`；HTTP 通道无 abort 接口。
- 一个 pi-remote 会话对应一个 Pi 进程，`DELETE /v1/sessions/:id` 释放进程；会话状态仅在服务进程内存，重启丢失，默认空闲 30 分钟重置。
- `/v1/chat` 不传 `sessionId` 时创建临时会话并在回复后停用，需显式创建并传递 `sessionId`。

### A.2 线上 Agent Sandbox 验证

- 控制面：`aliyun sandbox` CLI 插件仅覆盖团队、模板、配额、API Key 等控制面操作，沙箱创建与命令执行通过 E2B SDK（`e2b@2.50.0`）。
- 模板 `base` 含 Node v20.20.2，而 Pi 1.10.0 需要 Node 22（依赖 `node:module` 的 `enableCompileCache`），启动时在 `/tmp` 安装 Node 22 与 Pi/pi-remote。
- Pi 配置经 `pi-server.json` 的 `piArgs` 注入 `--mode rpc --no-session --model <model>`；`DEEPSEEK_API_KEY`、`GITEA_BASE_URL`、`GITEA_TOKEN` 透传进沙箱内 Pi 进程。
- VPC 内客户端经 PrivateLink 私网域名完成健康检查、创建会话、SSE 多轮对话与删除会话；沙箱销毁后 FC 创建的 VPC ENI 延迟回收。
- 账单教训：早期每次部署新建服务沙箱而不清理旧实例，叠加 24 小时 TTL，造成沙箱堆积；后用低配模板、1 小时 TTL 与部署后清理止血。根因是 qtcloud-pi 没有自己的会话/资源台账——这正是 0.1.2 用 RDS + GC 解决的问题。

## 附录 B：CI 与 Terraform 现状

- `.github/workflows/ci.yml`：推送与 PR 时运行 `npm ci`、类型检查、测试与构建。
- `.github/workflows/deploy.yml`：推送 `provider/v*` tag 或手动触发时，构建镜像推送 ACR，再 Terraform apply 更新 FC 函数与内网 HTTP 触发器。
- `manifests/terraform/`：当前管理 FC 函数、RAM 角色、HTTP 内网触发器与（E2B 阶段的）Agent Sandbox PrivateLink 终端节点；0.1.2 新增 NAS/RDS/OSS 资源（见 5.2）。
- FC 内网触发器地址由 Terraform output `fc_http_intranet_url` 输出，形如 `https://<function>.<region>-vpc.fcapp.run`，即调用方的 `QTCLOUD_PI_BASE_URL`。
