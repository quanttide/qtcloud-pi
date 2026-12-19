# 量潮云 Pi 适配器开发指南

`qtcloud-pi` 的目标是完成一个最小工程闭环：让 Pi 在阿里云拥有可运行的环境，并通过简单的 HTTP 接口供现有 Go 系统调用。它不建设完整的 Agent Hosting Platform，不预先设计 Runtime Manager、Agent Deployment 管理系统等抽象。

## 架构

整体链路如下：

```text
Go 服务
  → HTTP
    → Agent Sandbox 极速版（qtcloud-pi 服务沙箱）
      → PrivateLink Interface Endpoint
        → Agent Sandbox 极速版（Pi 运行时沙箱）
          → Pi HTTP Server（pi-remote）
            → Pi RPC 进程
```

`qtcloud-pi` 作为 Node.js 服务部署在 Agent Sandbox 极速版的服务沙箱中（默认存活 1 小时），负责创建 Sandbox、在 Sandbox 内启动 Pi Server、获取访问地址、调用或转发请求，以及释放 Sandbox。Pi 的会话管理、消息处理与流式传输复用现成的 Pi Server，不重新实现。

一个 Sandbox 运行一个 Pi Server，多个消息复用同一个 Pi 进程，以保留会话连续性并避免频繁创建运行环境。

`qtcloud-pi` 第一版只做三件事：

- 部署：创建 Sandbox 并启动 Pi；
- 调用：将 HTTP 请求转为 Pi 调用；
- 清理：释放 Sandbox。

对外接口可以先只有三个：

```text
POST /agents
POST /agents/{id}/messages
DELETE /agents/{id}
```

另提供 `GET /health` 作为健康检查接口。

如果 Go 服务与 Sandbox 所在 VPC 已经连通，Go 可以直接调用 Pi Server 的私网地址，`qtcloud-pi` 只负责部署和获取地址，不一定要代理每一条消息。

## 技术选型

- `qtcloud-pi`：TypeScript，HTTP 框架使用 Hono；
- 部署平台：Agent Sandbox 极速版（服务沙箱，基于 FC）；
- 云端运行环境：Agent Sandbox 极速版；
- 数据面 SDK：E2B SDK（`e2b@2.50.0`），通过 API Key 创建和管理沙箱；
- Pi Server：`pi-remote@0.5.0`；
- Pi：`@earendil-works/pi-coding-agent@1.10.0`，采用 Pi RPC 模式；
- 上层调用：Go HTTP Client。

优先采用 Pi RPC 而非深度集成 SDK，JSONL 协议简单，适配成本低，也能让 Pi 进程独立运行。

## 部署

`qtcloud-pi` 服务运行在 Agent Sandbox 极速版的短时服务沙箱中，不选型 ECS、ACK、Function Compute 或 AgentRun；Pi 运行时沙箱由该服务通过 E2B SDK 创建。

部署前置条件：

- 已创建 Agent Sandbox 极速版 API Key（`aliyun sandbox create-api-key`）；
- 已准备 `base`（Pi 运行时）与 `qtcloud-pi-service`（服务沙箱，1 vCPU / 1 GiB）模板；
- 如需私网访问，已在服务所在 VPC 创建 Agent Sandbox 的 PrivateLink 终端节点，交换机位于支持可用区。

服务沙箱环境变量至少包括 `E2B_API_KEY`、`DEEPSEEK_API_KEY`、`E2B_API_URL`、`E2B_DOMAIN`、`AGENT_TEMPLATE`、`PI_MODEL`、`PORT`。私网部署时 `E2B_API_URL` 与 `E2B_DOMAIN` 使用 VPC 私网域名。

服务沙箱可选接收 `GITEA_BASE_URL` 与 `GITEA_TOKEN`（Gitea 机器账号 PAT），并在创建 Agent 时透传至 Pi 进程环境，供 Agent 通过 Git/API 访问自托管 Gitea；凭据由仓库变量 `GITEA_BASE_URL` 与 Actions 密钥 `GITEA_TOKEN` 注入，不写入仓库或构建产物。

部署命令：

```bash
(cd src/provider && npm ci && npm run build)
E2B_API_KEY=<api-key> DEEPSEEK_API_KEY=<model-key> \
  VPC_ID=<vpc-id> VSWITCH_ID=<vswitch-id> SECURITY_GROUP_ID=<sg-id> \
  SERVICE_E2B_API_URL=https://api.cn-hangzhou-vpc.sandbox.aliyuncs.com \
  SERVICE_E2B_DOMAIN=cn-hangzhou-vpc.sandbox.aliyuncs.com \
  node scripts/deploy-sandbox.mjs
```

