# ROADMAP

qtcloud-pi 的路线图。目标是完成一个最小工程闭环：让 Pi 在阿里云拥有可运行的环境，并通过简单的 HTTP 接口供现有 Go 系统调用。

## 原则

- 不自建 Agent Hosting 平台，不预先设计 Runtime Manager、Deployment 管理系统等抽象；
- 不重新实现 Pi Server，托管现成的社区 Pi Server，首选 pi-remote，备选 pi-http-proxy；
- 一个 Sandbox 运行一个 Pi 进程，多条消息复用，保留会话连续性；
- 只有遇到真实缺失能力时，才对社区项目做最小修改。

## 里程碑

### M1 本地验证

在本地部署 pi-remote，由 Go 服务发起 HTTP 调用，验证多轮 Session、流式响应与中断。

### M2 云端验证

将同一部署流程放入阿里云 Agent Sandbox，在同一个 VPC 中让 Go 服务通过 PrivateLink 调用 Sandbox 内的 Pi HTTP Server，验证完整的请求与 SSE 流式响应。该验证成功，方案的核心技术路径即成立。

### M3 最小可用版本

实现 qtcloud-pi 薄适配服务，第一版只做三件事：部署（创建 Sandbox、启动 Pi）、调用（HTTP 请求转为 Pi 调用）、清理（释放 Sandbox）。对外接口仅三个：

```
POST /agents
POST /agents/{id}/messages
DELETE /agents/{id}
```

另提供 `GET /health` 供 AgentRuntime 健康检查。

技术选型：TypeScript 与 Hono 构建服务，部署到阿里云 AgentRun 的 AgentRuntime；沙箱由 E2B SDK 管理，内部经 Pi RPC 与 Pi 进程通信，上层以 Go HTTP Client 调用。

### M4 按需扩展

在最小版本遇到真实需求后，再逐步考虑并发、休眠恢复、持久化、认证与限流等能力。
