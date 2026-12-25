//! qtcloud-pi — 量潮 Pi 云命令行工具。
//!
//! 命令面按领域分组：
//! - `memory inventory` / `memory lint`：记忆池盘点与体检
//! - `session export` / `session check`：会话导出、脱敏与复扫
//! - `policy apply` / `policy check`：记忆写入判据补丁

use clap::{Parser, Subcommand};
use qtcloud_pi_cli::{exporter, memory, policy, redact};

#[derive(Parser)]
#[command(
    name = "qtcloud-pi",
    about = "量潮 Pi 云命令行工具",
    version,
    disable_help_subcommand(true)
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// 记忆池：盘点与体检
    Memory {
        #[command(subcommand)]
        action: MemoryAction,
    },
    /// 会话：导出并脱敏、复扫漏网密钥
    Session {
        #[command(subcommand)]
        action: SessionAction,
    },
    /// 记忆写入判据：补丁到 pi-hermes-memory 的提示词常量
    Policy {
        #[command(subcommand)]
        action: PolicyAction,
    },
}

#[derive(Subcommand)]
enum MemoryAction {
    /// 盘点记忆真源（条数 / 字符 / 字节 / 历史副本）
    Inventory(memory::InventoryArgs),
    /// 体检记忆：失效路径 / 近似重复 / 状态快照措辞
    Lint(memory::LintArgs),
}

#[derive(Subcommand)]
enum SessionAction {
    /// 导出会话到目录（导出 + 脱敏 + 记清单）
    Export(exporter::ExportArgs),
    /// 复扫目录里的文件，报告有没有漏网密钥
    Check(redact::CheckArgs),
}

#[derive(Subcommand)]
enum PolicyAction {
    /// 注入/替换判据块（幂等）
    Apply,
    /// 只核对判据块是否已就位（4/4）
    Check,
}

fn main() {
    let cli = Cli::parse();
    let code = match cli.command {
        Commands::Memory { action } => match action {
            MemoryAction::Inventory(args) => memory::run_inventory(&args),
            MemoryAction::Lint(args) => memory::run_lint(&args),
        },
        Commands::Session { action } => match action {
            SessionAction::Export(args) => exporter::run_export(&args),
            SessionAction::Check(args) => redact::run_check(&args),
        },
        Commands::Policy { action } => match action {
            PolicyAction::Apply => policy::run_apply(),
            PolicyAction::Check => policy::run_check(),
        },
    };
    std::process::exit(code);
}
