# provider TODO — v0.1.2 预发布执行清单（存算分离从 alpha.2 起）

本文件是 `src/provider/` 端位的近端可执行任务单，服务仓根 [../../TODO.md](../../TODO.md) 的四段晋级；正式版范围与验收见 [ROADMAP.md](ROADMAP.md)，目标架构见 [../../docs/dev-guide/provider.md](../../docs/dev-guide/provider.md)。派给 pi 执行时，一次只派一个可独立验收的勾选组，任务单带迭代上限；现场与本单冲突停下报告，不自行改方案硬做。

> 版本线：`0.1.2-alpha.1`（E2B 阶段）已发布，是本线基线；下列存储重构任务对应待发布的 `0.1.2-alpha.2` 起。版本号与 tag 由负责人在发版轮确认，规划阶段不改 `package.json` 版本号、不打 tag。

## alpha.2 — 存储底座、镜像本地化与执行层替换

### Terraform 存储资源（`manifests/terraform/`）

- [ ] 新增 `nas-pi.tf`：`alicloud_nas_file_system`（NFS / Performance，`prevent_destroy`，tags project/environment/service=qtcloud-pi）、Vpc Access Group + 规则（源 `10.0.0.0/16`、RDWR、no_squash）、主交换机 `alicloud_nas_mount_target`（与 `fc.tf` 的 vSwitch 一致）；输出 `nas_mount_domain`。照 `qtcloud-gitea/manifests/terraform/nas-gitea.tf` 抄结构，不照抄命名。
  - 验收：`terraform init -backend-config=...` 后 `terraform validate` 通过；`terraform plan` 只新增 NAS 相关资源，不替换现有 FC 函数与触发器。
- [ ] 新增 `rds.tf`：`data.terraform_remote_state.platform` 取 `rds_instance_id`；建 `alicloud_db_database(qtcloud_pi, UTF8, prevent_destroy)`、`alicloud_db_account(qtcloud_pi)` + DBOwner 授权（PostgreSQL 仅 DBOwner）。照 `qtcloud-gitea/.../rds.tf`。
  - 验收：plan 显示在共享实例上新建 1 库 1 账号，不新建 RDS 实例；账号密码走 `var.db_password`（sensitive）。
- [ ] 新增 `oss.tf`：私有桶 `qtcloud-pi-data`（Standard、版本控制、SSE-OSS、`prevent_destroy`）+ FC 角色 RAM 策略，仅允许 `oss:GetObject/PutObject/DeleteObject/ListObjects/GetBucketInfo` 作用于该桶及 `exports/ artifacts/ backups/` 前缀。照 `qtcloud-gitea/.../oss.tf` 的策略形状。
  - 验收：`terraform plan` 新增桶与策略；策略 Resource 不含 `*` 全桶写之外的无关授权。
- [ ] 改 `fc.tf`：函数加 `nas_config`（`user_id/group_id` 用变量，建议 `1000`；`mount_points{ server_addr="<nas_mount_domain>:/", mount_dir="/mnt/qtcloud-pi" }`）；环境变量增 `PI_DATA_ROOT=/mnt/qtcloud-pi`、`QTCLOUD_PI_DB_*`（连接串/库/账号，密码敏感）、`QTCLOUD_PI_OSS_BUCKET=qtcloud-pi-data`；规格变量默认改 `2 vCPU / 4096 MB`、`timeout=1800`、`instance_concurrency=2`（最终以实测为准，先写变量默认值并在 README 标注「起步值」）。
  - 验收：`terraform plan` 中 FC 为 in-place 更新（环境变量/规格/挂载），触发器与函数名不变；`disableURLInternet=true` 保持。
- [ ] 新增 `migrations/001_init.sql`：`pi_sessions`、`session_events` 两表 + 索引（DDL 以 dev-guide §2.2 为基线），提供幂等 `create table if not exists`；写一个一次性迁移运行方式（FC 内 `psql` 或 provider 启动 migration，二选一，先在任务结论里报选型）。
  - 验收：在空库执行成功；重复执行不报错、不重复建表。

### 镜像与运行时本地化

- [ ] 改 `Dockerfile`：构建期安装 Node 22（若基础镜像不满足）并 `npm install -g @earendil-works/pi-coding-agent@<锁定版> @k3_2o/pi-remote@0.5.0`（版本与 `config.ts` 默认对齐），不再依赖容器启动时 `/tmp` 下载。
  - 验收：`docker build` 成功；镜像内 `node -v` 主版本 ≥22、`pi --version` 与 pi-remote CLI 存在；断网启动容器（除模型 API 外）不触发 Node/npm 下载。
- [ ] 改 `pi-server.ts`/`config.ts`：移除 `SETUP_SCRIPT` 运行时安装路径与 `PI_NODE_BIN_PATH` 依赖，改为直接用镜像内 `node`/`pi-remote`；保留 `PI_SERVER_CONFIG_PATH` 但 `piArgs` 去掉 `--no-session`（持久会话在 alpha.3 正式接目录，本步可先保留参数化开关 `PI_PERSIST_SESSION`，默认在 alpha.3 打开）。
  - 验收：`npm run typecheck && npm run build` 通过；本地起容器 `/health` 200，日志无 setup 下载。
- [ ] 本地闸门：`npm ci && npm run typecheck && npm test && npm run build` 全绿；`terraform fmt -check -recursive && terraform validate`。

**alpha.2 迭代上限**：最多修 5 轮；Terraform 涉及生产 apply 不在任务内自动执行——任务单只到 `plan`/`validate` 与本地镜像构建，apply 由负责人确认后走部署流水线或手动执行。

## alpha.3 — piSession 台账、执行层本地化与持久会话

