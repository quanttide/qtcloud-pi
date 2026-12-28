# cli TODO — 0.1.0 发版前收口

`src/cli/`（Rust，`qtcloud-pi-cli` / 二进制 `qtcloud-pi`）当前 `Cargo.toml=0.1.0` 但无 tag、未发布。正式版范围见 [ROADMAP.md](ROADMAP.md)；本文件只列发版前要闭环的执行项。云侧只读衔接（OSS `exports/`）排 CLI v0.2.0，不在本单。

## v0.1.0 发版前

- [ ] `cargo fmt --check`、`cargo clippy --all-targets -- -D warnings`、`cargo test`、`cargo build --release` 全绿。
- [ ] 在本机真实 `~/.pi/agent` 跑通 `memory inventory`、`memory lint --json`、`session export --dry-run`、`session check`、`policy check`，把退出码与 README 档位（0/1/2/3）逐一核对。
- [ ] 集成测试 `tests/cli.rs` 覆盖：tmp 造 `sessions.db` + 会话 + 消息；导出 md/jsonl/manifest；假密钥命中拒绝落盘且退出码 1、报告不含原文；`--out > QTCLOUD_PI_OUT > output.root > 报错` 优先级。
- [ ] README 命令、环境变量、退出码与 `clap` 定义一致；`data/config.toml` 的 `output.root` 缺省注释与「不设兜底」一致。
- [ ] CHANGELOG 增加首个 `0.1.0` 正式段（当前根 CHANGELOG 的 Unreleased 只记了「新增 src/cli」）；版本号与 tag `cli/v0.1.0` 由负责人拍板后另起一轮打。
- [ ] 发布方式确认：仅 `cargo install --path .` / 二进制 release，还是发 crates.io（包名 `qtcloud-pi-cli` 需先确认可用与凭据）；未确认前不配置 release 流水线。

## v0.2.0 预备（云侧只读，不在 0.1.0 做）

- [ ] 调研 OSS `exports/` 只读访问的本机凭证链（`~/.aliyun/config.json` / 环境变量），不在 CLI 内置 AK/SK。
- [ ] 设计 `session check --source` / `session export --source` 复用现有 `redact`/`exporter` 管线的接口形状，写进 cli ROADMAP 后再派单。
