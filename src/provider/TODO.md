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

## alpha.3/alpha.4（已合并进 v0.1.2 本地完成）— 台账、持久会话、冷恢复、状态接口、GC

> 负责人决定把原 alpha.3/4 并入当前线在本地一次做完。以下均已编码、测试并本地提交（未发版/未 apply），全量 **44/44** 测试通过（含真实 PostgreSQL 16 集成），`terraform fmt/validate` 通过，最新镜像（含 `pg` 依赖）`docker build` 成功并在容器内验证 `pi-remote /v1/health`。

- [x] 本地执行适配器 `src/provider/local-exec.ts`（`LocalExecution`：`node:child_process`+`fs`，路径逃逸防护、进程组超时清理、递归 list）+ 10 单测（提交 `9096c5e`）。
- [x] `session-store.ts`（`pg`）：migrate 幂等 DDL、create/get/touch/原子 setLease/clearLease/markStatus/addEvent/listActive/listExpiredActive/listDeleted/listAll；连接来自 `QTCLOUD_PI_DB_*`/`QTCLOUD_PI_DATABASE_URL`，全参数化（提交 `5c23de6`、`cc55f31`）。
- [x] `agent-manager.ts` 接台账：`create` 签发 `pis-<uuid>`、RDS 建记录（失败回滚进程/端口）、建 `dataRoot/sessions/<id>/{agent,workspace}`；Map 降为热缓存（提交 `0efa4b6`）。
- [x] 持久 Pi 会话：去 `--no-session`，`piArgs=["--mode","rpc","--session-id",<id>,"--model",...]`，注入 `PI_CODING_AGENT_DIR=<id>/agent` 与 `PI_CODING_AGENT_SESSION_DIR=<id>/agent/sessions`，JSONL 以稳定 id 落 NAS（提交 `1a0d8d6`）。
- [x] 文件接口经 `LocalExecution` 操作会话 workspace；路径逃逸 400、未知会话 404（提交 `7bad255`，真实 LocalExecution 文件用例）。
- [x] 冷恢复：缓存未命中按「RDS `active` + NAS `workspace`/`agent` 目录存在」重建 `PiServer`（同 id/端口窗口分配），记 `resumed`+`touch`；deleted/缺目录/无台账回 `AgentNotFoundError`→404 且不起进程；`chat` 失败只清热进程不删台账以保留恢复（提交 `0efa4b6`，6 个 fake-store 用例）。
- [x] 冷恢复进程内 singleflight：`recovering` Map 合并同 id 并发恢复，并发 `Promise.all` 下 executionFactory 对同 id 仅调用 1 次（提交 `fa15064`）。跨实例 DB 租约抢占/排队未启用：`lease_owner/lease_expires_at` 字段与 `setLease/clearLease` 已就绪，当前 FC 单实例并发 2、同会话亲和足够，多实例强互斥留待真实多实例需求。
- [x] 状态接口：`GET /sessions`（仅 active/不传 status；`expired|deleted` 过滤暂回 400）、`GET /sessions/:id`，返回脱敏 `SessionSummary`（无密钥/连接串），未知 404；无 store 时 `/sessions` 回空数组（提交 `fa15064`，6 用例）。
- [x] GC/对账 `src/provider/gc.ts`（提交 `cc55f31`，6 用例 + CLI 真实 PG dry-run）：过期 active 置 expired；删 deleted/expired 的 NAS 目录但**保留 RDS 审计行**；报告 NAS 孤儿目录与 active 缺失目录（只报告不误删）；`nasDir` 强制位于 `dataRoot/sessions` 且目录名=id 防穿越；默认 dry-run，`--apply` 才写，提供 `--help/--data-root/--db-url`，编译产物 `node dist/gc.js` 可运行。
- [x] 生产启动：`index.ts` 建 `createSessionStore(config)` 并执行幂等 `migrate()`，迁移失败仅记录日志、不阻止 `/health`；编译产物连真实测试 PG 启动冒烟：`/health` 200、`GET /sessions` 返回台账、`GET /sessions/nope` 404。

## 发版前仍需在真实环境完成（本地无法闭环）

- [ ] **首次生产 `terraform apply`**：本地 shell 无 OSS state 凭证，未跑真实 plan/apply；需在配好阿里云凭证的环境（CI 或负责人）确认 plan 仅新增 NAS/RDS/OSS 与 FC in-place 更新，并在 GitHub 配 secret `DB_PASSWORD`（8-32 位含大小写+数字，gitea 已用同名 org secret，可复用/确认）。
- [ ] **真实模型端到端**：本地 shell 无 `DEEPSEEK_API_KEY`，未做真实 LLM SSE；已用 fake fetch 契约测试 + 镜像内 `pi-remote /v1/health` 冒烟覆盖机制。发 rc 后在 FC 环境验证「创建→两轮真实对话（JSONL 落 NAS）→强制换实例冷恢复续聊→删除→`gc --apply` 清目录」。
- [ ] 与 qtcloud-work 联调（跨仓）：`QTCLOUD_PI_BASE_URL` 指向新函数；验证 SSE/文件/删除/404 新开会话；work 侧回收 agentId 重建逻辑另开任务。
- [ ] 性能基线：记录冷启动到 `/health`、首轮 SSE 首 token、单会话内存峰值、单实例活跃会话数；据此调 FC cpu/memory/concurrency（当前起步 2vCPU/4GB/并发2/超时1800s）。
- [ ] 安全复核（部署前）：在 FC 环境 grep/验证密钥不写入 `/mnt/qtcloud-pi` 的 JSONL/记忆；确认云端 Pi 不触发 `/login`；NAS 路径全部经 `normalizeWorkspacePath`/`resolveInside`；FC 触发器仍 `disableURLInternet=true`。

## 完成判据（升 rc / 发版）

- [x] 本地 `npm run typecheck && npm test(44) && npm run build` 全绿；`terraform fmt/validate` 通过；镜像构建与 pi-remote health 冒烟通过。
- [ ] 真实环境完成一次「创建→两轮带文件对话→强制换实例冷恢复→删除→GC 清目录」链路；无阻塞缺陷（口径见仓根 [../../TODO.md](../../TODO.md)）。
- [ ] 负责人决定版本动作：push `main` 备份（push main 只触发 CI 质量门，部署仅 `provider/**` tag）、打 `provider/v0.1.2-alpha.2` 或直接 `beta.1/rc.1`、以及首次生产 apply 时机。
