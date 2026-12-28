# CHANGELOG

## [Unreleased]

## [0.1.2-alpha.2] - 2026-12-28

已打 tag `provider/v0.1.2-alpha.2` 并由 CI 部署：quality-gate、镜像构建推送 ACR、Terraform Apply 全绿；真实创建 RDS 库 `qtcloud_pi`（共享实例 `pgm-bp138z9baxr9bk50`）、独占性能 NAS（挂载 `/mnt/qtcloud-pi`）、OSS 桶 `qtcloud-pi-data`，FC `qtcloud-pi-prod` 原地更新（11 added / 1 changed / 0 destroyed）。内网触发器仅 VPC 可达，真实模型冷恢复端到端待 VPC/FC 环境冒烟。

### Added（v0.1.2-alpha.2 存算分离合并版）

- Terraform 存储底座：独占性能型 NAS（FC 挂载 `/mnt/qtcloud-pi`）、共享 RDS 实例上的独立库/账号 `qtcloud_pi`（DBOwner）与 `pi_sessions`/`session_events` 幂等 DDL（`src/provider/migrations/001_init.sql`，PostgreSQL 16 实跑验证）、私有 OSS 桶 `qtcloud-pi-data` 与 FC 最小 OSS 权限；FC 规格起步调为 2 vCPU / 4 GB / 1800s / 单实例并发 2。
- 出厂镜像 `Dockerfile` 运行阶段改 `node:22-bookworm-slim`，全局锁版本预装 `@earendil-works/pi-coding-agent@1.10.0` 与 `@k3_2o/pi-remote@0.5.0`，运行用户 uid/gid=1000 对齐 NAS。
- 新增 `src/provider/local-exec.ts`：与 `SandboxHandle` 同构的本地 `fs`/`child_process` 执行器（路径逃逸防护、进程组超时与清理、递归 list）及 10 个单测。

### Changed

- provider 运行时从 E2B 远程沙箱切到 FC 容器内 `LocalExecution` + 全局 `pi-remote` 子进程（`127.0.0.1`、每会话独立工作目录与端口窗口分配）；E2B 退出生产路径（`sandbox.ts` 保留作 alpha.1 回退参考，e2b 依赖暂留），`E2B_API_KEY` 改为可选，新增 `PI_DATA_ROOT`（默认临时目录，Terraform 注入 `/mnt/qtcloud-pi`）。
- **合并原 alpha.3/4（本地完成，未发版）**：新增 `pg` 台账存储 `session-store.ts`（`pi_sessions`/`session_events` 幂等迁移、原子租约、多类列表）；`AgentManager` 创建落 RDS（失败回滚进程）、缓存未命中按「RDS active + NAS 目录在」冷恢复同一 `piSessionId`（含 singleflight 并发去重）；Pi 去 `--no-session` 改 `--session-id <id>` 并把 JSONL 固定到会话目录；新增 `GET /sessions`、`GET /sessions/:id` 脱敏只读接口；新增 `gc.ts` 可 dry-run 的过期/删除目录回收与 RDS↔NAS 孤儿对账 CLI（默认不写、路径穿越保护、保留 RDS 审计行）。全量 **44** 测试通过（含真实 PostgreSQL 16 集成与临时文件系统 GC 用例），编译产物连测试 PG 启动冒烟 `/health` 与 `/sessions` 通过。
- `chat()` 上游失败时 kill 本地执行器并释放端口后转 404，避免孤儿 pi-remote 进程；进程级失败不删台账以保留冷恢复。
- `.github/workflows/deploy.yml` 补 `TF_VAR_db_password`（secret `DB_PASSWORD`）、RDS 唤醒、terraform 1.15.8，plan/apply 去掉旧 `-target` 限制改为全量（否则新增 NAS/RDS/OSS 不会被创建）。
- 测试重写为本地模型并保留 HTTP/SSE/文件/404 契约；镜像内真实 `pi-remote` `/v1/health` 冒烟通过（合并台账/冷恢复/GC 后全量为 44 测试，见上一条）。
- 文档与规划：重写 `docs/dev-guide/provider.md` 为 0.1.2 目标架构（FC 直跑 Pi + NAS/RDS/OSS 存算分离，旧 E2B 验证结论降为附录）；新增仓根 `ROADMAP.md`、`TODO.md`、`src/provider/ROADMAP.md` 与 `src/provider/TODO.md`、`src/cli/ROADMAP.md` 与 `src/cli/TODO.md`，README 增加版本规划导航。仅文档，无代码与版本号变更。
- 新增 `src/cli`：Rust CLI `qtcloud-pi`（`memory inventory` / `memory lint` / `session export` / `session check` / `policy apply` / `policy check`），移植 pi 记忆池的盘点与体检、会话导出与脱敏、记忆写入判据补丁

