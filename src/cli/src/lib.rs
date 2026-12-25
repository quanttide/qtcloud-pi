//! qtcloud-pi CLI 库：Pi 智能体记忆池的盘点、体检，会话导出与脱敏，以及写入判据补丁。
//!
//! 领域模块从库暴露（`paths` / `config` / `memory` / `redact` / `catalog` / `exporter` / `policy`），
//! 便于单测与复用；命令行入口在 `src/main.rs`。盘点与体检只读、支持 `--json`，
//! JSON 字段只增不删。

pub mod catalog;
pub mod config;
pub mod exporter;
pub mod memory;
pub mod paths;
pub mod policy;
pub mod redact;