脚本会从 `qtcloud-pi-service` 模板创建服务沙箱（默认 1 vCPU / 1 GiB，可用 `SERVICE_TEMPLATE` 覆盖）、上传构建产物、启动服务并等待 `/health` 返回正常，随后清理旧的服务沙箱，最后输出服务沙箱 ID 与访问地址。服务沙箱默认超时为 1 小时（`SERVICE_TIMEOUT_MS` 可调整），到期需重新部署或延长生命周期。

私网访问地址为 `https://<PORT>-<sandbox-id>.cn-hangzhou-vpc.sandbox.aliyuncs.com`；服务提供 `GET /health` 作为健康检查路径。Agent 映射保存在服务进程内存，重启服务沙箱会丢失映射。

完整脚本见 [scripts/deploy-sandbox.mjs](../../scripts/deploy-sandbox.mjs)。

## 网络与私网访问

需要区分两种网络问题：

- 内网服务主动调用 Agent Sandbox 控制面，例如通过 SDK 创建沙箱、执行命令，较容易实现；
- 内网 Go 服务直接访问 Sandbox 内的 Pi HTTP Server，这是需要重点确认的路径。

设计目标采用第二种：让 `qtcloud-pi` 成为内网可访问的 Agent 服务，Go 服务不直接感知 Sandbox 的地址。

### PrivateLink 接入

阿里云 Agent Sandbox 支持通过 PrivateLink 私网访问，控制面 API 与沙箱内运行的 HTTP/WebSocket 服务均可经私网访问，请求不经过公网。

两类私网地址：

- 控制面：`https://api.<REGION>-vpc.sandbox.aliyuncs.com`，用于创建、查询、连接 Sandbox；
- 数据面：`<REGION>-vpc.sandbox.aliyuncs.com`，通过 SDK 的 `sandbox.getHost(port)` 生成沙箱内服务访问域名，例如 `https://8000-<sandbox-id>.cn-hangzhou-vpc.sandbox.aliyuncs.com`。

终端节点服务名称为 `com.aliyuncs.privatelink.<REGION>.sandbox`，`cn-hangzhou` 仅支持可用区 g、h、i。客户端所在 VPC 需创建接口终端节点，并确保终端节点安全组允许客户端访问 TCP 443；终端节点创建后会自动配置私网 DNS。

配置要点：

- 开通私网连接服务后，在客户端 VPC 创建接口终端节点；
- 安全组放行客户端网段到终端节点的 TCP 443；
- SDK 配置私网 API 地址与私网域名；
- 沙箱创建时可通过 `metadata["fc.sandbox.network.vpc"]` 绑定 VPC，作为 VPC 内客户端使用。

安全配置：

- `allowPublicTraffic=false` 关闭沙箱应用服务的公网访问；
- `secure=true` 保护沙箱控制接口；
- 访问业务端口时携带 `trafficAccessToken`（请求头 `e2b-traffic-access-token`）。

关闭公网访问后，业务端口即使通过 PrivateLink 访问也需要携带流量令牌。

### 入站与出站

PrivateLink 的入站访问与 Sandbox 的 VPC 出站访问是两种不同能力：

- PrivateLink：让 Go 服务访问 Sandbox 内的 Pi；
- VPC 出站配置：让 Sandbox 内的 Pi 访问量潮云 VPC 内的数据库、Redis、业务 API 等资源。

如果 Pi 需要反过来调用内部服务，需要单独配置 Sandbox 的 VPC 网络访问。

## Pi Server 选型

首选 `pi-remote`：提供 HTTP API 与 WebSocket、SSE 流式对话、一个 Session 对应一个 Pi 进程、Session 管理与自动清理、可选 API Key 认证与 Daemon 模式。

备选 `pi-http-proxy`：提供创建 Pi 实例、发送消息、JSONL 流式返回与停止进程，代码更简单，但状态仅存于进程内存、无认证限流与完整生命周期管理。

暂不采用 `pi-tau-web-server`：主要面向浏览器交互式工作台，超出当前目标。

社区项目不是 Pi 官方服务端产品，长期采用前需要检查依赖版本、API 稳定性与许可证。

## 验证结论

### 本地验证

在本地部署 `pi-remote@0.5.0` 与 Pi 1.10.0，由 Go 服务经 HTTP 调用，结论如下：

