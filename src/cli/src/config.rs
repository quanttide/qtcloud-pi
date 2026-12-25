//! 装载配置：导出落点、规则表与默认筛选。
//!
//! 约定：随包缺省不放个人落点——导出目录由 `--out` > `QTCLOUD_PI_OUT` > 配置
//! `output.root` > 报错，工具不替使用者猜。配置里的相对路径按装载资产目录
//! （`QTCLOUD_PI_DATA` / 开发 `data/` / XDG）解析。

use std::fs;
use std::path::{Path, PathBuf};

use crate::paths::{self, OUT_ENV};

/// 缺省配置：`output.root` 不设（必须显式给落点）。
#[derive(Debug, Clone)]
pub struct Config {
    pub output_root: Option<PathBuf>,
    pub rules_file: PathBuf,
    pub project: String,
    pub exclude_exported: bool,
}

/// 配置文件的缺省位置（装载资产目录下的 `config.toml`）。
pub fn config_path() -> PathBuf {
    paths::data_dir().join("config.toml")
}

/// 规则表的缺省位置（装载资产目录下的 `rules/secrets.toml`）。
pub fn default_rules_path() -> PathBuf {
    paths::data_dir().join("rules").join("secrets.toml")
}

/// 读入装载目录里的 `config.toml`；文件不存在按缺省值，解析失败报错。
pub fn load_config() -> Result<Config, String> {
    let data_dir = paths::data_dir();
    load_config_from(&data_dir.join("config.toml"), &data_dir)
}

/// 从指定路径读配置；文件不存在返回缺省值。
pub fn load_config_from(path: &Path, data_dir: &Path) -> Result<Config, String> {
    let mut config = Config {
        output_root: None,
        rules_file: data_dir.join("rules").join("secrets.toml"),
        project: String::new(),
        exclude_exported: true,
    };
    if !path.exists() {
        return Ok(config);
    }
    let text = fs::read_to_string(path).map_err(|e| format!("读不了 {}：{e}", path.display()))?;
    let data: toml::Value =
        toml::from_str(&text).map_err(|e| format!("{} 解析失败：{e}", path.display()))?;

    if let Some(root) = data
        .get("output")
        .and_then(|v| v.get("root"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        config.output_root = Some(resolve_in_dir(root, data_dir));
    }
    if let Some(file) = data
        .get("rules")
        .and_then(|v| v.get("file"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        config.rules_file = resolve_in_dir(file, data_dir);
    }
    if let Some(project) = data
        .get("select")
        .and_then(|v| v.get("project"))
        .and_then(|v| v.as_str())
    {
        config.project = project.to_string();
    }
    if let Some(exclude) = data
        .get("select")
        .and_then(|v| v.get("exclude_exported"))
        .and_then(|v| v.as_bool())
    {
        config.exclude_exported = exclude;
    }
    Ok(config)
}

/// 配置里的相对路径按装载资产目录解析；`~` 展开。
fn resolve_in_dir(text: &str, data_dir: &Path) -> PathBuf {
    let expanded = paths::expand_tilde(text);
    if expanded.is_absolute() {
        expanded
    } else {
        data_dir.join(expanded)
    }
}

/// 命令行/环境变量给的路径：`~` 展开，相对路径按当前目录解释。
pub fn resolve_cli_path(text: &str) -> PathBuf {
    paths::expand_tilde(text)
}

impl Config {
    /// 按 `--out > QTCLOUD_PI_OUT > 配置 output.root > 报错` 定导出目录。
    pub fn resolve_output_root(&self, override_dir: Option<&str>) -> Result<PathBuf, String> {
        if let Some(dir) = override_dir.filter(|s| !s.trim().is_empty()) {
            return Ok(resolve_cli_path(dir));
        }
        if let Ok(env_value) = std::env::var(OUT_ENV) {
            if !env_value.trim().is_empty() {
                return Ok(resolve_cli_path(&env_value));
            }
        }
        if let Some(root) = &self.output_root {
            return Ok(root.clone());
        }
        Err(format!(
            "未指定导出目录：用 --out <目录>，或设 {OUT_ENV}，或在 config.toml 写 output.root。"
        ))
    }

    /// 规则表路径：`--rules` 覆盖 > 配置 `rules.file`。
    pub fn resolve_rules_file(&self, override_path: Option<&Path>) -> PathBuf {
        match override_path {
            Some(path) => paths::expand_tilde(&path.to_string_lossy()),
            None => self.rules_file.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(dir: &Path, name: &str, body: &str) -> PathBuf {
        let path = dir.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, body).unwrap();
        path
    }

    #[test]
    fn test_missing_config_uses_defaults() {
        let d = tempfile::tempdir().unwrap();
        let cfg = load_config_from(&d.path().join("config.toml"), d.path()).unwrap();
        assert!(cfg.output_root.is_none());
        assert_eq!(cfg.rules_file, d.path().join("rules").join("secrets.toml"));
        assert_eq!(cfg.project, "");
        assert!(cfg.exclude_exported);
    }

    #[test]
    fn test_reads_output_rules_and_select() {
        let d = tempfile::tempdir().unwrap();
        let path = write(
            d.path(),
            "config.toml",
            r#"
[output]
root = "archive/pi"

[rules]
file = "rules/custom.toml"

[select]
project = "alpha"
exclude_exported = false
"#,
        );
        let cfg = load_config_from(&path, d.path()).unwrap();
        assert_eq!(cfg.output_root, Some(d.path().join("archive").join("pi")));
        assert_eq!(cfg.rules_file, d.path().join("rules").join("custom.toml"));
        assert_eq!(cfg.project, "alpha");
        assert!(!cfg.exclude_exported);
    }

    #[test]
    fn test_output_root_override_beats_env_and_config() {
        let d = tempfile::tempdir().unwrap();
        let cfg = Config {
            output_root: Some(PathBuf::from("/conf/root")),
            rules_file: d.path().join("rules.toml"),
            project: String::new(),
            exclude_exported: true,
        };
        assert_eq!(
            cfg.resolve_output_root(Some("/cli/out")).unwrap(),
            PathBuf::from("/cli/out")
        );
    }

    #[test]
    fn test_output_root_missing_is_error() {
        let cfg = Config {
            output_root: None,
            rules_file: PathBuf::from("/rules.toml"),
            project: String::new(),
            exclude_exported: true,
        };
        // 清除可能的外部环境干扰后应报错
        let saved = std::env::var(OUT_ENV).ok();
        std::env::remove_var(OUT_ENV);
        let result = cfg.resolve_output_root(None);
        if let Some(v) = saved {
            std::env::set_var(OUT_ENV, v);
        }
        assert!(result.is_err());
    }

    #[test]
    fn test_rules_override() {
        let cfg = Config {
            output_root: None,
            rules_file: PathBuf::from("/default/rules.toml"),
            project: String::new(),
            exclude_exported: true,
        };
        assert_eq!(
            cfg.resolve_rules_file(Some(Path::new("/custom/rules.toml"))),
            PathBuf::from("/custom/rules.toml")
        );
        assert_eq!(
            cfg.resolve_rules_file(None),
            PathBuf::from("/default/rules.toml")
        );
    }
}
