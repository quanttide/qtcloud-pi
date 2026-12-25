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
