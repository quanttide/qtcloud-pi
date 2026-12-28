# provider ROADMAP

qtcloud-pi provider（`src/provider/`，TypeScript + Hono，自定义容器 FC 3.0 Web 函数）。当前版本 `0.1.2-alpha.1`：FC 薄适配 + E2B Agent Sandbox 远程沙箱，`AgentManager` 内存 Map 缓存、未命中按 `agentId` 用 `Sandbox.connect` 重连，会话事实随沙箱/实例丢失。下一版在已发的 `0.1.2-alpha.1` 后续 `v0.1.2` 预发布序列（`alpha.2 → alpha.3 → alpha.4 → beta.1 → rc.1 → 0.1.2`，负责人已拍板不新开 0.2.0）：Pi 直接运行在 FC 容器内，会话与工作区持久化到独占 NAS、控制面入共享 RDS 独立库、归档入 OSS，调用链为 `qtcloud-work/code → FC 内网触发器 → provider(Hono) → 容器内 Pi/pi-remote → NAS/RDS/OSS`。目标架构与存储拓扑见 [开发者指南](../../docs/dev-guide/provider.md)，应用版本主线见仓根 [ROADMAP.md](../../ROADMAP.md)。

## v0.1.2：FC 直跑 Pi 的存算分离正式版

去掉「每 Agent 一个 E2B 微虚拟机」，Pi/pi-remote 作为 FC 容器内子进程运行；provider 签发不透明 `piSessionId`，一个会话对应 RDS 一行台账与 NAS 一个目录（`sessions/<id>/{agent,workspace}`）。FC 缩容或换实例后，凭 RDS 台账与 NAS 上的 Pi JSONL 会话事实冷恢复同一 `piSessionId`。对外 HTTP 接口形状（`/agents`、`/agents/{id}/messages`、`/files*`）保持不变，`{id}` 语义由 sandboxId 改为 piSessionId。

### 做

| 项 | 对应位置 | 验收 |
|:---|:---------|:-----|
| NAS 存储底座 | `manifests/terraform/nas-pi.tf`、`fc.tf` 的 `nas_config` | 独占性能型 NFS + 主交换机挂载点建成（`prevent_destroy`）；FC 挂载 `/mnt/qtcloud-pi`，容器内可在 `/mnt/qtcloud-pi` 读写、属主为运行用户；`terraform plan` 无意外替换 |
| RDS 控制面库 | `manifests/terraform/rds.tf`（仿 qtcloud-gitea） | 经 `terraform_remote_state` 引平台共享 RDS；建库 `qtcloud_pi` + 账号 `qtcloud_pi`（DBOwner，`prevent_destroy`）；migration 建 `pi_sessions`、`session_events` 两表与索引，重复执行不报错 |
| OSS 归档桶 | `manifests/terraform/oss.tf` | 私有桶 `qtcloud-pi-data`（版本控制 + SSE）；FC 角色仅授 `exports/ artifacts/ backups/` 前缀的最小 OSS 权限 |
| 容器镜像预装 Pi | `Dockerfile`、`pi-server.ts` | 镜像构建期装好 Node 22 + `@earendil-works/pi-coding-agent` + `@k3_2o/pi-remote` 并锁版本；容器启动不再访问公网下载 Node/npm 包；冷启动日志无 `/tmp/qtcloud-pi-setup.sh` 安装动作 |
| 执行层本地化 | `sandbox.ts`、`agent-manager.ts`、`pi-server.ts` | E2B `SandboxHandle` 替换为容器内 `child_process` + `fs` 实现 `run/writeFile/readFile/listFiles`；工作根目录由 `/tmp/qtcloud-workspace` 改为 NAS `.../sessions/<id>/workspace`；路径逃逸校验沿用 |
| piSession 台账 | 新增 `session-store.ts`（RDS 访问）、`agent-manager.ts` | `POST /agents` 签发 `piSessionId` 并写 RDS `pi_sessions`（`nas_dir/status/时间戳`）；内存 Map 降级为热缓存；RDS 不可用时创建会话返回明确 5xx 而非静默落内存 |
| 持久 Pi 会话 | `pi-server.ts` 启动参数与环境 | 去掉 `--no-session`；注入 `PI_CODING_AGENT_DIR=.../sessions/<id>/agent`、cwd=`.../<id>/workspace`；两轮对话后 NAS 上出现 `sessions/*.jsonl` 与记忆目录 |
| 冷恢复与租约 | `agent-manager.ts`、RDS `lease_owner/lease_expires_at` | 同会话请求落新实例时从 NAS 重启 Pi 并恢复历史；同一会话并发不产生两个 Pi 写同一目录；租约过期可被另一实例接管；只承诺从最后完整轮次恢复 |
| GC 与对账 | 新增 `gc.ts`（定时/手动触发）、`app.ts` 的 `DELETE /agents/{id}` | 删除/过期会话停进程 → RDS 置 `deleted/expired` → 清理 NAS 目录 → 写 `session_events(gc)`；对账能列出「有台账无目录 / 有目录无台账」且清理幂等 |
| 规格与超时 | `manifests/terraform/variables.tf`、`fc.tf` | FC 起步 `2 vCPU / 4 GB`、超时 ≥1800s、单实例并发 1~3；SSE 经 chunked 正常流式不被缓冲截断 |
| 调用方对齐 | `app.ts` 错误语义、与 qtcloud-work 联调 | 会话不存在/已 GC 回 `404`；调用方收到 404 后新开 piSession；`/agents/{id}/messages`、`/files*` 字段与事件名不变 |

