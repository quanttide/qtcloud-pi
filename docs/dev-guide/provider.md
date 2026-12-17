明白了。那我前面确实把问题复杂化了。

你的目标不是建设一个完整的 Agent Hosting Platform，而是完成一个很小的工程闭环：

**让 Pi 在阿里云有一个可运行的环境，并通过一个简单的接口让现有 Go 系统调用。**

Agent Sandbox 的价值也不是为了实现复杂的 Agent 隔离架构，而是希望尽可能复用阿里云提供的运行环境，减少自己维护容器、进程、文件系统和执行环境的工作。

## **1. 我建议的最小架构**

**现有 Go 服务**

发起 Agent 调用、接收结果

HTTP

**qtcloud-pi（TypeScript）**

极薄的 Pi 适配服务

HTTP API → Pi RPC / SDK

**Pi Agent Runtime**

运行在阿里云 Agent Sandbox 中

这里不需要先建设 Runtime Manager、Agent Deployment 管理系统、统一 Runtime Interface 等抽象。

## **2. Agent Sandbox 尽量替你处理运行环境**

我的建议是：

- 直接使用阿里云官方 Sandbox 基础模板。
- 在模板中准备 Node.js 和 Pi 运行所需依赖。
- 启动 Pi RPC 进程。
- 用一个很薄的 HTTP Bridge 将 Go 的请求转给 Pi。
- 由 qtcloud-pi 调用阿里云 Sandbox SDK 创建和管理运行环境。

这样你不需要自己从零维护一套 Linux 执行环境。

## **3. qtcloud-pi 第一版只做三件事**

| 功能 | 实现               |
| -- | ---------------- |
| 部署 | 创建 Sandbox，启动 Pi |
| 调用 | HTTP 请求转为 Pi 调用  |
| 清理 | 释放 Sandbox       |

对外接口甚至可以先只有：

```
POST /agents
POST /agents/{id}/messages
DELETE /agents/{id}
```

第一版可以先不做复杂的 Session 管理、事件总线、插件系统和多 Runtime 抽象。

如果 Pi RPC 已经能满足多轮交互，先复用它的会话机制即可。

## **4. 技术选择**

| 部分          | 建议                 |
| ----------- | ------------------ |
| qtcloud-pi  | TypeScript         |
| HTTP 框架     | Hono               |
| Pi          | Pi RPC             |
| 云端运行环境      | 阿里云 Agent Sandbox  |
| Sandbox SDK | 阿里云 TypeScript SDK |
| 上层调用        | Go HTTP Client     |

我会优先选择 Pi RPC，而不是一开始就深度集成 SDK。RPC 的 JSONL 协议简单，适配成本低，也能让 Pi 进程独立运行。

## **5. 一个需要注意的地方**

不要为了追求最小工作量，给每一条消息都创建一个 Sandbox。

第一版可以采用：

**一个 Sandbox 运行一个 Pi 进程，多个消息复用这个 Pi 进程。**

这样才能保留会话连续性，也避免频繁创建运行环境。

如果后续需要并发、休眠恢复或持久化，再逐步扩展。

## **我的最终建议**

先把 `qtcloud-pi` 做成一个非常薄的 TypeScript 服务：

- 用阿里云 Agent Sandbox 提供运行环境。
- 用 Pi RPC 提供 Agent 能力。
- 用 HTTP 提供上层调用入口。

**不要先设计平台，只做一个能部署、能调用、能持续对话的最小可用版本。**

我认为下一步最值得验证的是：**能否直接在阿里云 Agent Sandbox 中启动 Pi RPC，并由外部 TypeScript 服务通过 Sandbox SDK 与它通信。** 这个验证成功，整个方案的核心技术路径就成立了。


**有可以直接拿来运行的项目，不必从零开发。** 但我建议区分两件事：

- **直接部署社区项目**：最快验证 Pi 能否在云端被 Go 服务调用。
- **基于社区项目做少量适配**：更适合最终成为 `qtcloud-pi`。

目前我认为最值得看的不是一个需要你重新开发的 Pi Server，而是下面两个现成项目。

### **1.&#x20;**`pi-http-proxy`

最简单，最接近你的需求

