# TODO — v0.1.2 线的预发布晋级（存算分离，alpha.3/4 已合并本地完成）

> **进展（2026-12-28）**：原 alpha.2 存储底座/镜像/本地执行 + 合并进来的 alpha.3/4（RDS 台账、`--session-id` 持久会话、冷恢复 + singleflight、`GET /sessions*`、GC/对账 CLI）已全部编码并本地提交，全量 44 测试通过（含真实 PG16），`terraform validate` 与镜像构建/pi-remote health 冒烟通过。**尚未 push、未发 tag、未执行生产 apply**；剩余是真实环境项（首次 apply + `DB_PASSWORD` secret、真实模型 SSE 端到端、qtcloud-work 联调、性能基线、部署前安全复核），见 `src/provider/TODO.md` 末尾「发版前仍需在真实环境完成」。

这条线的正式版目标是把 qtcloud-pi 从「FC 薄适配 + E2B 远程沙箱」改成 **FC 直跑 Pi 的存算分离服务**：Pi 会话事实/记忆/工作区落独占 NAS，会话台账与租约落共享 RDS 独立库，归档落 OSS；FC 缩容或换实例后同一 `piSessionId` 可冷恢复，调用方接口形状不变。各端位正式版范围见 [ROADMAP.md](ROADMAP.md)、[src/provider/ROADMAP.md](src/provider/ROADMAP.md)、[src/cli/ROADMAP.md](src/cli/ROADMAP.md)。

版本序列按四段走，且**不重打已发 tag**：`0.1.2-alpha.1`（E2B 基线，已发）之后，负责人决定把存储底座、台账、持久会话、冷恢复、状态接口、GC **合并在同一个待发布版本**（本地已全部完成，对应下一 tag 由负责人定：`provider/v0.1.2-alpha.2` 或直接 `beta.1/rc.1`），再到 `0.1.2` 正式版。每段判据达到才升段；不跳号、不自行发 tag。

**起点（磁盘事实）**：`provider/v0.1.2-alpha.1` 已发 tag（E2B 阶段，`package.json` 同号），它是本线的历史基线，不回退、不覆盖；存储重构从 `alpha.2` 开始。CLI `Cargo.toml` 为 `0.1.0` 但**无 `cli/v*` tag、未发布**，本线 CLI 只做发版前收口，云侧衔接排 CLI 自己的 `v0.2.0`（独立节奏）。

> 版本号纪律：预发布号与正式 tag 由负责人确认后，在发版那一轮才改 `package.json`/CHANGELOG 并打 tag；规划阶段不改版本字段。

## alpha 段（进行中，从 alpha.2 起）

主线是 provider 的存储底座与本地化运行，任务单拆到 [src/provider/TODO.md](src/provider/TODO.md)。

- [ ] `0.1.2-alpha.2` Terraform：独占 NAS + FC 挂载 `/mnt/qtcloud-pi`；共享 RDS 建 `qtcloud_pi` 库/账号与 `pi_sessions`、`session_events` 表；私有 OSS 桶 `qtcloud-pi-data` 与 FC 最小权限
- [ ] `0.1.2-alpha.2` 容器镜像构建期预装 Node 22 + Pi + pi-remote，移除运行时联网安装；FC 规格/超时/并发上调；`SandboxHandle` 本地化第一阶段（本地 `fs`/`child_process`，先保留 pi-remote 套壳）
- [ ] `0.1.2-alpha.3` `piSessionId` 签发与 RDS 台账，内存 Map 降为缓存；工作根切到 NAS 会话目录
- [ ] `0.1.2-alpha.3` 去 `--no-session`，`PI_CODING_AGENT_DIR` 与 cwd 指向 NAS；会话 JSONL/记忆落盘；`sessions.db` 留本地盘可重建
- [ ] `0.1.2-alpha.4` RDS 软租约与冷恢复（换实例同 id 续聊）；同会话单写者并发测试
- [ ] `0.1.2-alpha.4` `GET /sessions`、`GET /sessions/{id}` 只读状态接口（纯增量）

**升 beta 的判据**：alpha.2~alpha.4 在 rc 环境全部跑通——`POST /agents` 落 RDS+NAS；同 id 两轮 SSE 对话后 JSONL/记忆/workspace 在 NAS；**强制更换 FC 实例后同 piSessionId 冷恢复成功**；`npm run typecheck && npm test && npm run build` 与 `terraform validate` 全绿；线上经内网触发器实测一条完整链。

## beta 段（`0.1.2-beta.1`）

