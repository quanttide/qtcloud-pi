# cli ROADMAP

qtcloud-pi CLI（`src/cli/`，Rust，包名 `qtcloud-pi-cli`，二进制 `qtcloud-pi`）。当前 `Cargo.toml` 版本 `0.1.0`，**尚未打 `cli/v*` tag、未发布**：已实现记忆盘点/体检（`memory inventory/lint`）、会话导出与脱敏（`session export/check`）、记忆写入策略补丁（`policy apply/check`），数据面是本机 `~/.pi/agent`（JSONL 事实源 + `pi-hermes-memory/sessions.db` 索引 + Markdown 记忆）。下一版 `v0.1.0` 收口首个正式版（发版闸门与 tag 由负责人拍板）；`v0.2.0` 再做与云侧 qtcloud-pi 存储的**只读**衔接。命令用法见 [CLI README](README.md)。

## v0.1.0：首个正式版（本机 Pi 记忆/会话工具收口）

把已实现的六组命令做到可发布：退出码契约稳定、脱敏规则误报/漏报有测试兜底、导出目录与配置口径无歧义、`cargo test` 全绿。本版不接云、不写云存储。

### 做

| 项 | 对应位置 | 验收 |
|:---|:---------|:-----|
| 会话导出 | `src/catalog.rs`、`src/exporter.rs`、`src/redact.rs` | `session export --session-id/--date/--project` 从 `sessions.db` 选候选并回源渲染 md+jsonl，脱敏后落 `--out`；命中未替换密钥的会话不落盘且退出码 1；`--dry-run` 不写文件 |
| 复扫体检 | `src/redact.rs`（`session check`） | 对目录/文件复扫漏网密钥，命中给规则/行号/字符数但不打印原文；无命中退出码 0 |
| 记忆盘点与体检 | `src/memory.rs`、`src/paths.rs` | `memory inventory` 统计全局四份 + 项目级 `MEMORY.md`；`memory lint` 覆盖失效路径/近似重复/状态快照措辞，唯一 FAIL 档是失效路径；退出码 0/1/2/3 与 README 一致 |
| 策略补丁 | `src/policy.rs` | `policy apply` 幂等补丁到 pi-hermes-memory 的 constants，`policy check` 能判定已就位/未就位（退出码 0/1），升级 npm 包后可重跑 |
| 配置与路径 | `src/paths.rs`、`data/config.toml` | `PI_CODING_AGENT_DIR`/`QTCLOUD_PI_REPOS`/`QTCLOUD_PI_DATA`/`QTCLOUD_PI_OUT` 覆盖优先级与 README 一致；导出目录 `--out > QTCLOUD_PI_OUT > output.root > 报错`，无兜底 |
| 集成测试 | `tests/cli.rs` | tmp 下造 `sessions.db` + 会话 + 消息，覆盖导出、脱敏命中拒绝、退出码档位；`cargo test` 全绿 |

### 不做

- 不直接读写云侧 RDS/NAS 控制面，不替 provider 做会话生命周期；
- 不做子命令的网络调用（v0.1.0 纯本机）；
- 不内置真实密钥规则到代码——规则表只从 `data/rules/secrets.toml` 装载。

### 约束

- 退出码档位（0 成功 / 1 命中或未完成 / 2 用法配置错 / 3 找不到数据）是对外契约，改动需在 CHANGELOG 与 README 同批说明；
- 只读 `sessions.db` 与 JSONL/Markdown 事实源；导出是唯一写动作，且只写用户指定目录；
- 版本节奏：`Cargo.toml` 已是 `0.1.0`，但 tag `cli/v0.1.0` 与 crates.io/二进制发布由负责人确认后另起一轮；发版前跑 `qtcloud-devops release audit --scope cli`（若该审计覆盖本仓）。

## v0.2.0：云侧归档只读衔接（对齐 provider v0.1.2 存算分离之后）

provider 在 `v0.1.2` 存算分离段把会话事实持久化到 NAS、导出/归档落到 OSS 桶 `qtcloud-pi-data` 的 `exports/` 前缀后，CLI 增加从云侧归档取数做体检/导出的只读能力；**不直连 NAS/RDS 写**。

### 做

| 项 | 对应位置 | 验收 |
|:---|:---------|:-----|
| 云归档来源 | 新增 `src/cloud.rs`（或 `source.rs`） | 支持从本地导出目录或 OSS `exports/` 前缀（只读凭据）拉取会话快照；复用现有 `session check/export` 管线，不另写一套脱敏 |
| 云会话体检 | `session check --source oss://qtcloud-pi-data/exports/`（参数名实施时定） | 对云归档批量复扫密钥，输出命中清单与退出码；不需要 RDS/NAS 访问权 |
| 归档清单 | `manifest.json` 读取（`src/catalog.rs` 扩展） | 已导出会话按 manifest 去重，`--include-exported` 行为与本机一致 |

### 不做

- 不挂载/写 NAS，不连 RDS 改 `pi_sessions`；
- 不做云侧会话的删除/GC（归 provider 的 `gc.ts`）；
- 不在 CLI 内置云 AK/SK 明文，凭据走本机阿里云凭证链/环境变量。

### 约束

- 云侧对象键与 provider 文档（`docs/dev-guide/provider.md` §2.3）的 `exports/` 前缀一致；跨仓引用写「qtcloud-pi provider 开发者文档存储拓扑」，不用跨仓相对链接；
- 版本号 `0.2.0` 为 CLI 自己的建议号（独立于 provider 的 v0.1.2），随 provider 存算分离正式版之后排期，由负责人拍板。

## 验证

```bash
cd src/cli
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
cargo build --release
```

线上/真机验收（`cli/v0.1.0` tag 之后）：

- `qtcloud-pi memory inventory` 与 `memory lint --json` 在本机真实 `~/.pi/agent` 上跑通并给出条数/档位；
- `qtcloud-pi session export --session-id <唯一前缀> --out <tmp>` 产出 `.md` + `.jsonl` + `manifest.json`，`session check <out>` 退出码 0；
- 人为在测试会话埋一条假密钥后导出被拒（退出码 1）且报告不含密钥原文；
- `qtcloud-pi policy check` 在已打补丁的 pi-hermes-memory 上回退出码 0。