项目：[combust-labs/pi-http-proxy](https://github.com/combust-labs/pi-http-proxy?utm_source=chatgpt.com)

它已经提供：

- `POST /clients`：创建 Pi 实例。
- `POST /clients/:id/message`：发送消息。
- JSONL 流式返回 Agent 事件。
- `DELETE /clients/:id`：停止 Pi 进程。
- 支持多个 Pi Client 并发。

它使用 TypeScript，内部直接使用 Pi 的 `RpcClient`。

[image](https://www.google.com/s2/favicons?domain=https://github.com\&sz=32)

GitHub



**不足：**

- Client 状态只存在进程内存中，服务重启就丢失。
- 没有内置认证和限流。
- 没有完整的部署生命周期管理。

这些限制在它的 README 中有明确说明。

[image](https://www.google.com/s2/favicons?domain=https://github.com\&sz=32)

GitHub



对于你的场景，它已经完成了最主要的工作：把 Pi 变成 HTTP 服务。

### **2.&#x20;**`pi-remote`

更完整，可以直接试用

项目：[k3-2o/pi-remote](https://github.com/k3-2o/pi-remote?utm_source=chatgpt.com)

安装：

```
npm install -g @k3_2o/pi-remote
npm install -g @earendil-works/pi-coding-agent

pi-remote start
```

它已经提供：

- HTTP API 和 WebSocket。
- SSE 流式对话。
- 一个 Session 对应一个 Pi 进程。
- Session 管理与自动清理。
- 可选 API Key 认证。
- Daemon 模式。
- JavaScript 和 Python SDK。

它的定位就是把 Pi RPC 变成网络服务。

[image](https://www.google.com/s2/favicons?domain=https://github.com\&sz=32)

GitHub



我认为它值得优先试用，因为它比 `pi-http-proxy` 多处理了一些实际部署时容易遇到的问题。

但它是社区独立项目，不是 Pi 官方服务端产品。还需要检查依赖版本、API 稳定性和许可证，再决定是否长期采用。

### **3.&#x20;**`pi-tau-web-server`

项目：[milanglacier/pi-tau-web-server](https://github.com/milanglacier/pi-tau-web-server?utm_source=chatgpt.com)

它也能直接运行，使用独立 Node.js Server 管理多个 Pi RPC 子进程，并提供 WebSocket 和浏览器工作台。

[image](https://www.google.com/s2/favicons?domain=https://pi.dev\&sz=32)

Pi



但它主要面向浏览器交互式工作台，而不是给 Go 服务提供一个简洁的 Agent API。

**所以我不建议你选择它作为&#x20;**`qtcloud-pi`**&#x20;的基础。**

## **我的选择**

**首选：pi-remote**

先试用

如果它的 API 和会话行为满足需求，直接部署，不需要二次开发 Pi Server。

**备选：pi-http-proxy**

如果希望代码尽可能简单，自己掌握服务实现，可以从它开始。

**暂不考虑：pi-tau-web-server**

它的浏览器 UI 和工作台功能超出了当前目标。

## `qtcloud-pi`**&#x20;实际需要开发多少？**

我认为可以非常少。

不要重新实现 Pi HTTP Server，只做一个薄薄的阿里云适配：

```
Go 系统
   |
   | HTTP
   v
qtcloud-pi
   |
   +-- 创建 Sandbox
   |
   +-- 启动 pi-remote
   |
   +-- 记录 Sandbox ID / Endpoint
   |
   +-- 转发 Agent API
   |
   v
Agent Sandbox
   |
   +-- pi-remote
          |
          +-- Pi RPC Process
```

这样 `qtcloud-pi` 自己只需要处理：

1. 创建 Sandbox。
2. 在 Sandbox 内启动社区 Server。
3. 获取 Server 地址。
4. 将请求转发给 Server。
5. 释放 Sandbox。

不需要重新开发 Pi 的会话管理、消息处理和流式传输。

## **最终建议：先不要二次开发**

我会按这个顺序做：

1. 在本地部署 `pi-remote`，用 Go 发起一次 HTTP 调用。
2. 验证多轮 Session、流式响应和中断。
3. 把同一个部署流程放进阿里云 Agent Sandbox。
4. 验证 Sandbox 内长期运行 Pi Server 的可行性。
5. 只有遇到真实缺失能力，才对社区项目做最小修改。

**我更倾向于：**`qtcloud-pi`**&#x20;不自己实现 Pi Server，而是负责安装、启动和托管一个现成的 Pi Server。**

这样最符合你提出的最小工作量原则。

## 内网访问方案

需要区分两种情况：

1. 内网服务主动调用 Agent Sandbox，例如 Go 服务通过阿里云 SDK 创建 Sandbox、执行命令，通常比较容易实现；
2. 内网 Go 服务直接访问 Sandbox 内的 Pi HTTP Server，例如通过 `http://qtcloud-pi/...` 调用 Agent，这才是真正需要确认的网络问题。

设计目标采用第二种：让 `qtcloud-pi` 成为内网可访问的 Agent 服务，而不是让 Go 服务直接感知 Sandbox 的地址。

### PrivateLink 私网访问

阿里云 Agent Sandbox 已支持通过 PrivateLink 实现私网访问，不仅能私网调用 Sandbox API，也能通过私网访问 Sandbox 内运行的 HTTP / WebSocket 服务，请求不经过公网。

目标架构：

```
量潮云 VPC
  Go 服务 / 其他内网应用
    → PrivateLink Interface Endpoint
      → 阿里云 Agent Sandbox
        → Pi HTTP Server（pi-remote 或 pi-http-proxy）
          → Pi RPC（Agent Runtime）
```

Go 服务可以直接访问 Sandbox 内 Pi Server 的私网地址。

### 阿里云提供的私网入口

两类私网入口：

- Sandbox API 私网域名：创建、查询、连接 Sandbox，例如北京地域 `https://api.cn-beijing-vpc.sandbox.aliyuncs.com`；
- Sandbox 服务端口私网域名：访问 Pi HTTP Server，例如 `https://<port>-<sandbox-id>.cn-beijing-vpc.sandbox.aliyuncs.com`。

实际应用服务域名建议通过 SDK 的 `sandbox.getHost(port)` 获取，不要自己拼接。

### 需要配置什么

1. 在 Go 服务所在的 VPC 创建 PrivateLink Interface Endpoint；
2. 配置 Endpoint 安全组，允许 Go 服务访问；
3. `qtcloud-pi` 使用私网 API 域名创建和管理 Sandbox；
4. Pi HTTP Server 启动后，通过 `getHost(port)` 获取私网访问地址。

安全配置：

- 设置 `allowPublicTraffic=false`，关闭 Sandbox 应用服务的公网访问；
- 设置 `secure=true`，保护 Sandbox 控制接口；
- 访问应用服务时携带 `trafficAccessToken`。

关闭公网访问后，业务端口即使通过 PrivateLink 访问，也需要携带对应流量令牌。

### 对 qtcloud-pi 的影响

各组件职责：

- Go 服务：内网调用 Agent；
- qtcloud-pi：创建 Sandbox、启动 Pi Server、转发调用；
- Agent Sandbox：提供托管运行环境；
- Pi Server：提供 HTTP Agent API；
- PrivateLink：提供内网访问链路。

甚至可以进一步简化：如果 Go 服务与 Sandbox 所在 VPC 已经连通，Go 可以直接调用 Pi Server 的私网地址，`qtcloud-pi` 只负责部署和获取地址，不一定要代理每一条消息。

### 入站与出站的区别

PrivateLink 的入站访问和 Sandbox 的 VPC 出站访问是两种不同能力：

- PrivateLink：让 Go 服务访问 Sandbox 内的 Pi；
- VPC 出站配置：让 Sandbox 内的 Pi 访问量潮云 VPC 内的数据库、Redis、业务 API 等资源。

如果 Pi 需要反过来调用内部服务，还需要单独配置 Sandbox 的 VPC 网络访问。

### 结论

推荐继续采用 Agent Sandbox。技术路径：`qtcloud-pi` + 社区 Pi Server + Alibaba Agent Sandbox + PrivateLink。同时满足三个目标：

- 不需要自己开发 Pi Server；
- 不需要自己维护 Agent 执行环境；
- 不需要把 Agent API 暴露到公网。

下一步只做一个小型 PoC：在同一个 VPC 中，让 Go 服务通过 PrivateLink 调用 Sandbox 内的 Pi HTTP Server，验证完整的请求和 SSE 流式响应。

官方资料：

- [通过 PrivateLink 实现沙箱私网访问](https://help.aliyun.com/zh/agent-sandbox/access-the-sandbox-instance-through-the-private-network)
- [沙箱实例网络访问控制能力概览](https://help.aliyun.com/zh/agent-sandbox/network/)
- [VPC 网络配置](https://www.alibabacloud.com/help/en/agent-sandbox/vpc-network-configuration-1/)
