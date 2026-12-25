//! 把「该记什么、不该记什么」的判据写进 pi-hermes-memory 的自动写入提示词。
//!
//! pi 的记忆有四条自动写入路径（后台复盘、纠正即时入库、压缩前 flush、退出前 flush），
//! 提示词是包内常量，没有配置口子。升级 npm 包会把 `constants.ts` 覆盖回去，
//! 所以判据写在这里，升级后重跑一次 `policy apply`。
//!
//! 命令：
//! - `policy apply`：注入/替换判据块（幂等）
//! - `policy check`：只核对，不写（4/4 已就位则退出 0）
//!
//! 退出码：0 = 已就位；1 = 未就位；2 = 找不到包或读写失败。

use std::fs;
use std::path::{Path, PathBuf};

use regex::{Captures, Regex};

use crate::paths;

pub const BEGIN: &str = "[record-policy:begin]";
pub const END: &str = "[record-policy:end]";

/// 判据块正文（逐字对齐 `apply-memory-policy.py` 的 POLICY，不改写措辞）。
pub const POLICY: &str = r#"[record-policy:begin]
What to save — and what not to. This overrides the general guidance above.
DO NOT SAVE, even when it looks useful: (1) anything a repository already holds as its source of truth — conventions, directory layouts, field and type tables, CLI usage, release steps, API shapes; the repo, its AGENTS.md, its docs/ and its .agents/skills are canonical, so at most save one pointer line naming the exact file; (2) status snapshots — version numbers, counts, dates, "already created / migrated / committed / deployed", in-progress state; (3) narration of what this session did; (4) a second wording of an entry that already exists.
DO SAVE: (1) judgments with no repo home that must still hold later (user-stated rules, definitions, naming decisions), including the user's corrections; (2) entries the user explicitly asked to record.
PITFALLS DO NOT ACCUMULATE HERE: check the public gallery (quanttide-devops/docs/gallery, one file per DevOps stage, read-only for the AI) first; a pitfall that is not there yet gets reported in the reply text so the user decides whether it enters the gallery — do not pile it into the failures store.
HOW: one assertion per entry, state its condition, no argumentation; search the store with memory_search for the key noun before any add and use replace when a close entry exists; never keep two entries about the same thing.
[record-policy:end]"#;

/// 要打补丁的四个自动写入提示词常量。
pub const TARGETS: [&str; 4] = [
    "DIRECT_REVIEW_SYSTEM_PROMPT",
    "COMBINED_REVIEW_PROMPT",
    "DIRECT_CORRECTION_SYSTEM_PROMPT",
    "CORRECTION_SAVE_PROMPT",
];

const CANDIDATE_ROOTS: [&str; 2] = [
    "~/.pi/agent/npm/node_modules/pi-hermes-memory/src/constants.ts",
    "~/.pi/agent/git/**/pi-hermes-memory/src/constants.ts",
];

/// 在给定主目录下找 pi-hermes-memory 的 `constants.ts`。
pub fn find_constants_in(home: &Path) -> Option<PathBuf> {
    let home_text = home.to_string_lossy();
    for raw in CANDIDATE_ROOTS {
        let pattern = match raw.strip_prefix("~/") {
            Some(rest) => format!("{}/{}", home_text, rest),
            None => raw.to_string(),
        };
        if let Ok(paths) = glob::glob(&pattern) {
            let mut matches: Vec<PathBuf> = paths.filter_map(|p| p.ok()).collect();
            matches.sort();
            for path in matches {
                if path.is_file() {
                    return Some(path);
                }
            }
        }
    }
    None
}

fn find_constants() -> Option<PathBuf> {
    find_constants_in(&paths::home())
}

/// 给单个提示词常量打补丁：已有判据块则替换块内容，否则在声明后插入。返回（新文本, 是否改动）。
pub fn patch(text: &str, name: &str) -> (String, bool) {
    let decl_pattern = format!("export const {} = `", regex::escape(name));
    let decl = match Regex::new(&decl_pattern) {
        Ok(re) => re,
        Err(_) => return (text.to_string(), false),
    };
    let m = match decl.find(text) {
        Some(m) => m,
        None => return (text.to_string(), false),
    };
    let after = m.end();
    // 只在声明之后、下一个常量之前找块，避免跨常量误改。
    let tail = match text[after..].find("\nexport const ") {
        Some(rel) => after + rel,
        None => text.len(),
    };
    let segment = &text[after..tail];
    if segment.contains(BEGIN) {
        let block_pattern = format!("(?s){}.*?{}", regex::escape(BEGIN), regex::escape(END));
        let block_re = Regex::new(&block_pattern).expect("判据块正则恒定可编译");
        let replaced = block_re
            .replace(segment, |_: &Captures| POLICY.to_string())
            .into_owned();
        let did = replaced != segment;
        let mut out = String::with_capacity(text.len());
        out.push_str(&text[..after]);
        out.push_str(&replaced);
        out.push_str(&text[tail..]);
        return (out, did);
    }
    let new_segment = format!("\n\n{POLICY}{segment}");
    let mut out = String::with_capacity(text.len() + POLICY.len());
    out.push_str(&text[..after]);
    out.push_str(&new_segment);
    out.push_str(&text[tail..]);
    (out, true)
}

/// 对全部目标常量依次打补丁，返回（新文本, 本次改动的常量名）。
pub fn patch_all(text: &str) -> (String, Vec<String>) {
    let mut current = text.to_string();
    let mut changed = Vec::new();
    for name in TARGETS {
        let (next, did) = patch(&current, name);
        current = next;
        if did {
            changed.push(name.to_string());
        }
    }
    (current, changed)
}