### 不做

- 不做 Pi Durable / 事件溯源 / Postgres 存对话正文——对话事实以 NAS 上 Pi 原生 JSONL 为准，RDS 只存服务台账；
- 不把 Pi 的 `sessions.db`（SQLite 索引）放共享 NAS 多实例写或上 RDS——它是派生可重建索引，一期放容器本地盘；
- 不做每会话 E2B 微虚拟机、不保留 Agent Sandbox/PrivateLink 作为运行依赖（迁移验证期 Terraform 资源与 `e2b_*` 变量先保留为回退，0.1.2 稳定后独立提交删除）；
- 不做用户级多租户与计费（当前调用方为受控内部服务）；`caller/external_ref` 只留字段，不实现租户隔离；
- 不重写 pi-remote、不自建 Agent Hosting 平台；二期是否去掉 pi-remote 直接 spawn `pi --mode rpc` 归 `v0.3.0` 评估；
- 不改 qtcloud-work 的业务会话与 OSS 产物模型——它的 `assistant/sessions` 里 agentId 重建逻辑的回收在调用方仓另开任务，本仓只保证 404 语义与新会话接口。

### 约束

- 接口面（路径、请求体、SSE 事件 `token/thinking/tool_*/done/error`、错误 `{error}`）与 [API 参考](../../docs/api-references/provider.md) 保持一致；新增 `GET /sessions`、`GET /sessions/{id}` 为纯增量，不改动既有端点；
- 存储分工照 qtcloud-gitea 范式：NAS 放需文件锁/原子 rename 的活文件、RDS 放需事务与并发租约的状态、OSS 放冷归档、本地盘放可丢弃索引；不跨环境共享 RDS 库/NAS/OSS 桶；
- 凭据（`DEEPSEEK_API_KEY`、`GITEA_TOKEN`、RDS 密码）只经 FC 环境变量/密钥注入，不写进 NAS 的 agent 目录与会话 JSONL，禁止云端 `/login`；
- 版本节奏：已拍板并入当前 `provider/v0.1.2` 线，预发布从已发的 `v0.1.2-alpha.1` 之后续 `v0.1.2-alpha.2 → alpha.3 → alpha.4 → beta.1 → rc.1 → 0.1.2`，不新开 0.2.0；正式 tag 与发版由人类确认，agent 不自行跳号；
- 生产 Terraform/FC/RDS/NAS 变更遵守先备份/可回滚、只增不改关键配置、变更后回读；RDS 库与 NAS、OSS 桶均设 `prevent_destroy`。

## 验证

```bash
cd src/provider
npm ci
npm run typecheck
npm test          # node --import tsx --test ../../tests/*.test.ts
npm run build
cd ../../manifests/terraform
terraform fmt -check -recursive
terraform validate
```

线上验收（`provider/v0.1.2-rc.1` 之后，经 FC 内网触发器，由 qtcloud-work 或 VPC 内探针发起）：

- `POST /agents` 回 `201 {"id":...}`，RDS `pi_sessions` 有 active 行，NAS 出现 `sessions/<id>/{agent,workspace}`；
- 同一 piSession 连续两轮 `POST /agents/{id}/messages` 均收到完整 SSE 流，NAS `agent/sessions/` 下生成 JSONL，`GET /agents/{id}/files/list` 能列到 Agent 写入的文件；
- 强制销毁/更换 FC 实例后用**同一 piSessionId** 再发消息，历史上下文与 workspace 文件仍在（冷恢复）；
- 同一会话并发两条消息不出现两个 Pi 进程写同一 NAS 目录（RDS 租约生效）；
- `DELETE /agents/{id}` 后 RDS 置 deleted，GC 运行后 NAS 目录被清理、`session_events` 有 gc 记录；对账任务对人为制造的孤儿目录能列出并幂等清理；
- 会话被 GC 后再发消息回 `404`，调用方新开会话可恢复；
- FC 缩容到 0 后首次冷启动到 `/health` 与首轮对话的耗时记录在案，作为规格调优基线。

## 历史里程碑（0.1.x，已完成）

M1 本地 pi-remote 验证、M2 Agent Sandbox 私网验证、M3 FC 薄适配服务均已完成；细节与线上验证结论见 [开发者指南附录 A](../../docs/dev-guide/provider.md) 与 [CHANGELOG](../../CHANGELOG.md)。原 M4「按需扩展」由本文件 v0.1.2 的持久化/恢复/GC 与仓根 [ROADMAP.md](../../ROADMAP.md) 的 0.3.0 演进取代。
