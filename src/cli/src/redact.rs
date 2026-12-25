//! 密钥脱敏规则引擎：读规则表 -> 扫描文本 -> 替换密钥 -> 报出命中。
//!
//! 规则是数据（TOML 的 `[[rule]]` 数组），引擎是代码。代码里不写死任何密钥形态；
//! 命中报告不出现密钥原文（只给字符数）。
//!
//! 规则表沿用 pi 侧 `secrets.toml`，其中的 Python 正则含固定长度的环视
//! （`(?<!X)` / `(?!X)`）。Rust `regex` 不支持环视，这里在装载时把它们拆成
//! 「无环视的主体正则 + 单字符左/右守卫」，匹配时手工核对前后一个字符，
//! 语义与 Python 等价（守卫都是单字符类）。

use std::fs;
use std::path::{Path, PathBuf};

use clap::Args;
use regex::Regex;

use crate::config;
use crate::paths;

pub const REDACT_PREFIX: &str = "[REDACTED:";

/// 一条脱敏规则（含装载时编好的正则）。
pub struct Rule {
    pub id: String,
    pub description: String,
    pub pattern: String,
    pub replacement: String,
    pub skip_inline_code: bool,
    pub benign_if: String,
    compiled: GuardedRegex,
    benign: Option<Regex>,
}

impl std::fmt::Debug for Rule {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Rule")
            .field("id", &self.id)
            .field("pattern", &self.pattern)
            .finish()
    }
}

/// 去掉环视后的主体正则 + 左右守卫（单字符类）。
struct GuardedRegex {
    re: Regex,
    left_guard: Option<Regex>,
    right_guard: Option<Regex>,
}

impl Rule {
    /// 编译一条规则；正则（主体或守卫）不合法时返回错误。
    pub fn compile(
        id: &str,
        description: &str,
        pattern: &str,
        replacement: &str,
        skip_inline_code: bool,
        benign_if: &str,
    ) -> Result<Rule, String> {
        let (left, right, rest) = strip_guards(pattern);
        let re = Regex::new(&rest).map_err(|e| e.to_string())?;
        let left_guard = match left {
            Some(class) => Some(Regex::new(&class).map_err(|e| e.to_string())?),
            None => None,
        };
        let right_guard = match right {
            Some(class) => Some(Regex::new(&class).map_err(|e| e.to_string())?),
            None => None,
        };
        let benign = if benign_if.is_empty() {
            None
        } else {
            Some(Regex::new(benign_if).map_err(|e| e.to_string())?)
        };
        Ok(Rule {
            id: id.to_string(),
            description: description.to_string(),
            pattern: pattern.to_string(),
            replacement: replacement.to_string(),
            skip_inline_code,
            benign_if: benign_if.to_string(),
            compiled: GuardedRegex {
                re,
                left_guard,
                right_guard,
            },
            benign,
        })
    }
}

/// 拆分规则模式首尾的固定长度环视。返回（左守卫类, 右守卫类, 主体模式）。
fn strip_guards(pattern: &str) -> (Option<String>, Option<String>, String) {
    let mut rest = pattern;
    let mut left = None;
    if let Some(after) = rest.strip_prefix("(?<!") {
        if let Some(rel) = after.find(')') {
            left = Some(after[..rel].to_string());
            rest = &after[rel + 1..];
        }
    }
    let mut right = None;
    if rest.ends_with(')') {
        if let Some(idx) = rest.rfind("(?!") {
            let inner = &rest[idx + 3..rest.len() - 1];
            right = Some(inner.to_string());
            rest = &rest[..idx];
        }
    }
    (left, right, rest.to_string())
}

/// 一次命中。刻意只记字符数，不记密钥原文。
#[derive(Debug, Clone)]
pub struct Hit {
    pub rule_id: String,
    pub path: String,
    pub line: usize,
    pub chars: usize,
}

/// 一次匹配的位置与捕获组（group 0 是整段命中）。
struct FoundMatch {
    start: usize,
    end: usize,
    groups: Vec<String>,
}