/// 数文本里的判据块个数。
pub fn count_blocks(text: &str) -> usize {
    text.matches(BEGIN).count()
}

/// 跑 `policy check`：只核对，不写。返回退出码（0 已就位 / 1 缺失 / 2 找不到包）。
pub fn run_check() -> i32 {
    let path = match find_constants() {
        Some(path) => path,
        None => {
            eprintln!("找不到 pi-hermes-memory 的 constants.ts");
            return 2;
        }
    };
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) => {
            eprintln!("读不了 {}：{e}", path.display());
            return 2;
        }
    };
    let blocks = count_blocks(&text);
    let ok = blocks == TARGETS.len();
    println!(
        "{}: 判据块 {}/{} {}",
        path.display(),
        blocks,
        TARGETS.len(),
        if ok { "已就位" } else { "缺失" }
    );
    if ok {
        0
    } else {
        1
    }
}

/// 跑 `policy apply`：注入/替换判据块。返回退出码（0 已就位 / 1 未就位 / 2 找不到包）。
pub fn run_apply() -> i32 {
    let path = match find_constants() {
        Some(path) => path,
        None => {
            eprintln!("找不到 pi-hermes-memory 的 constants.ts");
            return 2;
        }
    };
    let original = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) => {
            eprintln!("读不了 {}：{e}", path.display());
            return 2;
        }
    };
    let (patched, changed) = patch_all(&original);
    if !changed.is_empty() {
        if let Err(e) = fs::write(&path, patched.as_bytes()) {
            eprintln!("写不了 {}：{e}", path.display());
            return 2;
        }
    }
    let final_text = if changed.is_empty() {
        original
    } else {
        fs::read_to_string(&path).unwrap_or(patched)
    };
    let blocks = count_blocks(&final_text);
    let changed_repr = if changed.is_empty() {
        "无（已是最新）".to_string()
    } else {
        format!(
            "[{}]",
            changed
                .iter()
                .map(|name| format!("'{name}'"))
                .collect::<Vec<_>>()
                .join(", ")
        )
    };
    println!(
        "{}: 判据块 {}/{}，本次改动 {}",
        path.display(),
        blocks,
        TARGETS.len(),
        changed_repr
    );
    if blocks == TARGETS.len() {
        0
    } else {
        1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_constants() -> String {
        let mut text = String::new();
        for name in TARGETS {
            text.push_str(&format!(
                "export const {name} = `\nsome prompt text\n`;\n\n"
            ));
        }
        text
    }

    #[test]
    fn test_patch_all_inserts_four_blocks() {
        let original = sample_constants();
        assert_eq!(count_blocks(&original), 0);
        let (patched, changed) = patch_all(&original);
        assert_eq!(changed.len(), 4);
        assert_eq!(count_blocks(&patched), 4);
        assert!(patched.contains(POLICY));
    }

    #[test]
    fn test_patch_all_is_idempotent() {
        let (first, changed_first) = patch_all(&sample_constants());
        assert_eq!(changed_first.len(), 4);
        let (second, changed_second) = patch_all(&first);
        assert!(changed_second.is_empty());
        assert_eq!(first, second);
        assert_eq!(count_blocks(&second), 4);
    }

    #[test]
    fn test_patch_only_target_segment() {
        let original = sample_constants();
        let (patched, changed) = patch_all(&original);
        assert_eq!(changed.len(), 4);
        // 每个常量仍各自只有一个判据块，且原有提示词保留
        for name in TARGETS {
            let start = patched
                .find(&format!("export const {name} = `"))
                .expect("声明存在");
            let next = patched[start + 1..]
                .find("\nexport const ")
                .map(|i| start + 1 + i)
                .unwrap_or(patched.len());
            let segment = &patched[start..next];
            assert_eq!(segment.matches(BEGIN).count(), 1, "{name}");
            assert!(segment.contains("some prompt text"), "{name}");
        }
    }

    #[test]
    fn test_patch_replaces_existing_block_content() {
        let mut text = sample_constants();
        text = text.replace(
            "some prompt text",
            "[record-policy:begin]\nOLD\n[record-policy:end]\nkeep",
        );
        let (patched, changed) = patch_all(&text);
        assert_eq!(changed.len(), 4);
        assert!(patched.contains(POLICY));
        assert!(!patched.contains("\nOLD\n"));
        assert_eq!(count_blocks(&patched), 4);
    }

    #[test]
    fn test_find_constants_in_finds_npm_and_git() {
        let d = tempfile::tempdir().unwrap();
        let npm = d
            .path()
            .join(".pi/agent/npm/node_modules/pi-hermes-memory/src/constants.ts");
        fs::create_dir_all(npm.parent().unwrap()).unwrap();
        fs::write(&npm, "export const X = `x`;").unwrap();
        assert_eq!(find_constants_in(d.path()), Some(npm));

        let g = tempfile::tempdir().unwrap();
        let git = g
            .path()
            .join(".pi/agent/git/somehash/pi-hermes-memory/src/constants.ts");
        fs::create_dir_all(git.parent().unwrap()).unwrap();
        fs::write(&git, "export const X = `x`;").unwrap();
        assert_eq!(find_constants_in(g.path()), Some(git));
    }

    #[test]
    fn test_find_constants_in_missing_returns_none() {
        let d = tempfile::tempdir().unwrap();
        assert!(find_constants_in(d.path()).is_none());
    }
}
