//! 路径与常量：pi 数据根、记忆真源位置、条目标记、文件名口径。
//!
//! 只在此处定义路径与默认口径；其他模块不得硬编码。

use std::path::PathBuf;

/// pi 主程序约定的 agent 根目录覆盖环境变量。
pub const AGENT_DIR_ENV: &str = "PI_CODING_AGENT_DIR";
/// 仓族根覆盖环境变量（体检核记忆条目里的相对路径用）。
pub const REPOS_ENV: &str = "QTCLOUD_PI_REPOS";
/// 装载资产目录（`config.toml` 与 `rules/`）的覆盖环境变量。
pub const DATA_ENV: &str = "QTCLOUD_PI_DATA";
/// 导出目录覆盖环境变量（`--out` 之后、配置之前）。
pub const OUT_ENV: &str = "QTCLOUD_PI_OUT";
/// 契约 JSON 的结构变化时递增（写进输出）。
pub const SCHEMA_VERSION: u32 = 1;

/// 全局记忆真源四份。`STANDING.md` 是唯一每轮注入且 agent 不可写的授权层，常不存在。
pub const GLOBAL_MEMORY_FILES: [&str; 4] = ["MEMORY.md", "USER.md", "failures.md", "STANDING.md"];
/// 项目级记忆只有一个文件。
pub const PROJECT_MEMORY_FILE: &str = "MEMORY.md";
/// 扩展维护的记忆子目录（位于 agent 根之下）。
pub const MEMORY_DIR: &str = "pi-hermes-memory";
/// 项目记忆子目录（位于 agent 根之下）。
pub const PROJECTS_DIR: &str = "projects-memory";
/// 扩展维护的会话检索库（位于记忆子目录之下）。
pub const SESSIONS_DB_NAME: &str = "sessions.db";
/// 条目分隔：单独一行的 `§`。写成空行分段会让整篇被解析成一条。
pub const ENTRY_SEP: &str = "§";

/// 解析 agent 根目录：`PI_CODING_AGENT_DIR` 优先，缺省 `$HOME/.pi/agent`。
pub fn resolve_agent_root(configured: Option<&str>, home: &str) -> PathBuf {
    match configured.map(str::trim).filter(|s| !s.is_empty()) {
        Some(dir) => expand_home(dir, home),
        None => PathBuf::from(home).join(".pi").join("agent"),
    }
}

/// 当前环境的 agent 根目录。
pub fn agent_root() -> PathBuf {
    let configured = std::env::var(AGENT_DIR_ENV).ok();
    resolve_agent_root(configured.as_deref(), &home_dir())
}

/// 记忆真源所在目录（`pi-hermes-memory/`）。
pub fn memory_dir() -> PathBuf {
    agent_root().join(MEMORY_DIR)
}

/// 项目记忆所在目录（`projects-memory/`）。
pub fn projects_dir() -> PathBuf {
    agent_root().join(PROJECTS_DIR)
}

/// 会话检索库（`sessions.db`）。
pub fn sessions_db() -> PathBuf {
    memory_dir().join(SESSIONS_DB_NAME)
}

/// 解析装载资产目录（`config.toml` 与 `rules/`）：
/// `QTCLOUD_PI_DATA` 覆盖 > 开发构建 `$CARGO_MANIFEST_DIR/data` > XDG > `~/.local/share`。
/// 抽成纯函数：`cfg!(debug_assertions)` 在测试里永远是 dev，发布分支靠这里钉住。
pub fn data_dir_from(
    override_dir: Option<PathBuf>,
    dev_build: bool,
    xdg_data_home: Option<PathBuf>,
    home: Option<PathBuf>,
) -> PathBuf {
    if let Some(dir) = override_dir {
        return dir;
    }
    if dev_build {
        return PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data");
    }
    let base = xdg_data_home.or_else(|| home.map(|h| h.join(".local").join("share")));
    match base {
        Some(dir) => dir.join("qtcloud-pi"),
        None => PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data"),
    }
}