fn next_boundary(text: &str, idx: usize) -> usize {
    text[idx..]
        .chars()
        .next()
        .map(|c| idx + c.len_utf8())
        .unwrap_or(text.len() + 1)
}

fn left_guard_fails(text: &str, start: usize, guard: &Regex) -> bool {
    match text[..start].chars().next_back() {
        Some(c) => {
            let mut buf = [0u8; 4];
            guard.is_match(c.encode_utf8(&mut buf))
        }
        None => false,
    }
}

fn right_guard_fails(text: &str, end: usize, guard: &Regex) -> bool {
    match text[end..].chars().next() {
        Some(c) => {
            let mut buf = [0u8; 4];
            guard.is_match(c.encode_utf8(&mut buf))
        }
        None => false,
    }
}

/// 在文本里找出所有通过环视守卫的匹配（保持左到右不重叠）。
fn find_all(guarded: &GuardedRegex, text: &str) -> Vec<FoundMatch> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    let len = text.len();
    while pos <= len {
        let caps = match guarded.re.captures_at(text, pos) {
            Some(caps) => caps,
            None => break,
        };
        let m = caps.get(0).expect("group 0 总存在");
        let start = m.start();
        let end = m.end();
        let blocked = guarded
            .left_guard
            .as_ref()
            .is_some_and(|g| left_guard_fails(text, start, g))
            || guarded
                .right_guard
                .as_ref()
                .is_some_and(|g| right_guard_fails(text, end, g));
        if blocked {
            pos = next_boundary(text, start);
            continue;
        }
        let mut groups = Vec::with_capacity(caps.len());
        for i in 0..caps.len() {
            groups.push(
                caps.get(i)
                    .map(|g| g.as_str().to_string())
                    .unwrap_or_default(),
            );
        }
        out.push(FoundMatch { start, end, groups });
        pos = if end > start {
            end
        } else {
            next_boundary(text, start)
        };
    }
    out
}

fn line_of(text: &str, offset: usize) -> usize {
    text[..offset].matches('\n').count() + 1
}

fn in_inline_code(text: &str, offset: usize) -> bool {
    let line_start = text[..offset].rfind('\n').map(|i| i + 1).unwrap_or(0);
    let line_end = text[offset..]
        .find('\n')
        .map(|i| offset + i)
        .unwrap_or(text.len());
    let line = &text[line_start..line_end];
    if line.trim_start().starts_with("```") {
        return false;
    }
    let rel = offset - line_start;
    line[..rel].matches('`').count() % 2 == 1
}

fn skip_match(rule: &Rule, text: &str, found: &FoundMatch) -> bool {
    if rule.skip_inline_code && in_inline_code(text, found.start) {
        return true;
    }
    if let Some(benign) = &rule.benign {
        let matched = found.groups.first().map(String::as_str).unwrap_or("");
        if benign.is_match(matched) {
            return true;
        }
    }
    false
}

/// 展开 Python `re.sub` 风格的替换串（`\1` / `\g<1>` / `\\` / `\n` 等）。
fn expand_replacement(replacement: &str, groups: &[String]) -> String {
    let chars: Vec<char> = replacement.chars().collect();
    let mut out = String::new();
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' && i + 1 < chars.len() {
            let next = chars[i + 1];
            if next.is_ascii_digit() && next != '0' {
                let idx = next.to_digit(10).unwrap() as usize;
                if let Some(g) = groups.get(idx) {
                    out.push_str(g);
                }
                i += 2;
                continue;
            }
            if next == 'g' && i + 2 < chars.len() && chars[i + 2] == '<' {
                if let Some(rel) = chars[i + 3..].iter().position(|&ch| ch == '>') {
                    let end = i + 3 + rel;
                    let name: String = chars[i + 3..end].iter().collect();
                    if let Ok(idx) = name.parse::<usize>() {
                        if let Some(g) = groups.get(idx) {
                            out.push_str(g);
                        }
                    }
                    i = end + 1;
                    continue;
                }
            }
            match next {
                '\\' => {
                    out.push('\\');
                    i += 2;
                }
                'n' => {
                    out.push('\n');
                    i += 2;
                }
                't' => {
                    out.push('\t');
                    i += 2;
                }
                'r' => {
                    out.push('\r');
                    i += 2;
                }
                _ => {
                    out.push('\\');
                    out.push(next);
                    i += 2;
                }
            }
            continue;
        }
        out.push(c);
        i += 1;
    }
    out
}

