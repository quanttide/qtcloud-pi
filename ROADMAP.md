# qtcloud-pi ROADMAP

qtcloud-pi 是量潮云上的 **Pi Agent 服务**：对外提供会话、流式对话与工作区文件接口，对内运行 Pi 并管理会话状态与持久化。本文件是整个应用（provider 云服务 + Rust CLI）的正式版本计划；provider 单端的执行级任务清单在 [src/provider/ROADMAP.md](src/provider/ROADMAP.md) 与 [src/provider/TODO.md](src/provider/TODO.md)，CLI 在 [src/cli/ROADMAP.md](src/cli/ROADMAP.md)，两者是「版本计划 → 里程碑任务」的关系。

> 版本号纪律：本文件只做**计划**。实际 tag 与发版时机由项目负责人拍板；在明确授权前不改 `package.json` / `Cargo.toml` 与 CHANGELOG 的版本字段。当前已发布基线为 `provider/v0.1.2-alpha.1`（E2B Agent Sandbox 阶段）；负责人已决定**存算分离重构并入 `v0.1.2` 线继续推进**，不另开 `0.2.0`。CLI 尚未独立发版。

## 产品定位与边界

- qtcloud-pi = 独立的云上 Pi Agent 服务，拥有 Pi 会话事实、记忆与执行工作区。
- qtcloud-work、qtcloud-code 等是调用方；调用方有自己的 Agent/session 与业务资产，只在需要 Pi 能力时调用 qtcloud-pi，并持有不透明 `piSessionId`。
- 存储分工（v0.1.2 存算分离段起）：**NAS** 存 Pi 在线文件（会话 JSONL、记忆、workspace），**RDS Postgres** 存 qtcloud-pi 控制面台账/租约/审计，**OSS** 存归档与产物交换，**FC 本地盘** 存程序与可重建的 SQLite 索引。
- 不做完整 Agent Hosting 平台，不重写 Pi，不把调用方业务状态搬进 qtcloud-pi。

## 版本主线

```text
0.1.0 / 0.1.1   已发布：薄适配服务、工作区文件接口、SSE 多轮对话经线上验证
0.1.2-alpha.1   已发布：provider 迁入 FC 按量函数 + E2B Sandbox.connect 重连（无自有持久化）
0.1.2-alpha.2→rc.1  当前：在同一条 0.1.2 线完成 FC 直跑 Pi + NAS/RDS/OSS 存算分离
0.1.2           正式版：会话可持久、可恢复、可对账，接口形状不变
0.3.0（建议）    演进版：RPC 化进程模型、多调用方/鉴权、可观测与成本治理（号待定）
1.0.0           稳定承诺：API 与存储契约冻结，正式支持多调用方生产接入
```

---

## 0.1.x — 已完成（基线）

- 0.1.0：provider 薄适配服务、健康检查、Agent/消息/删除三接口、PrivateLink 方案。
- 0.1.1：工作区文件接口（读/写/列/删）、SSE 多轮对话经线上验证、CI/CD 与 Terraform。
- 0.1.2-alpha.1：provider 从服务沙箱迁入 FC 3.0 按量函数，E2B `Sandbox.connect` 按 agentId 重连，内存 Map 仅作缓存。
- 同期：`src/cli` Rust 工具（memory inventory/lint、session export/check、policy apply/check）。

遗留问题（v0.1.2 存算分离段要解决）：会话事实随 E2B 沙箱/FC 实例丢失；qtcloud-pi 无自有存储台账，`agentId` 映射与重建逻辑漏在调用方；孤儿沙箱/资源缺对账；规格仅够转发、跑不动同进程 Pi。

---

## v0.1.2 — 存算分离正式版（当前计划重点）