- [ ] GC 与对账：`DELETE`/过期会话停进程、RDS 置 deleted/expired、清 NAS 目录、写 `session_events(gc)`；RDS↔NAS 孤儿目录对账幂等
- [ ] 安全：凭据只走 FC 环境变量、不进 NAS/JSONL；禁云端 `/login`；NAS 会话目录配额；FC 内网触发器公网仍关闭
- [ ] 调用方联调：qtcloud-work 指向新 `QTCLOUD_PI_BASE_URL`，消息/文件/删除链路与「404 → 新开 piSession」语义验证；work 侧 agentId 重建逻辑开始收回（跨仓任务另开）
- [ ] 性能与成本基线：冷启动到 `/health` 与首轮对话耗时、单会话内存峰值、单实例活跃会话上限、NAS/RDS/OSS 用量
- [ ] 可观测最低限：结构化日志带 piSessionId；GC/对账失败、租约接管、冷恢复次数有日志或指标

**升 rc 的判据**：beta 五项完成；接口形状冻结（路径、字段、SSE 事件、错误码此后只许缺陷修复与文档改动）；冷恢复与 GC 在真实 FC 上各成功演练至少一次。

## rc 段（`0.1.2-rc.1`）

- [ ] 只改缺陷与文档；从 `provider/v0.1.2-rc.1` 起宣布接口与存储契约冻结
- [ ] CHANGELOG 收口 `0.1.2-rc.1`，版本号与 tag 三处（tag / `package.json` / CHANGELOG）同号
- [ ] 回退演练：保留的 E2B/PrivateLink 路径（即 `0.1.2-alpha.1` 实现）切回并验证一次；确认回退步骤写进运维手册
- [ ] 运维手册：NAS 扩容/备份、RDS 备份恢复、OSS 生命周期、GC/对账运行、冷启动与租约卡住排障
- [ ] 观察期无阻塞缺陷

**阻塞缺陷的口径（任一即阻塞，出现就修，修完重新起算）**：

1. 会话或工作区在 FC 实例回收后丢失，且无法用同一 piSessionId 恢复。
2. 同一会话被两个 Pi 进程并发写同一 NAS 目录，导致 JSONL/SQLite/文件损坏。
3. 写口无任何内网/令牌边界即可创建会话或读写任意会话文件（路径逃逸）。
4. NAS/RDS/OSS 资源被误删或无备份（`prevent_destroy` 缺失、RDS 无备份策略）。
5. 文档把「目标架构」写成「已上线」——v0.1.2 存算分离范围的能力在 rc 前仍带「草案/未实现」字样却无状态说明。
6. 凭据（模型 Key、Gitea PAT、RDS 密码）落进 NAS 会话目录、JSONL 或仓库/Terraform 明文之外的位置。

**观察期**：从 `provider/v0.1.2-rc.1` 上线起满七天，期间阻塞缺陷为零，并真跑一遍自举（创建 piSession → 两轮带文件读写的对话 → 强制冷恢复续聊 → 删除并确认 NAS 目录被 GC）。两条都满足即可置 `provider/v0.1.2`。

**升正式版的判据**：观察期满足；回退路径与备份恢复经过演练；E2B/PrivateLink 回退资源在正式版稳定后由独立提交清理（不在 rc 期间删）。

## 正式版 `v0.1.2`

- [ ] 负责人确认正式 tag `provider/v0.1.2`；tag / `package.json` / CHANGELOG 同号（`0.1.2` 这一版本号已被 alpha.1 预发布占用，正式版沿用同一 major.minor.patch，符合语义化版本）
- [ ] 线上回读：FC 内网触发器 `/health` 200；`POST /agents` + SSE 对话 + 冷恢复 + 删除 GC 全链通；RDS/NAS/OSS 资源状态与台账一致
- [ ] 仓根 README 版本规划导航与 CHANGELOG `[Unreleased]` 收口
- [ ] 清理 E2B/PrivateLink 回退资源与 `e2b_*` 变量（独立提交，确认无回退需求后）

## CLI 线（独立节奏）

- [ ] `cli/v0.1.0`：`cargo fmt/clippy/test/build --release` 全绿；本机真实 `~/.pi/agent` 跑通 inventory/lint/export/check/policy；CHANGELOG 与 tag 由负责人拍板
- [ ] CLI `v0.2.0`（号独立于 provider）：从 OSS `exports/` 只读拉云归档做 `session check/export`，不直连 NAS/RDS 写

## 待定（需要拍板）

- 持久盘：一期静态挂载共享 NAS + 应用层会话分目录（建议），还是直接上 FC 会话级动态挂载做强 UID/GID 隔离（需确认白名单）。
- pi-remote 去留：一期保留 pi-remote 套壳验证存储（建议，对应 alpha.2），还是 alpha 阶段直接做 provider 管 `pi --mode rpc` 子进程。
- RDS 库名/账号名 `qtcloud_pi`、OSS 桶名 `qtcloud-pi-data`、NAS 挂载根 `/mnt/qtcloud-pi`（FC 直接挂 NAS 导出根，会话目录为其下 `sessions/<id>/`）是否照此定名。
- qtcloud-work 侧 agentId/重建逻辑收回的跨仓任务排期（在 qtcloud-work 仓另开）。