fn sort_hits(hits: &mut [Hit]) {
    hits.sort_by(|a, b| a.line.cmp(&b.line).then_with(|| a.rule_id.cmp(&b.rule_id)));
}

/// 替换密钥，返回（新文本, 命中）。规则按顺序套，后一条看到前一条替换后的文本。
pub fn redact_text(text: &str, rules: &[Rule], path: &str) -> (String, Vec<Hit>) {
    let mut current = text.to_string();
    let mut hits: Vec<Hit> = Vec::new();
    for rule in rules {
        let found = find_all(&rule.compiled, &current);
        if found.is_empty() {
            continue;
        }
        let mut pieces = String::with_capacity(current.len());
        let mut cursor = 0usize;
        for fm in &found {
            pieces.push_str(&current[cursor..fm.start]);
            let matched = fm.groups.first().map(String::as_str).unwrap_or("");
            if skip_match(rule, &current, fm) {
                pieces.push_str(matched);
            } else {
                pieces.push_str(&expand_replacement(&rule.replacement, &fm.groups));
                hits.push(Hit {
                    rule_id: rule.id.clone(),
                    path: path.to_string(),
                    line: line_of(&current, fm.start),
                    chars: matched.chars().count(),
                });
            }
            cursor = fm.end;
        }
        pieces.push_str(&current[cursor..]);
        current = pieces;
    }
    sort_hits(&mut hits);
    (current, hits)
}

/// 只扫不换。
pub fn scan_text(text: &str, rules: &[Rule], path: &str) -> Vec<Hit> {
    let mut hits: Vec<Hit> = Vec::new();
    for rule in rules {
        for fm in find_all(&rule.compiled, text) {
            if skip_match(rule, text, &fm) {
                continue;
            }
            let matched = fm.groups.first().map(String::as_str).unwrap_or("");
            hits.push(Hit {
                rule_id: rule.id.clone(),
                path: path.to_string(),
                line: line_of(text, fm.start),
                chars: matched.chars().count(),
            });
        }
    }
    sort_hits(&mut hits);
    hits
}

/// 读规则表。缺字段、正则编译不过、没有规则，都在装载时就报错。
pub fn load_rules(path: &Path) -> Result<Vec<Rule>, String> {
    let text =
        fs::read_to_string(path).map_err(|e| format!("读不了规则表 {}：{e}", path.display()))?;
    let data: toml::Value =
        toml::from_str(&text).map_err(|e| format!("{} 解析失败：{e}", path.display()))?;
    let items = data
        .get("rule")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    if items.is_empty() {
        return Err(format!("{} 里没有规则，脱敏等于没做", path.display()));
    }
    let mut rules = Vec::with_capacity(items.len());
    for (i, item) in items.iter().enumerate() {
        let index = i + 1;
        let table = item
            .as_table()
            .ok_or_else(|| format!("{} 第 {index} 条规则格式有误", path.display()))?;
        let id = table
            .get("id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| format!("{} 第 {index} 条规则缺字段：id", path.display()))?
            .to_string();
        let pattern = table
            .get("pattern")
            .and_then(|v| v.as_str())
            .ok_or_else(|| format!("{} 第 {index} 条规则缺字段：pattern", path.display()))?
            .to_string();
        let description = table
            .get("description")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let replacement = table
            .get("replacement")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("{REDACT_PREFIX}{id}]"));
        let skip_inline_code = table
            .get("skip_inline_code")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let benign_if = table
            .get("benign_if")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let rule = Rule::compile(
            &id,
            &description,
            &pattern,
            &replacement,
            skip_inline_code,
            &benign_if,
        )
        .map_err(|e| format!("{} 第 {index} 条规则（{id}）正则有误：{e}", path.display()))?;
        rules.push(rule);
    }
    Ok(rules)
}