**目标**：Pi 直接运行在 FC 容器内，会话与工作区持久化到 NAS，控制面入 RDS，归档入 OSS；FC 缩容/换实例后同一 `piSessionId` 可冷恢复；调用方接口形状不变。本版在**已发的 `0.1.2-alpha.1`（E2B 基线）之后续 alpha 序列**，不重打已用 tag。

详细设计见 [docs/dev-guide/provider.md](docs/dev-guide/provider.md)，执行清单见 [src/provider/TODO.md](src/provider/TODO.md)。

### v0.1.2-alpha.2 — 存储底座与本地化运行

- Terraform 新增 qtcloud-pi 独占性能型 NAS（Access Group/Rule、主交换机挂载点、`prevent_destroy`），FC 挂载 `/mnt/qtcloud-pi` 并配置运行用户属主。
- 复用平台共享 RDS，创建 `qtcloud_pi` 库与 `qtcloud_pi` 账号（DBOwner）；落地 `pi_sessions`、`session_events` 表与 migration。
- 新建私有 OSS 桶 `qtcloud-pi-data`（版本控制 + SSE）与 FC 角色最小权限策略。
- 镜像构建期预装 Node 22 + `pi-coding-agent` + `pi-remote`，移除运行时 `/tmp` 下载安装；FC 规格上调到 `2 vCPU / 4 GB` 起步、超时 ≥1800 秒、单实例并发 1~3。
- `SandboxHandle` 的 E2B 远程实现替换为容器内 `fs`/`child_process` 本地实现（本阶段可先保留 pi-remote 套壳验证存储）。
- 验收：FC 内 `/health` 通过；容器内 Pi/pi-remote 可启动；NAS/RDS/OSS 连通与读写、属主正确；`terraform validate` 通过、plan 不替换现有函数与触发器。

### v0.1.2-alpha.3 — piSession 台账与持久会话

- `AgentManager` 签发不透明 `piSessionId`，RDS 记录 `nas_dir/status/lease/时间戳`；内存 Map 降级为热缓存。
- 去掉 Pi 启动参数 `--no-session`；`PI_CODING_AGENT_DIR` 指向 `/mnt/qtcloud-pi/sessions/<id>/agent`，cwd 指向 `.../workspace`。
- `sessions.db` 等派生 SQLite 索引放容器本地盘，提供从 NAS JSONL/Markdown 重建路径；文件接口根切到 NAS workspace。
- 验收：同一 piSession 两轮对话后，JSONL、记忆、workspace 文件均落在 NAS；RDS 台账与目录一致。

### v0.1.2-alpha.4 — 冷恢复、租约与并发

- 热复用 / 冷恢复：实例更换后凭 RDS 台账 + NAS 目录重启 Pi 并从 JSONL 恢复；只承诺从最后完整轮次恢复。
- RDS 软租约（`lease_owner/lease_expires_at`）保证同会话单写者；FC 会话亲和仅作加速，不作正确性依赖。
- 新增 `GET /sessions`、`GET /sessions/{id}` 只读状态接口（纯增量）。
- 验收：强制销毁/更换 FC 实例后用同一 piSessionId 继续对话，历史与工作区完整；同会话并发不双写。

### v0.1.2-beta.1 — 生命周期 GC、对账与安全

- `DELETE`/过期会话停 Pi 进程 → RDS 置 deleted/expired → GC 异步清 NAS 目录 → 写 `session_events(gc)`。
- RDS 台账 ↔ NAS 目录双向对账任务（有台账无目录、有目录无台账），输出孤儿资源清单并清理，幂等。
- 安全：内网触发器维持公网关闭；模型/Gitea 凭据只经环境变量注入、不写入 NAS 会话目录；禁止云端 `/login`；NAS 会话目录配额与最小权限。
- 验收：删除/过期会话后 NAS 无孤儿目录；对账可重复运行且幂等；凭据不出现在 JSONL/记忆中。

### v0.1.2-rc.1 — 调用方联调与发布候选

