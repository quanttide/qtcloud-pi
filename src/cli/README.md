# 量潮 Pi 云命令行工具（`qtcloud-pi-cli`）

Pi 智能体记忆池的盘点与体检、会话导出与脱敏，以及记忆写入判据补丁。

## 安装

```bash
cd apps/qtcloud-pi/src/cli
cargo install --path .
```

- 开发构建 / `cargo run`：装载资产读代码包内的 `data/`（`config.toml` 与 `rules/secrets.toml`）。
- 安装后的发布构建：落点按 XDG（`$XDG_DATA_HOME/qtcloud-pi` 或 `~/.local/share/qtcloud-pi`），
  可用 `QTCLOUD_PI_DATA` 指定目录；把 `data/` 里的 `config.toml` 与 `rules/` 放过去即可。

## 用法

```bash
# 盘点记忆真源：全局四份 + 各项目 MEMORY.md 的条数 / 字符 / 字节，加历史副本体量
qtcloud-pi memory inventory
qtcloud-pi memory inventory --project <项目> --json

# 体检：失效路径 / 近似重复 / 状态快照措辞
qtcloud-pi memory lint
qtcloud-pi memory lint --project <项目>
qtcloud-pi memory lint --repos ~/repos --json

# 会话导出：从 sessions.db 取候选 -> 渲染 md + jsonl -> 脱敏 -> 落盘 + manifest
qtcloud-pi session export --session-id <id 或唯一前缀> --out <目录>
qtcloud-pi session export --date 2026-03-04 --out <目录> --dry-run
qtcloud-pi session export --project <项目> --include-exported --out <目录> --journal <日志路径>

# 复扫：扫目录/文件（缺省扫配置里的导出目录），报告漏网密钥
qtcloud-pi session check <目录或文件>
qtcloud-pi session check --pattern '*.md'

# 记忆写入判据：补丁到 pi-hermes-memory 的 constants.ts（升级 npm 包后重跑）
qtcloud-pi policy apply
qtcloud-pi policy check
```

`session export` 先在内存里渲染并复扫；替换后仍能被规则命中的会话不落盘（退出码 1），
命中报告只给规则、行号与字符数，不打印密钥原文。

### 三条判据

- **失效路径**（唯一判 FAIL 的一档）：条目里的仓内路径逐条核存在性；
  `待确认`（首段在自家仓、整条不在 = 漂了）与 `已声明废弃`（条目自己写着「已不存在 / 旧路径 / 待搬」）不算失败。
- **近似重复**：同一份记忆里字符相似度 ≥ 阈值的配对，只抓逐字重复。
- **状态快照措辞**：版本号、计数、目录清单这类「写入即腐烂」的句子。

### 退出码

| 码 | 含义 |
|---|---|
| 0 | 成功（`lint` 无失效路径 / `session check` 无命中 / `export` 全部落盘 / `policy` 判据已就位） |
| 1 | 命中或未完成（`lint` 有失效路径 / `export` 没候选或有会话未落盘 / `session check` 有命中 / `policy` 判据未就位） |
| 2 | 用法或配置错（缺导出目录、规则表有误、配置解析失败、`policy` 找不到包） |
| 3 | 找不到数据（记忆真源缺失、会话库缺失） |

### 环境变量

- `PI_CODING_AGENT_DIR`：pi 的 agent 根目录（缺省 `~/.pi/agent`），记忆真源在
  `pi-hermes-memory/` 与 `projects-memory/` 下。
- `QTCLOUD_PI_REPOS`：仓族根（缺省 `~/repos`），`lint` 核路径时在它下面找候选仓
  （目录里有 `.git` 就算一个，子模块各算一个）。
- `QTCLOUD_PI_DATA`：装载资产目录（`config.toml` 与 `rules/`）；优先级见上。
- `QTCLOUD_PI_OUT`：导出目录（在 `--out` 之后、`config.toml` 的 `output.root` 之前）。

导出目录不设兜底：`--out` > `QTCLOUD_PI_OUT` > `output.root` > 报错退出。

## 结构

```text
src/
├── lib.rs       # 库入口（pub mod catalog / config / exporter / memory / paths / policy / redact）
├── main.rs      # clap 入口
├── paths.rs     # pi 数据根、装载资产目录与常量
├── config.rs    # config.toml 解析与落点口径
├── memory.rs    # 记忆盘点与体检
├── redact.rs    # 脱敏规则引擎与 session check
├── catalog.rs   # 候选会话挑选（只读 sessions.db）
├── exporter.rs  # 会话渲染、落盘与 manifest
├── policy.rs    # 记忆写入判据补丁
└── data/        # 装载资产：config.toml 与 rules/secrets.toml
tests/cli.rs     # 命令行集成测试
```

## 许可

[Apache 2.0](../../LICENSE)
