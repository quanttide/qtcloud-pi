# 量潮云Pi适配器

`qtcloud-pi` 是量潮云的 Pi Agent 云端托管服务。

它将 Pi Agent Runtime 及其运行环境封装在独立的服务边界内，负责 Agent 的部署、运行、调用和生命周期管理，并适配阿里云基础设施。

`qtcloud-pi` 向上层提供稳定、统一的 Agent API。上层应用只需要调用该 API，不需要感知 Pi Runtime、运行时协议、依赖环境及底层云基础设施。

Pi Runtime、阿里云部署方式和内部适配协议均属于 `qtcloud-pi` 的实现细节，不构成上层系统的依赖。