/// 只读扫描一个文件。
pub fn scan_file(path: &Path, rules: &[Rule]) -> Result<Vec<Hit>, String> {
    let bytes = fs::read(path).map_err(|e| format!("读不了 {}：{e}", path.display()))?;
    let text = String::from_utf8_lossy(&bytes);
    Ok(scan_text(&text, rules, &path.display().to_string()))
}

/// 就地脱敏一个文本文件；替换后仍被命中则拒绝写盘。
pub enum RedactError {
    Io(String),
    Residual(Vec<Hit>),
}

pub fn redact_file(path: &Path, rules: &[Rule]) -> Result<Vec<Hit>, RedactError> {
    let text = fs::read_to_string(path)
        .map_err(|e| RedactError::Io(format!("读不了 {}：{e}", path.display())))?;
    let label = path.display().to_string();
    let (redacted, hits) = redact_text(&text, rules, &label);
    let residual = scan_text(&redacted, rules, &label);
    if !residual.is_empty() {
        return Err(RedactError::Residual(residual));
    }
    if redacted != text {
        fs::write(path, redacted.as_bytes())
            .map_err(|e| RedactError::Io(format!("写不了 {}：{e}", path.display())))?;
    }
    Ok(hits)
}

fn collect_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let file_type = match entry.file_type() {
            Ok(ft) => ft,
            Err(_) => continue,
        };
        if file_type.is_dir() {
            collect_files(&path, out);
        } else if path.is_file() {
            out.push(path);
        }
    }
}

/// 递归扫目录下的文件（跳过隐藏文件；`pattern` 按文件名通配）。
pub fn scan_tree(root: &Path, rules: &[Rule], pattern: &str) -> Result<Vec<Hit>, String> {
    let pat = glob::Pattern::new(pattern).map_err(|e| format!("通配式有误：{e}"))?;
    if root.is_file() {
        return scan_file(root, rules);
    }
    let mut files: Vec<PathBuf> = Vec::new();
    collect_files(root, &mut files);
    files.sort();
    let mut hits: Vec<Hit> = Vec::new();
    for path in files {
        let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("");
        if name.starts_with('.') {
            continue;
        }
        if !pat.matches(name) {
            continue;
        }
        hits.extend(scan_file(&path, rules)?);
    }
    Ok(hits)
}

// ---------------------------------------------------------------------------
// 命令行：`qtcloud-pi session check`
// ---------------------------------------------------------------------------

/// `qtcloud-pi session check`
#[derive(Args, Debug)]
pub struct CheckArgs {
    /// 要扫的目录或文件（缺省扫描配置里的导出目录）
    #[arg(value_name = "PATH")]
    pub paths: Vec<PathBuf>,
    /// 规则表路径（缺省装载资产里的 rules/secrets.toml）
    #[arg(long)]
    pub rules: Option<PathBuf>,
    /// 文件名通配（缺省全部）
    #[arg(long, default_value = "*")]
    pub pattern: String,
}