- [ ] 新增本地执行适配器替换 `sandbox.ts` 的 E2B 实现：定义 `ExecutionHandle`（`run/runBackground/writeFile/readFile/listFiles`）的 `LocalExecution`（`node:child_process` + `node:fs/promises`），保留 `normalizeWorkspacePath` 路径校验；`WORKSPACE_ROOT` 改为由会话派生 `<PI_DATA_ROOT>/sessions/<id>/workspace`。
  - 验收：单元测试用 tmp 目录覆盖 write/read/list/delete 与 `..`/绝对路径拒绝；现有 `tests/provider.test.ts` 中假沙箱用例改为注入 `LocalExecution` 或保留接口 mock，全绿。
- [ ] 新增 `session-store.ts`（RDS）：`createSession/getSession/updateLease/markStatus/addEvent`，用 `pg` 或 postgres 驱动（依赖加入 `package.json`）；连接串从环境变量读，不硬编码。
  - 验收：对本地/测试 Postgres 跑通 CRUD 与租约更新；连接失败时 `POST /agents` 返回 5xx 且不写内存假成功。
- [ ] 改 `agent-manager.ts`：`create()` 签发 `piSessionId`（不透明，建议 `pis-<ulid>` 或与 `sbx` 无关前缀），RDS 建记录 + 建 NAS 目录 `sessions/<id>/{agent,workspace}`；`agents` Map 降为热缓存；`resolve(id)` 先查缓存→RDS 台账→（alpha.4）冷恢复。
  - 验收：`POST /agents` 回 `201 {"id":"pis-..."}`；RDS 有 active 行；本地/NAS 根下出现两个目录；重复创建 id 唯一。
- [ ] 持久 Pi 启动：`PiServer.start` 的 cwd=`.../<id>/workspace`，环境注入 `PI_CODING_AGENT_DIR=.../<id>/agent`；pi-remote 配置 `piArgs` 去掉 `--no-session`，保留 `--mode rpc --model <model>`。
  - 验收：发两轮消息后 `.../<id>/agent/sessions/` 下出现 `.jsonl`，`.../<id>/workspace` 有 Agent 写入文件；重启 provider 进程后 JSONL 仍在（本步不要求自动续进程，alpha.4 做恢复）。
- [ ] 文件接口根切到会话 workspace：`app.ts` 的 `PUT/GET/DELETE /agents/:id/files` 与 `/files/list` 经 `LocalExecution` 操作 NAS 目录；错误码与字段不变。
  - 验收：现有文件接口测试改为对 tmp `PI_DATA_ROOT` 通过；路径逃逸回 `400`，会话不存在回 `404`。

## alpha.4 — 冷恢复、租约与状态接口

- [ ] 冷恢复：`resolve(id)` 在缓存未命中且 RDS 为 active 时，校验 NAS 目录存在，重新 `new PiServer` + `start` + `waitForHealth` + `createSession(id)`（pi-remote 会话 id 用 piSessionId），从 JSONL 恢复；NAS 目录缺失或 RDS=deleted/expired 抛 `AgentNotFoundError` → `404`。
  - 验收：测试模拟缓存清空 + 新 manager 实例，同一 id 能恢复并继续对话（pi-remote 从 `PI_CODING_AGENT_DIR` 读到历史）。
- [ ] 租约单写者：`lease_owner/lease_expires_at`，处理消息前抢/续租；租约被占且未过期时，同会话请求排队或返回 `409 session_busy`（选型在结论报，建议先串行排队）；实例崩溃后租约到期可被接管。
  - 验收：并发两条消息不产生两个 Pi 子进程写同一目录；伪造过期租约后新实例可接管。
- [ ] 新增 `GET /sessions`（按 caller/status 过滤，可选）与 `GET /sessions/{id}`（状态、最后活跃、过期、租约持有者）；纯增量，不影响既有端点。
  - 验收：返回 RDS 台账字段，不回传敏感环境变量；未知 id 回 `404`。
- [ ] 冷恢复集成测试进 `tests/`：用 tmp `PI_DATA_ROOT` + 测试 Postgres（或 store 接口的内存/fake 实现）覆盖「创建→对话→丢弃 manager→新 manager→同 id 恢复→文件仍在」。

## beta — GC、对账、安全与联调

- [ ] `gc.ts`：`DELETE /agents/{id}` 停进程 + RDS 置 deleted + 删 NAS 会话目录 + 写 `session_events(gc)`；过期扫描把 `expires_at` 到期会话置 expired 并回收；清理幂等、目录不存在视为成功。
- [ ] 对账脚本/函数：列 RDS active 但 NAS 无目录（补建或告警）、NAS 有目录但 RDS 无记录（列孤儿，确认后清）；输出可观测日志。
- [ ] 安全复核：grep 确认密钥不写入 `PI_DATA_ROOT`；`/login` 不被调用；NAS 路径全部经 `normalizeWorkspacePath`；FC 触发器仍 `disableURLInternet`。
- [ ] 与 qtcloud-work 联调（跨仓）：`QTCLOUD_PI_BASE_URL` 指向新函数；验证 SSE/文件/删除/404 新开会话；work 侧回收 agentId 重建逻辑另开任务。
- [ ] 性能基线：记录冷启动到 `/health`、首轮 SSE 首 token、单会话内存峰值、单实例活跃会话数；据此调 FC cpu/memory/concurrency。

## 完成判据（升 rc）

- `npm run typecheck && npm test && npm run build` 全绿；`terraform fmt/validate` 通过；rc 环境完成一次「创建→两轮带文件对话→强制换实例冷恢复→删除→GC 清目录」的真实链路；无阻塞缺陷（口径见仓根 [../../TODO.md](../../TODO.md)）。
