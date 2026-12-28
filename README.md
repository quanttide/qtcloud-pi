# 量潮 Pi 云

量潮 Pi 适配的可部署应用。

## 开发

### provider（服务端）

```bash
cd src/provider
npm ci
npm run typecheck
npm test
npm run build
```

部署与内网接入说明见 [provider 开发指南](docs/dev-guide/provider.md)，接口说明见 [API 参考](docs/api-references/provider.md)。

### cli（命令行）

```bash
cd src/cli
cargo test
cargo build
```

命令与用法见 [CLI README](src/cli/README.md)。

## 版本规划

- [ROADMAP.md](ROADMAP.md)：应用版本主线（0.1.x 已完成 → 0.1.2 存算分离正式版 → 0.3.0 演进 → 1.0.0）。
- [TODO.md](TODO.md)：0.1.2 预发布四段晋级清单（alpha → beta → rc → 正式版）与阻塞缺陷口径。
- 端位计划：[provider ROADMAP](src/provider/ROADMAP.md)（执行任务单见 [provider TODO](src/provider/TODO.md)）、[cli ROADMAP](src/cli/ROADMAP.md)（发版清单见 [cli TODO](src/cli/TODO.md)）。
- 目标架构与存储拓扑（NAS / RDS / OSS 分工）见 [provider 开发指南](docs/dev-guide/provider.md)。

> 版本号与 tag 由负责人拍板；规划文档中的 `0.1.2` 为建议主线，不代表已发版。
