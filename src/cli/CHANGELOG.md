# CHANGELOG

## Unreleased

### Added

- `session export`：从 `sessions.db` 取候选（`--session-id` 前缀 / `--date` 本地日期窗口 / `--project` / `--include-exported` / `--dry-run`），渲染 `.md` + `.jsonl`，按 `rules/secrets.toml` 脱敏并复扫（残余命中不落盘），写 `manifest.json`；支持 `--out` / `--rules` / `--journal`。
- `session check`：复扫目录或文件里的漏网密钥（`--rules` / `--pattern`），命中退出 1；不打印密钥原文。
- `policy apply` / `policy check`：把记忆写入判据块注入或替换 `pi-hermes-memory/src/constants.ts` 的四个自动写入提示词常量（幂等）。
- 新增装载资产 `data/config.toml` 与 `data/rules/secrets.toml`；装载目录与导出目录支持 `QTCLOUD_PI_DATA` / `QTCLOUD_PI_OUT`（导出目录无默认值，缺则报错）。
- 说明：`policy check` 核对文件实际的判据块数；`apply-memory-policy.py --check` 把内存里模拟补丁后的块数当真，未打补丁也会报 4/4。

## [0.1.0] - 2026-12-25

### Added

- 初始化 `qtcloud-pi-cli`（命令 `qtcloud-pi`）：Rust CLI 骨架（lib + bin、clap derive、`tests/`），照 `src/cli` 惯例。
- `memory inventory`：盘点 pi 记忆真源（全局四份 + 各项目 `MEMORY.md` 的条数 / 字符 / 字节 + 历史副本体量），支持 `--project` / `--json`。
- `memory lint`：记忆体检——失效路径、近似重复、状态快照措辞，支持 `--project` / `--repos` / `--dup-threshold` / `--json`。