/// 跑 `session check`，返回退出码（0 无命中 / 1 有命中 / 2 配置或规则表错误）。
pub fn run_check(args: &CheckArgs) -> i32 {
    let cfg = match config::load_config() {
        Ok(cfg) => cfg,
        Err(e) => {
            eprintln!("{e}");
            return 2;
        }
    };
    let rules_file = cfg.resolve_rules_file(args.rules.as_deref());
    let rules = match load_rules(&rules_file) {
        Ok(rules) => rules,
        Err(e) => {
            eprintln!("{e}");
            return 2;
        }
    };
    let targets: Vec<PathBuf> = if args.paths.is_empty() {
        match cfg.resolve_output_root(None) {
            Ok(dir) => vec![dir],
            Err(e) => {
                eprintln!("{e}");
                return 2;
            }
        }
    } else {
        args.paths
            .iter()
            .map(|p| paths::expand_tilde(&p.to_string_lossy()))
            .collect()
    };
    let mut hits: Vec<Hit> = Vec::new();
    for target in &targets {
        if !target.exists() {
            println!("{} 不存在，跳过。", target.display());
            continue;
        }
        match scan_tree(target, &rules, &args.pattern) {
            Ok(mut found) => hits.append(&mut found),
            Err(e) => {
                eprintln!("{e}");
                return 1;
            }
        }
    }
    if hits.is_empty() {
        println!(
            "复扫 {} 处，命中 0（规则 {} 条，来自 {}）",
            targets.len(),
            rules.len(),
            rules_file.display()
        );
        return 0;
    }
    println!("复扫 {} 处，命中 {}：", targets.len(), hits.len());
    for hit in &hits {
        println!(
            "  {}:{} {}（{} 字符）",
            hit.path, hit.line, hit.rule_id, hit.chars
        );
    }
    println!("命中先查是不是假阳性，别急着改规则——改规则要有一次真实误报作依据。");
    1
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shipped_rules() -> Vec<Rule> {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("data")
            .join("rules")
            .join("secrets.toml");
        load_rules(&path).unwrap()
    }

    fn fake_key() -> String {
        format!("sk-{}", "a1b2c3d4".repeat(4))
    }

    #[test]
    fn test_every_rule_hits_its_own_shape() {
        let rules = shipped_rules();
        let samples = [
            ("api_key", fake_key()),
            ("github_token", format!("ghp_{}", "A1b2C3d4".repeat(5))),
            ("aws_access_key", format!("AKIA{}1X3Z", "Q7RT2N4M6P8S")),
            ("slack_token", format!("xoxb-{}", "1234567890-abcdefghij")),
            (
                "private_key",
                "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----"
                    .to_string(),
            ),
            (
                "bearer",
                format!("Bearer {}", "eyJhbGciOiJIUzI1NiJ9.payload.sig"),
            ),
            ("credentials", format!("api_key={}", "Zx9".repeat(8))),
            (
                "url_credentials",
                "https://alice:hunter2xyz@example.com/path".to_string(),
            ),
        ];
        for rule in &rules {
            let sample = samples
                .iter()
                .find(|(id, _)| *id == rule.id)
                .map(|(_, s)| s)
                .unwrap_or_else(|| panic!("缺样例：{}", rule.id));
            let hits = scan_text(sample, &rules, "");
            assert!(
                hits.iter().any(|h| h.rule_id == rule.id),
                "规则 {} 没命中自己的形态",
                rule.id
            );
        }
    }

    #[test]
    fn test_false_positive_filename_sk_is_not_secret() {
        let rules = shipped_rules();
        let text = "见 delegate-task-concurrency-diagnosis.md 与 task-concurrency-diagnosis 两处。";
        assert!(scan_text(text, &rules, "").is_empty());
    }

    #[test]
    fn test_redacted_text_rescans_to_zero() {
        let rules = shipped_rules();
        let text = format!(
            "key={}\nAuthorization: Bearer abcdef1234567890xyz\n",
            fake_key()
        );
        let (redacted, hits) = redact_text(&text, &rules, "");
        assert!(!hits.is_empty());
        assert!(scan_text(&redacted, &rules, "").is_empty());
        assert!(redacted.contains("[REDACTED:api_key]"));
        assert!(!redacted.contains(&fake_key()));
    }

    #[test]
    fn test_hit_does_not_leak_original() {
        let rules = shipped_rules();
        let secret = fake_key();
        let (_, hits) = redact_text(&format!(" token: {secret}"), &rules, "");
        for hit in &hits {
            let repr = format!("{hit:?}");
            assert!(!repr.contains(&secret));
            assert!(hit.chars > 0);
        }
    }

    #[test]
    fn test_private_key_whole_block() {
        let rules = shipped_rules();
        let body = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n-----END OPENSSH PRIVATE KEY-----";
        let (redacted, _) = redact_text(body, &rules, "");
        assert_eq!(redacted.trim(), "[REDACTED:private_key]");
    }

    #[test]
    fn test_url_credentials_only_userinfo() {
        let rules = shipped_rules();
        let (redacted, _) = redact_text("连接 postgres://u:p4ssw0rd@db.local:5432/x", &rules, "");
        assert_eq!(
            redacted,
            "连接 postgres://[REDACTED:url_credentials]@db.local:5432/x"
        );
    }

    #[test]
    fn test_inline_code_examples_are_not_secrets() {
        let rules = shipped_rules();
        let text = "把示例 `sk-concurrency-diagnosis` 与 `scheme://user:pass@host` 写进文档即可。\n规则表里 `api_key=aaaaaaaaaaaaaaaaaaaa` 也只是举例。\n";
        assert!(scan_text(text, &rules, "").is_empty());
    }

    #[test]
    fn test_fenced_code_block_real_secret_still_caught() {
        let rules = shipped_rules();
        let text = format!("```\nOPENAI_API_KEY={}\n```\n", fake_key());
        let hits = scan_text(&text, &rules, "");
        let ids: Vec<&str> = hits.iter().map(|h| h.rule_id.as_str()).collect();
        assert_eq!(ids, vec!["api_key"]);
    }

    #[test]
    fn test_plain_assignment_caught() {
        let rules = shipped_rules();
        let text = format!("OPENAI_API_KEY={}\n", fake_key());
        assert!(!scan_text(&text, &rules, "").is_empty());
    }

    #[test]
    fn test_all_lowercase_word_is_benign() {
        let rules = shipped_rules();
        let text = "the match \"sk-concurrency-diagnosis\" 是文件名片段，不是密钥。\n";
        assert!(scan_text(text, &rules, "").is_empty());
    }

    #[test]
    fn test_digits_or_mixed_case_caught() {
        let rules = shipped_rules();
        for sample in [
            "sk-proj-A1b2C3d4E5f6G7h8".to_string(),
            fake_key(),
            format!("sk-ant-api03-Xy9Zk2Lm4{}", "Q7".repeat(6)),
        ] {
            assert!(
                !scan_text(&format!("key: {sample}\n"), &rules, "").is_empty(),
                "{sample}"
            );
        }
    }

    #[test]
    fn test_line_number_points_to_hit_line() {
        let rules = shipped_rules();
        let text = format!("第一行\n第二行\n{}\n", fake_key());
        let (_, hits) = redact_text(&text, &rules, "");
        assert_eq!(hits[0].line, 3);
    }

    #[test]
    fn test_bad_rule_table_errors() {
        let d = tempfile::tempdir().unwrap();
        let broken = d.path().join("broken.toml");
        fs::write(&broken, "[[rule]]\nid = \"x\"\npattern = \"([\"\n").unwrap();
        assert!(load_rules(&broken).is_err());
    }

    #[test]
    fn test_empty_rule_table_errors() {
        let d = tempfile::tempdir().unwrap();
        let empty = d.path().join("empty.toml");
        fs::write(&empty, "# 一条规则都没有\n").unwrap();
        assert!(load_rules(&empty).is_err());
    }

    #[test]
    fn test_replacement_product_rehit_is_failure() {
        let loop_rule = Rule::compile(
            "loop",
            "",
            r"\[REDACTED:loop\]",
            "[REDACTED:loop]",
            false,
            "",
        )
        .unwrap();
        let d = tempfile::tempdir().unwrap();
        let target = d.path().join("a.md");
        fs::write(&target, "[REDACTED:loop]\n").unwrap();
        match redact_file(&target, &[loop_rule]) {
            Err(RedactError::Residual(hits)) => assert!(!hits.is_empty()),
            _ => panic!("应报残余命中"),
        }
    }
}
