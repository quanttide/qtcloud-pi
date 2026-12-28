# provider TODO — v0.1.2 预发布执行清单（存算分离从 alpha.2 起）

本文件是 `src/provider/` 端位的近端可执行任务单，服务仓根 [../../TODO.md](../../TODO.md) 的四段晋级；正式版范围与验收见 [ROADMAP.md](ROADMAP.md)，目标架构见 [../../docs/dev-guide/provider.md](../../docs/dev-guide/provider.md)。派给 pi 执行时，一次只派一个可独立验收的勾选组，任务单带迭代上限；现场与本单冲突停下报告，不自行改方案硬做。

> 版本线：`0.1.2-alpha.1`（E2B 阶段）已发布，是本线基线。**负责人已决定：原 alpha.3 / alpha.4 的台账、持久会话、冷恢复、租约、状态接口全部并入当前 `v0.1.2` 线在本地继续完成，完成前不发版。** 下列 alpha.2 已完成存储底座/镜像/本地执行；alpha.2 合并剩余按「台账存储层 → manager 持久化与冷恢复 → 租约与状态接口 → GC/对账」四单推进，发版号在完成后由负责人定（可能直接 beta/rc）。版本号与 tag 在发版轮才改 `package.json`/打 tag。

## alpha.2 — 存储底座、镜像本地化与执行层替换（代码已完成，本地提交；未发版/未 apply）

> 落地提交：`4744c9e`（Terraform 存储底座 + DDL + CI 接线）、`7703ba9`（镜像预装）、`9096c5e`（LocalExecution 原语）、`7bad255`（运行时本地化接线）。验收：`terraform fmt/validate` 通过；DDL 在 PostgreSQL 16 实跑两遍幂等；镜像内 `pi-remote 0.5.0` `/v1/health` 真实冒烟通过；`npm run typecheck && npm test` 19/19、`npm run build` 通过。生产 `terraform apply` 与 tag 发布仍待负责人。

### Terraform 存储资源（`manifests/terraform/`）

- [x] 新增 `nas-pi.tf`：`alicloud_nas_file_system`（NFS / Performance，`prevent_destroy`，tags project/environment/service=qtcloud-pi）、Vpc Access Group + 规则（源 `10.0.0.0/16`、RDWR、no_squash）、主交换机 `alicloud_nas_mount_target`（与 `fc.tf` 的 vSwitch 一致，用 `local.platform.vswitch_id`，非 PrivateLink 的 `vswitch_id_h`）；output `pi_nas_file_system_id` 留本文件，`pi_nas_mount_domain` 统一放 `outputs.tf`（避免重名）。照 `qtcloud-gitea/.../nas-gitea.tf` 结构，不照抄命名。
  - 验收：`terraform validate` 通过；`terraform plan` 待有 OSS state 凭证的 CI/负责人环境执行（本地 shell OSS 凭证 invalid，未跑 plan；未 apply）。
- [x] 新增 `rds.tf`：`data.terraform_remote_state.platform` 取 `rds_instance_id`；建 `alicloud_db_database(qtcloud_pi, UTF8, prevent_destroy)`、`alicloud_db_account(qtcloud_pi)` + DBOwner 授权（PostgreSQL 仅 DBOwner）。
  - 验收：`terraform validate` 通过；真实建库待 apply；账号密码走 `var.db_password`（sensitive、无 default）。
- [x] 新增 `oss.tf`：私有桶 `qtcloud-pi-data`（Standard、版本控制、SSE-OSS、`prevent_destroy`）+ FC 角色 RAM 策略，仅允许 `oss:GetObject/PutObject/DeleteObject/ListObjects/GetBucketInfo/AbortMultipartUpload/ListParts` 作用于该桶及桶内对象。
  - 验收：`terraform validate` 通过；策略 Resource 限定本桶与 `/*`。