- qtcloud-work 指向新 `QTCLOUD_PI_BASE_URL`，联调消息 SSE、文件、删除与「404 → 新开 piSession」语义；work 侧 agentId/重建逻辑开始收回（跨仓任务另开）。
- 性能与成本基线：冷启动时长、单会话内存峰值、NAS/RDS/OSS 用量、单实例可承载活跃会话数。
- 文档冻结：API 参考、部署指南、存储拓扑、回退与回滚步骤；CHANGELOG 汇总。
- 验收：qtcloud-work 端到端链路在 rc 环境连续稳定；回退到 `0.1.2-alpha.1` E2B 路径的步骤验证一次。

### v0.1.2 — 正式发布

- 正式 tag `provider/v0.1.2`（负责人拍板）；发布后清理 E2B/PrivateLink 回退资源与变量（独立提交，确认无回退需求后）。
- 输出运维手册：NAS 扩容、RDS 备份恢复、OSS 生命周期、GC/对账运行、常见故障（冷启动、租约卡住、NAS 挂载失败）。

---

## 0.3.0 — 演进版（号待定，方向按真实需求排序）

- **进程模型 RPC 化（可选）**：评估去掉 pi-remote 常驻套壳，provider 直接 spawn `pi --mode rpc` 走 stdin/stdout JSONL，更贴 FC 按需模型；需自建会话冷恢复与事件映射，先出设计与对比再动。
- **多调用方与鉴权**：`caller/external_ref` 落地，qtcloud-code 等第二个调用方接入；qtcloud-pi 侧服务令牌/JWT 校验、按调用方隔离与限流。
- **可观测性**：结构化日志、会话/轮次/工具调用指标、成本（模型 token、FC、NAS、RDS、OSS）分调用方归集；对账与 GC 指标告警。
- **存储增强（按需）**：`sessions.db` 跨实例保留方案（会话独占 NAS 子目录）；OSS 生命周期与归档/脱敏导出常态化；评估 FC 会话级动态挂载做更强目录隔离（需确认白名单）。
- **Pi Durable 跟踪**：关注官方 `@earendil-works/pi-durable`（存储/执行分离、原子文档状态）成熟度；API 稳定后评估是否作为下一代 harness，不在 v0.1.2 引入。

## 1.0.0 — 稳定承诺

- HTTP API、piSessionId 语义、RDS/NAS/OSS 存储契约与兼容性策略冻结。
- 明确 SLA/备份恢复（RDS 快照、NAS 备份、OSS 版本控制）与数据保留策略。
- 至少两个调用方生产接入并稳定运行一个观察周期；CLI 与云侧会话/导出工作流打通并发 1.0。

## CLI 线（独立节奏）

- `src/cli`（`qtcloud-pi` Rust CLI）继续按本机 Pi 数据模型演进：记忆盘点/体检、会话导出脱敏、策略补丁。
- 首个正式版建议 `cli/v0.1.0`（`Cargo.toml` 已是 `0.1.0`，tag 由负责人拍板）。
- CLI 自己的 `v0.2.0`（号独立于 provider）增加与云侧存储的**只读**衔接：从 OSS `exports/` 归档/导出目录取会话做 `session check`，或导出云侧 NAS 会话快照到本地脱敏归档；**CLI 不直接写云 RDS/NAS 控制面**。

## 跨版本纪律

- 版本号、tag、发布时间由负责人拍板；agent 不自行跳号（本次已明确：存储重构并入 v0.1.2，不新开 0.2.0）。
- 每个 alpha/beta/rc 段是可独立验收的阶段，任务单带验收标准与迭代上限；方案与现场冲突时停下报告。
- 存储变更遵守环境隔离：RDS 用独立 database + 最小权限账号，NAS 一应用一文件系统，OSS 一应用一桶；不跨环境共享有状态资源。
- 涉及生产 Terraform/FC/RDS/NAS 的变更，先备份/可回滚，只增不改关键配置，变更后回读验证。