/// 当前环境的装载资产目录。
pub fn data_dir() -> PathBuf {
    data_dir_from(
        std::env::var_os(DATA_ENV).map(PathBuf::from),
        cfg!(debug_assertions),
        std::env::var_os("XDG_DATA_HOME").map(PathBuf::from),
        std::env::var_os("HOME").map(PathBuf::from),
    )
}

/// 解析仓族根：`QTCLOUD_PI_REPOS` 优先，缺省 `$HOME/repos`。
pub fn resolve_repos_root(configured: Option<&str>, home: &str) -> PathBuf {
    match configured.map(str::trim).filter(|s| !s.is_empty()) {
        Some(dir) => expand_home(dir, home),
        None => PathBuf::from(home).join("repos"),
    }
}

/// 当前环境的仓族根。
pub fn repos_root() -> PathBuf {
    let configured = std::env::var(REPOS_ENV).ok();
    resolve_repos_root(configured.as_deref(), &home_dir())
}

pub fn home_dir() -> String {
    std::env::var("HOME").unwrap_or_else(|_| "~".to_string())
}

/// 当前用户的主目录路径。
pub fn home() -> PathBuf {
    PathBuf::from(home_dir())
}

/// 展开 `~` 前缀（其余原样当路径）。
pub fn expand_tilde(input: &str) -> PathBuf {
    expand_home(input, &home_dir())
}

fn expand_home(input: &str, home: &str) -> PathBuf {
    if input == "~" {
        PathBuf::from(home)
    } else if let Some(rest) = input.strip_prefix("~/") {
        PathBuf::from(home).join(rest)
    } else {
        PathBuf::from(input)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_resolve_agent_root_default() {
        assert_eq!(
            resolve_agent_root(None, "/home/u"),
            PathBuf::from("/home/u/.pi/agent")
        );
    }

    #[test]
    fn test_resolve_agent_root_env_override() {
        assert_eq!(
            resolve_agent_root(Some("/custom/agent"), "/home/u"),
            PathBuf::from("/custom/agent")
        );
        assert_eq!(
            resolve_agent_root(Some("~/pi-agent"), "/home/u"),
            PathBuf::from("/home/u/pi-agent")
        );
        assert_eq!(
            resolve_agent_root(Some("  "), "/home/u"),
            PathBuf::from("/home/u/.pi/agent")
        );
    }

    #[test]
    fn test_resolve_repos_root_default() {
        assert_eq!(
            resolve_repos_root(None, "/home/u"),
            PathBuf::from("/home/u/repos")
        );
    }

    #[test]
    fn test_resolve_repos_root_env_override() {
        assert_eq!(
            resolve_repos_root(Some("/src/repos"), "/home/u"),
            PathBuf::from("/src/repos")
        );
        assert_eq!(
            resolve_repos_root(Some("~/code"), "/home/u"),
            PathBuf::from("/home/u/code")
        );
    }

    #[test]
    fn test_data_dir_override_wins() {
        assert_eq!(
            data_dir_from(
                Some(PathBuf::from("/tmp/data")),
                true,
                Some(PathBuf::from("/xdg")),
                Some(PathBuf::from("/home/u")),
            ),
            PathBuf::from("/tmp/data")
        );
    }

    #[test]
    fn test_data_dir_dev_build_uses_crate_data() {
        let dir = data_dir_from(
            None,
            true,
            Some(PathBuf::from("/xdg")),
            Some(PathBuf::from("/home/u")),
        );
        assert_eq!(dir, PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data"));
    }

    #[test]
    fn test_data_dir_release_uses_xdg_then_home() {
        assert_eq!(
            data_dir_from(
                None,
                false,
                Some(PathBuf::from("/xdg")),
                Some(PathBuf::from("/home/u"))
            ),
            PathBuf::from("/xdg/qtcloud-pi")
        );
        assert_eq!(
            data_dir_from(None, false, None, Some(PathBuf::from("/home/u"))),
            PathBuf::from("/home/u/.local/share/qtcloud-pi")
        );
    }

    #[test]
    fn test_sessions_db_under_memory_dir() {
        let dir = memory_dir().join(SESSIONS_DB_NAME);
        assert!(dir.ends_with("pi-hermes-memory/sessions.db"));
    }
}
