# CHANGELOG

## [Unreleased]

- 服务沙箱改用 `qtcloud-pi-service` 低配模板（1 vCPU / 1 GiB），默认存活时间从 24 小时降为 1 小时
- 部署脚本在服务健康后清理旧的服务沙箱，避免连续发版叠加多个服务沙箱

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
