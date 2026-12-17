# 量潮云Pi适配器

`qtcloud-pi` 是量潮云面向 Pi Agent 的阿里云部署适配器。

它负责将 Pi Agent 部署到阿里云运行环境，管理 Agent Deployment 与 Runtime 生命周期，并向上层应用提供统一的 Agent 调用接口。

上层应用通过 `qtcloud-pi` 创建、部署和调用 Agent，无须直接处理 Pi Runtime、Node.js、Pi RPC 或阿里云底层部署细节。

`qtcloud-pi` 不负责 Agent 业务定义、用户身份、租户权限和上层业务编排。