## [0.1.2-alpha.1] - 2026-12-19

- provider HTTP 服务从 Agent Sandbox 服务沙箱迁到 FC 3.0 按量函数（0.5 vCPU / 512 MB，内网 HTTP 触发器，空闲缩容到 0）
- `AgentManager` 无状态化：内存 Map 只做缓存，缓存未命中时用 E2B SDK `Sandbox.connect` 按 `agentId` 重连运行时沙箱，不重复 setup/start/createSession；沙箱不存在统一转 `404`
- 新增 `Dockerfile` 与 FC Terraform（函数、RAM 角色、内网 HTTP 触发器），部署流水线改为构建镜像推送 ACR 并 Terraform apply
- 删除服务沙箱部署脚本；历史服务沙箱的止血改动（低配模板、1 小时 TTL、旧实例清理）随迁移一并收敛

## [0.1.1] - 2026-12-18

- 0.1.1 正式版，代码与 `0.1.1-rc.1` 一致

## [0.1.1-rc.1] - 2026-12-18

- 将 `0.1.1-alpha.3` 提升为 `0.1.1-rc.1`：功能冻结，进入发布候选；服务与文件接口已被 qtcloud `chat` 链路线上验证

## [0.1.1-alpha.3] - 2026-12-18

- 修复 `GET /agents/{id}/files/list?prefix=docs/` 带尾斜杠前缀被判为非法路径（`path contains invalid segment`）；前缀先去掉尾斜杠再校验
- 文件列表在目标目录不存在时返回空列表，而不是命令失败

## [0.1.1-alpha.2] - 2026-12-18

- 服务沙箱新增可选 `GITEA_BASE_URL`、`GITEA_TOKEN` 配置，并在启动 Pi 进程时透传到沙箱环境，供 Agent 访问自托管 Gitea；部署流水线从仓库变量与 Actions 密钥注入

## [0.1.1-alpha.1] - 2026-12-18

- 新增 `GET /agents/{id}/files/list?prefix=...`：列出工作区内指定前缀下的文件，返回相对路径列表
- Pi 进程启动时切换到工作区 `/tmp/qtcloud-workspace`，与工作区文件接口使用同一目录；创建 Agent 时先准备该目录
- 新增 Agent 工作区文件接口：`PUT/GET/DELETE /agents/{id}/files`，用于向 Pi 沙箱工作区 `/tmp/qtcloud-workspace` 读写和删除文本文件
- 新增 CI 与部署流水线（`.github/workflows/ci.yml`、`deploy.yml`）以及 Agent Sandbox PrivateLink Terraform（`manifests/terraform/`）
- 部署脚本补充私网地址输出与可选公网流量开关

## [0.1.0] - 2026-12-17

### Added
- 实现 provider 薄适配服务，作为与底层平台对接的轻量适配层
- 补充健康检查机制及 AgentRun、AgentRuntime 部署命令
- 编写 provider API 文档、开发指南、ROADMAP，并补充开发者文档、项目简介与 provider AGENTS 说明
- 编制 PrivateLink 内网访问方案，并细化 M2 阶段的私网调用 PoC 设计
- 初始化量潮 Pi 云项目基础结构

### Changed
- 部署目标调整为 Agent Sandbox 极速版
- 根据 M1/M2 验证结论重写 provider 开发指南，并收敛 M2 范围至 PrivateLink 私网调用 PoC

- 初始化应用仓库：README、CHANGELOG、LICENSE（Apache-2.0）
- 实现 qtcloud-pi provider 薄适配服务：创建/消息/删除三个 HTTP 接口，通过 Agent Sandbox 托管 pi-remote
- 补充 Agent Sandbox 极速版部署脚本与健康检查接口