- [x] 改 `fc.tf`：函数加 `nas_config`（`user_id/group_id=1000`；`mount_points{ server_addr="<nas_mount_domain>:/", mount_dir="/mnt/qtcloud-pi" }`）；环境变量增 `PI_DATA_ROOT=/mnt/qtcloud-pi`、`QTCLOUD_PI_DB_HOST/PORT/NAME/USER/PASSWORD`、`QTCLOUD_PI_OSS_BUCKET=qtcloud-pi-data`；规格默认改 `2 vCPU / 4096 MB`、`timeout=1800`、`instance_concurrency=2`（起步值，待实测调）。
  - 验收：`terraform validate` 通过；`disableURLInternet=true` 与函数名/触发器未改；真实 in-place plan 待 CI。
- [x] 新增 `src/provider/migrations/001_init.sql`：`pi_sessions`、`session_events` 两表 + 两条索引，全部 `create ... if not exists`。
  - 验收：已用临时 `postgres:16-alpine` 实跑首遍建表、二遍幂等（NOTICE already exists）。**迁移执行机制未定**：alpha.3 接 provider 启动迁移（RDS 台账同一单），CI 不放假的迁移步骤。

### 镜像与运行时本地化

- [x] 改 `Dockerfile`：运行阶段改 `node:22-bookworm-slim`（glibc），装 `bash/curl/ca-certificates/git`，`npm install -g @earendil-works/pi-coding-agent@1.10.0 @k3_2o/pi-remote@0.5.0`（与 `config.ts` 默认对齐），`chown -R node:node /app`，`USER node`（uid=1000 对齐 NAS）。
  - 验收：`docker build` 成功；容器内 `node v22.24.0`、`pi --version=1.10.0`、`pi-remote` 0.5.0 在 PATH、`id -u=1000`；`pi-remote start --host 127.0.0.1` 后 `/v1/health` 真实返回 `{"status":"ok"}`。
- [x] 改 `pi-server.ts`/`config.ts`/`agent-manager.ts`：删除运行时 setup 脚本与 `PI_NODE_BIN_PATH` 下载路径，`setup()` 只校验 PATH 中 `pi-remote`/`pi` 并写 `agentDir/pi-server.json`；`start()` 直接跑全局 `pi-remote start --port <分配端口> --host 127.0.0.1 --config ...`，注入 `PI_CODING_AGENT_DIR`/`HOME`/`DEEPSEEK_*`/`GITEA_*`；`baseUrl=http://127.0.0.1:<port>`；端口在 200 窗口内进程内分配并在删除/失败时释放。
  - **偏差（按计划后置）**：本单**保留 `--no-session`**，Pi 会话 JSONL 持久化与去 `--no-session` 在 alpha.3 随 `PI_CODING_AGENT_DIR` 落 NAS 一起开；当前 `PI_CODING_AGENT_DIR` 已按每会话 `dataRoot/sessions/<id>/agent` 注入，alpha.3 只需切 `dataRoot` 默认到 `/mnt/qtcloud-pi` 并去 flag。
  - `E2B_API_KEY` 改为可选，缺 key 服务正常启动（冒烟 `/health` 200）；E2B 生产引用清零（`sandbox.ts` 仅留作 alpha.1 回退参考，e2b 包暂不卸载）。
  - 健壮性补修：`chat()` 上游失败时 `sandbox.kill()` 并释放端口后转 404，避免孤儿 pi-remote 进程；回归断言已加。
- [x] 本地闸门：`npm run typecheck` 退出 0、`npm test` 19/19、`npm run build` 成功、`terraform fmt -check -recursive` 退出 0、`terraform validate` Success。
- [x] CI 接线（复核时补，提交 `4744c9e`）：`.github/workflows/deploy.yml` 增 `TF_VAR_db_password=${{ secrets.DB_PASSWORD }}`、RDS 唤醒步骤、terraform 1.15.8、plan/apply 去掉旧 `-target` 限制改为全量（否则新 NAS/RDS/OSS 不会被创建）；密钥头注释列出 `DB_PASSWORD` 等所需 secrets。

**alpha.2 迭代说明**：Terraform 生产 apply 不在自动范围；本地无 OSS state 凭证，真实 `terraform plan` 与首版 tag 部署需负责人在配好 `DB_PASSWORD` secret 与阿里云凭证的环境确认。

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