- 流式响应：`POST /v1/chat` 返回 SSE，`token` 事件逐段到达增量文本，`done` 事件结束；
- 多轮会话：显式创建会话并在后续请求携带同一 `sessionId`，上下文可保持；
- 中断：HTTP 通道无 abort 接口，需经 WebSocket 发送 `{"type":"command","requestId":"...","payload":{"type":"abort"}}`，`agent_end` 返回 `stopReason=aborted`；
- 会话模型：一个会话对应一个 Pi 进程，`DELETE /v1/sessions/:id` 释放进程；
- 会话状态：仅保存在服务进程内存，重启即丢失；默认空闲 30 分钟重置；`messageCount` 按对话轮次计数；
- 临时会话：`/v1/chat` 未传 `sessionId` 时创建临时会话并在回复后停用，需显式创建并传递 `sessionId`。

### 线上验证

在阿里云 Agent Sandbox 上验证了完整链路：

- 控制面：`aliyun sandbox` CLI 插件仅覆盖团队、模板、配额、API Key 等控制面操作，沙箱创建与命令执行需通过 E2B SDK；
- 模板：`base` 与 `code-interpreter-v1` 状态均为 ready；`base` 包含 Node v20.20.2、npm 10.8.2、Python 3.13.13、curl，未预装 Pi；
- 版本要求：Pi 1.10.0 需要 Node 22（依赖 `node:module` 的 `enableCompileCache`），模板需内置 Node 22 或启动时升级；
- Pi 配置：通过 `~/.pi/pi-server.json` 的 `piArgs` 指定 `--mode rpc --no-session --model deepseek/deepseek-flash`，环境变量 `DEEPSEEK_API_KEY`（以及配置后的 `GITEA_BASE_URL`、`GITEA_TOKEN`）透传至沙箱内 pi 进程；
- 私网链路：VPC 内客户端经 PrivateLink 私网 DNS 解析 API 域名与服务端口域名，Go 客户端经 HTTPS 完成健康检查、创建会话、SSE 流式响应、多轮会话与删除会话，全部通过；
- 清理：删除终端节点需先调用 `RemoveZoneFromVpcEndpoint` 移除可用区；沙箱销毁后 Function Compute 创建的 VPC ENI 会延迟回收。

## 模板与启动要求

部署模板需满足以下条件：

- 服务沙箱模板 `qtcloud-pi-service`：基于 `base` 镜像，1 vCPU / 1 GiB / 10 GiB 磁盘；Pi 运行时模板仍为 `base`；

- 内置 Node 22 及以上版本；
- 安装 `@k3_2o/pi-remote` 与 `@earendil-works/pi-coding-agent`；
- 提供 `DEEPSEEK_API_KEY` 等模型凭据；
- 配置 pi-remote 的 `piArgs` 指定模型与 RPC 模式。

## 后续步骤

M1 本地验证与 M2 私网验证已完成，按 [ROADMAP](../../src/provider/ROADMAP.md) 进入 M3：实现 `qtcloud-pi` 薄适配服务，部署在 Agent Sandbox 极速版，覆盖部署、调用与清理三个动作，并处理中断经 WebSocket、显式 `sessionId`、会话状态内存保存等约束。

## 官方资料

- [通过 PrivateLink 实现沙箱私网访问](https://help.aliyun.com/zh/agent-sandbox/access-the-sandbox-instance-through-the-private-network)
- [沙箱实例网络访问控制能力概览](https://help.aliyun.com/zh/agent-sandbox/network/)
- [VPC 网络配置](https://www.alibabacloud.com/help/en/agent-sandbox/vpc-network-configuration-1/)

## CI 与 Terraform

仓库包含两条 GitHub Actions 流水线和一组 Terraform：

- `.github/workflows/ci.yml`：推送与 PR 时运行 `npm ci`、类型检查、测试与构建；
- `.github/workflows/deploy.yml`：推送 `provider/**` tag 或手动触发时，构建并通过 `scripts/deploy-sandbox.mjs` 在 Agent Sandbox 极速版创建新的服务沙箱并清理旧服务沙箱；
- `manifests/terraform/`：管理 Agent Sandbox 的 PrivateLink 终端节点，挂在 `quanttide-platform` 的系统级 VPC 下，供 `qtcloud-provider` 经内网调用。

Agent Sandbox 的模板与服务沙箱本身没有阿里云 Terraform resource，服务沙箱由部署脚本通过 E2B SDK 创建。部署脚本会输出 `serviceSandboxId`、公网 `serviceHost` 与私网 `servicePrivateHost`；内网调用使用私网地址，例如：

```text
https://3000-<sandbox-id>.cn-hangzhou-vpc.sandbox.aliyuncs.com
```

服务沙箱默认最长存活 1 小时；服务重启或沙箱重建后，Agent 映射和文件工作区会丢失，`qtcloud-provider` 需要处理上游 404 并让调用方重新创建 Agent。
