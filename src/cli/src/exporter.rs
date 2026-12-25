//! 导出与落盘：把候选会话从 `sessions.db` 渲染成 md + jsonl，过规则引擎，落规定目录并记清单。
//!
//! 先在内存里渲染并复扫，脱敏后仍命中就不落盘——未脱敏的原文不落地。
//! pi 没有 `sessions export` 命令，正文自己从 `messages` 表渲染；
//! `messages.content` 是纯文本、`tool_calls` 是 JSON 字符串或 NULL。

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use chrono::{DateTime, FixedOffset, Local, SecondsFormat};
use clap::Args;
use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use serde_json::{json, Map, Value};

use crate::catalog::{self, Candidate};
use crate::config;
use crate::paths::SCHEMA_VERSION;
use crate::redact::{self, Hit, Rule};

pub const MANIFEST_NAME: &str = "manifest.json";
const MD_SUFFIX: &str = ".md";
const JSONL_SUFFIX: &str = ".jsonl";

const MESSAGE_SQL: &str = "SELECT id, role, content, timestamp, tool_calls FROM messages WHERE session_id = ?1 ORDER BY timestamp, id";

/// 一条会话消息（jsonl 一行，也是 md 正文的素材）。
#[derive(Debug, Clone, Serialize)]
pub struct Message {
    pub id: String,
    pub session_id: String,
    pub role: String,
    pub content: String,
    pub timestamp: String,
    pub tool_calls: Option<Value>,
}

/// 一个会话的导出结果。
#[derive(Debug, Clone)]
pub struct Outcome {
    pub session_id: String,
    pub md_file: String,
    pub md_bytes: u64,
    pub jsonl_file: String,
    pub jsonl_bytes: u64,
    pub hits: Vec<(String, usize)>,
    pub journal: Option<String>,
}

impl Outcome {
    pub fn hit_total(&self) -> usize {
        self.hits.iter().map(|(_, count)| *count).sum()
    }
}

/// 导出失败的分类：残余密钥（不落盘）/ 没有消息 / IO。
#[derive(Debug)]
pub enum ExportError {
    Residual(Vec<Hit>),
    Message(String),
    Io(String),
}

fn iso_offset(dt: &DateTime<FixedOffset>) -> String {
    dt.to_rfc3339_opts(SecondsFormat::Secs, false)
}

fn local_iso(dt: &DateTime<FixedOffset>) -> String {
    dt.with_timezone(&Local)
        .to_rfc3339_opts(SecondsFormat::Secs, false)
}

fn local_now_iso() -> String {
    Local::now().to_rfc3339_opts(SecondsFormat::Secs, false)
}

/// 只读取一个会话的消息，按时间升序。
pub fn load_messages(session_id: &str, db_path: &Path) -> Result<Vec<Message>, String> {
    let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("打不开会话库 {}：{e}", db_path.display()))?;
    let mut stmt = conn.prepare(MESSAGE_SQL).map_err(|e| e.to_string())?;
    let mapped = stmt
        .query_map([session_id], |row| {
            let id: String = row.get(0)?;
            let role: String = row.get(1)?;
            let content: Option<String> = row.get(2)?;
            let timestamp: Option<String> = row.get(3)?;
            let tool_calls: Option<String> = row.get(4)?;
            Ok((id, role, content, timestamp, tool_calls))
        })
        .map_err(|e| e.to_string())?;

    let mut messages = Vec::new();
    for row in mapped {
        let (id, role, content, timestamp, tool_calls_raw) = row.map_err(|e| e.to_string())?;
        let tool_calls = match tool_calls_raw {
            Some(raw) if !raw.is_empty() => match serde_json::from_str::<Value>(&raw) {
                Ok(value) => Some(value),
                Err(_) => Some(Value::String(raw)),
            },
            _ => None,
        };
        messages.push(Message {
            id,
            session_id: session_id.to_string(),
            role,
            content: content.unwrap_or_default(),
            timestamp: timestamp.unwrap_or_default(),
            tool_calls,
        });
    }
    Ok(messages)
}

fn is_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0).unwrap_or(true),
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
    }
}

/// 把会话渲染成 md：YAML frontmatter 记会话事实与归档口径，正文按消息顺序全量保留。
pub fn render_markdown(
    candidate: &Candidate,
    messages: &[Message],
    journal: Option<&str>,
    rule_count: usize,
    hit_total: usize,
) -> String {
    let mut lines: Vec<String> = Vec::new();
    lines.push("---".to_string());
    lines.push(format!("session: {}", candidate.id));
    lines.push(format!("project: {}", candidate.project));
    lines.push(format!("cwd: {}", candidate.cwd));
    lines.push(format!("started_at: {}", iso_offset(&candidate.started_at)));
    if let Some(ended) = &candidate.ended_at {
        lines.push(format!("ended_at: {}", iso_offset(ended)));
    }
    lines.push(format!("message_count: {}", messages.len()));
    if let Some(j) = journal {
        lines.push(format!("journal: \"{j}\""));
    }
    lines.push(format!(
        "redaction: \"{rule_count} 条规则，命中 {hit_total}\""
    ));
    lines.push("---".to_string());
    lines.push(String::new());
    lines.push(format!(
        "# {} · {} · {}",
        candidate.project,
        candidate.local_date().format("%Y-%m-%d"),
        candidate.id
    ));
    lines.push(String::new());
    lines.push(format!(
        "工作目录 `{}`，共 {} 条消息。正文与工具输出不折叠。",
        candidate.cwd,
        messages.len()
    ));
    lines.push(String::new());
    for (index, message) in messages.iter().enumerate() {
        lines.push(format!(
            "## {}. {} · {}",
            index + 1,
            message.role,
            message.timestamp
        ));
        lines.push(String::new());
        lines.push(message.content.trim_end().to_string());
        lines.push(String::new());
        if let Some(calls) = &message.tool_calls {
            if is_truthy(calls) {
                lines.push("### 工具调用".to_string());
                lines.push(String::new());
                lines.push("```json".to_string());
                lines.push(serde_json::to_string_pretty(calls).unwrap_or_default());
                lines.push("```".to_string());
                lines.push(String::new());
            }
        }
    }
    let joined = lines.join("\n");
    format!("{}\n", joined.trim_end())
}

/// 把字符串序列化成 Python `json.dumps(..., ensure_ascii=False)` 的形态。
fn py_json_string(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string())
}

/// 按 Python `json.dumps` 默认分隔符（`, ` / `: `）序列化一个 JSON 值。
fn py_json(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => py_json_string(s),
        Value::Array(items) => {
            let inner: Vec<String> = items.iter().map(py_json).collect();
            format!("[{}]", inner.join(", "))
        }
        Value::Object(map) => {
            let inner: Vec<String> = map
                .iter()
                .map(|(key, val)| format!("{}: {}", py_json_string(key), py_json(val)))
                .collect();
            format!("{{{}}}", inner.join(", "))
        }
    }
}

fn message_to_json(message: &Message) -> String {
    let tool_calls = match &message.tool_calls {
        Some(value) => py_json(value),
        None => "null".to_string(),
    };
    let parts = [
        format!("\"id\": {}", py_json_string(&message.id)),
        format!("\"session_id\": {}", py_json_string(&message.session_id)),
        format!("\"role\": {}", py_json_string(&message.role)),
        format!("\"content\": {}", py_json_string(&message.content)),
        format!("\"timestamp\": {}", py_json_string(&message.timestamp)),
        format!("\"tool_calls\": {tool_calls}"),
    ];
    format!("{{{}}}", parts.join(", "))
}

/// 会话原始行：一条消息一行 JSON，回灌时按 messages 表结构写回。
pub fn render_jsonl(messages: &[Message]) -> String {
    let rows: Vec<String> = messages.iter().map(message_to_json).collect();
    format!("{}\n", rows.join("\n"))
}

fn apply_text(text: &str, rules: &[Rule], path: &str) -> Result<(String, Vec<Hit>), ExportError> {
    let (redacted, hits) = redact::redact_text(text, rules, path);
    let residual = redact::scan_text(&redacted, rules, path);
    if !residual.is_empty() {
        return Err(ExportError::Residual(residual));
    }
    Ok((redacted, hits))
}

/// 导出单个会话并落盘，返回结果（含各规则命中数）。
pub fn export_session(
    candidate: &Candidate,
    out_root: &Path,
    rules: &[Rule],
    journal: Option<&str>,
    db_path: &Path,
) -> Result<Outcome, ExportError> {
    fs::create_dir_all(out_root)
        .map_err(|e| ExportError::Io(format!("建不了目录 {}：{e}", out_root.display())))?;
    let stem = candidate.stem();
    let md_out = out_root.join(format!("{stem}{MD_SUFFIX}"));
    let jsonl_out = out_root.join(format!("{stem}{JSONL_SUFFIX}"));
    let md_name = md_out
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();
    let jsonl_name = jsonl_out
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();

    let messages = load_messages(&candidate.id, db_path).map_err(ExportError::Message)?;
    if messages.is_empty() {
        return Err(ExportError::Message(format!(
            "{} 在 messages 表里没有消息",
            candidate.id
        )));
    }

    let md_raw = render_markdown(candidate, &messages, journal, rules.len(), 0);
    let jsonl_raw = render_jsonl(&messages);

    let (_, md_hits) = apply_text(&md_raw, rules, &md_name)?;
    let (jsonl_text, jsonl_hits) = apply_text(&jsonl_raw, rules, &jsonl_name)?;

    let mut hits: Vec<(String, usize)> = Vec::new();
    for hit in md_hits.iter().chain(jsonl_hits.iter()) {
        if let Some(entry) = hits.iter_mut().find(|(rule_id, _)| rule_id == &hit.rule_id) {
            entry.1 += 1;
        } else {
            hits.push((hit.rule_id.clone(), 1));
        }
    }
    let hit_total: usize = hits.iter().map(|(_, count)| *count).sum();

    // 脱敏口径写进文件头：命中数要等两趟跑完才知道，最后统一回填一次。
    let md_final_raw = render_markdown(candidate, &messages, journal, rules.len(), hit_total);
    let (md_final, _) = apply_text(&md_final_raw, rules, &md_name)?;

    fs::write(&md_out, md_final.as_bytes())
        .map_err(|e| ExportError::Io(format!("写不了 {}：{e}", md_out.display())))?;
    fs::write(&jsonl_out, jsonl_text.as_bytes())
        .map_err(|e| ExportError::Io(format!("写不了 {}：{e}", jsonl_out.display())))?;

    let md_bytes = fs::metadata(&md_out).map(|m| m.len()).unwrap_or(0);
    let jsonl_bytes = fs::metadata(&jsonl_out).map(|m| m.len()).unwrap_or(0);

    Ok(Outcome {
        session_id: candidate.id.clone(),
        md_file: md_name,
        md_bytes,
        jsonl_file: jsonl_name,
        jsonl_bytes,
        hits,
        journal: journal.map(|s| s.to_string()),
    })
}

fn empty_manifest() -> Value {
    let mut manifest = Map::new();
    manifest.insert("schema_version".to_string(), json!(SCHEMA_VERSION));
    manifest.insert("sessions".to_string(), json!([]));
    Value::Object(manifest)
}

/// 读归档清单；不存在按空清单。
pub fn load_manifest(out_root: &Path) -> Result<Value, String> {
    let path = out_root.join(MANIFEST_NAME);
    if !path.exists() {
        return Ok(empty_manifest());
    }
    let text = fs::read_to_string(&path).map_err(|e| format!("读不了 {}：{e}", path.display()))?;
    serde_json::from_str(&text).map_err(|e| format!("{} 解析失败：{e}", path.display()))
}

/// 已经归档过的会话 id（manifest 是索引层）。
pub fn exported_ids(out_root: &Path) -> Result<HashSet<String>, String> {
    let manifest = load_manifest(out_root)?;
    let mut ids = HashSet::new();
    if let Some(sessions) = manifest.get("sessions").and_then(|v| v.as_array()) {
        for item in sessions {
            if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                if !id.is_empty() {
                    ids.insert(id.to_string());
                }
            }
        }
    }
    Ok(ids)
}

/// 把一次导出写进清单：同 id 覆盖，其余保留。
pub fn record(
    out_root: &Path,
    candidate: &Candidate,
    outcome: &Outcome,
    rules_file: &Path,
    rule_count: usize,
) -> Result<Value, String> {
    let manifest = load_manifest(out_root)?;
    let mut entries: Vec<Value> = manifest
        .get("sessions")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|item| item.get("id").and_then(|v| v.as_str()) != Some(candidate.id.as_str()))
        .collect();

    let mut entry = Map::new();
    entry.insert("id".to_string(), Value::String(candidate.id.clone()));
    entry.insert(
        "project".to_string(),
        Value::String(candidate.project.clone()),
    );
    entry.insert("cwd".to_string(), Value::String(candidate.cwd.clone()));
    entry.insert(
        "started_at".to_string(),
        Value::String(local_iso(&candidate.started_at)),
    );
    entry.insert(
        "ended_at".to_string(),
        match &candidate.ended_at {
            Some(dt) => Value::String(local_iso(dt)),
            None => Value::Null,
        },
    );
    entry.insert("message_count".to_string(), json!(candidate.message_count));
    entry.insert(
        "journal".to_string(),
        match &outcome.journal {
            Some(j) => Value::String(j.clone()),
            None => Value::Null,
        },
    );
    let mut md = Map::new();
    md.insert("file".to_string(), Value::String(outcome.md_file.clone()));
    md.insert("bytes".to_string(), json!(outcome.md_bytes));
    entry.insert("md".to_string(), Value::Object(md));
    let mut jsonl = Map::new();
    jsonl.insert(
        "file".to_string(),
        Value::String(outcome.jsonl_file.clone()),
    );
    jsonl.insert("bytes".to_string(), json!(outcome.jsonl_bytes));
    entry.insert("jsonl".to_string(), Value::Object(jsonl));
    let mut redaction = Map::new();
    redaction.insert("rule_count".to_string(), json!(rule_count));
    let mut hits = Map::new();
    for (rule_id, count) in &outcome.hits {
        hits.insert(rule_id.clone(), json!(count));
    }
    redaction.insert("hits".to_string(), Value::Object(hits));
    entry.insert("redaction".to_string(), Value::Object(redaction));
    entry.insert("exported_at".to_string(), Value::String(local_now_iso()));
    entries.push(Value::Object(entry));

    entries.sort_by(|a, b| {
        let ka = a.get("started_at").and_then(|v| v.as_str()).unwrap_or("");
        let kb = b.get("started_at").and_then(|v| v.as_str()).unwrap_or("");
        ka.cmp(kb)
    });

    let mut manifest_obj = Map::new();
    manifest_obj.insert("schema_version".to_string(), json!(SCHEMA_VERSION));
    manifest_obj.insert("generated_at".to_string(), Value::String(local_now_iso()));
    manifest_obj.insert(
        "output_root".to_string(),
        Value::String(out_root.display().to_string()),
    );
    let mut rules = Map::new();
    rules.insert(
        "file".to_string(),
        Value::String(rules_file.display().to_string()),
    );
    rules.insert("count".to_string(), json!(rule_count));
    manifest_obj.insert("rules".to_string(), Value::Object(rules));
    manifest_obj.insert("sessions".to_string(), Value::Array(entries));
    let manifest = Value::Object(manifest_obj);

    let path = out_root.join(MANIFEST_NAME);
    let text = format!(
        "{}\n",
        serde_json::to_string_pretty(&manifest).map_err(|e| e.to_string())?
    );
    fs::write(&path, text.as_bytes()).map_err(|e| format!("写不了 {}：{e}", path.display()))?;
    Ok(manifest)
}

// ---------------------------------------------------------------------------
// 命令行：`qtcloud-pi session export`
// ---------------------------------------------------------------------------

/// `qtcloud-pi session export`
#[derive(Args, Debug)]
pub struct ExportArgs {
    /// 会话 id 或唯一前缀，可重复
    #[arg(long = "session-id", value_name = "ID")]
    pub session_id: Vec<String>,
    /// 按起始日期取候选（YYYY-MM-DD，缺省今天）
    #[arg(long)]
    pub date: Option<String>,
    /// 只取这个项目（pi 会话的项目名 = cwd 目录名）
    #[arg(long)]
    pub project: Option<String>,
    /// 连已经归档过的会话一起导出
    #[arg(long)]
    pub include_exported: bool,
    /// 对应工作日志路径，写进 md 头与清单
    #[arg(long)]
    pub journal: Option<String>,
    /// 导出目录（缺省按 QTCLOUD_PI_OUT / 配置）
    #[arg(long, value_name = "DIR")]
    pub out: Option<String>,
    /// 规则表路径（缺省装载资产里的 rules/secrets.toml）
    #[arg(long, value_name = "FILE")]
    pub rules: Option<PathBuf>,
    /// 只列候选，不写盘
    #[arg(long)]
    pub dry_run: bool,
}

fn kb(size: u64) -> String {
    format!("{:.0} KB", size as f64 / 1024.0)
}

fn print_candidates(candidates: &[Candidate]) {
    for cand in candidates {
        println!(
            "  {} | {} 条消息 | {} | {}",
            cand.stem(),
            cand.message_count,
            cand.project,
            cand.cwd
        );
    }
}

/// 跑 `session export`，返回退出码（0 成功 / 1 没候选或有会话未落盘 / 2 用法或配置错 / 3 找不到会话库）。
pub fn run_export(args: &ExportArgs) -> i32 {
    let cfg = match config::load_config() {
        Ok(cfg) => cfg,
        Err(e) => {
            eprintln!("{e}");
            return 2;
        }
    };
    let rules_file = cfg.resolve_rules_file(args.rules.as_deref());
    let rules = match redact::load_rules(&rules_file) {
        Ok(rules) => rules,
        Err(e) => {
            eprintln!("{e}");
            return 2;
        }
    };
    let project = args.project.clone().unwrap_or_else(|| cfg.project.clone());
    let out_root = match cfg.resolve_output_root(args.out.as_deref()) {
        Ok(dir) => dir,
        Err(e) => {
            eprintln!("{e}");
            return 2;
        }
    };
    let mut exclude: HashSet<String> = HashSet::new();
    if cfg.exclude_exported && !args.include_exported {
        match exported_ids(&out_root) {
            Ok(ids) => exclude = ids,
            Err(e) => {
                eprintln!("{e}");
                return 2;
            }
        }
    }
    let date = match args.date.as_deref() {
        Some(text) => match catalog::parse_date(text) {
            Ok(day) => Some(day),
            Err(e) => {
                eprintln!("{e}");
                return 2;
            }
        },
        None => None,
    };
    let db_path = crate::paths::sessions_db();
    if !db_path.exists() {
        eprintln!("找不到会话库 {}", db_path.display());
        return 3;
    }
    let session_ids = if args.session_id.is_empty() {
        None
    } else {
        Some(args.session_id.as_slice())
    };
    let candidates = match catalog::list_candidates(date, session_ids, &project, &exclude, &db_path)
    {
        Ok(candidates) => candidates,
        Err(e) => {
            eprintln!("{e}");
            return 1;
        }
    };
    if candidates.is_empty() {
        println!("没有符合条件的会话，未导出。");
        return 1;
    }
    if args.dry_run {
        println!("候选 {} 个（dry-run，未写盘）：", candidates.len());
        print_candidates(&candidates);
        println!("目标目录 {}", out_root.display());
        return 0;
    }

    println!("导出 {} 个会话 -> {}", candidates.len(), out_root.display());
    let mut failures = 0usize;
    for cand in &candidates {
        match export_session(cand, &out_root, &rules, args.journal.as_deref(), &db_path) {
            Ok(outcome) => {
                if let Err(e) = record(&out_root, cand, &outcome, &rules_file, rules.len()) {
                    eprintln!("{e}");
                    failures += 1;
                    continue;
                }
                println!("  {}  {}", outcome.md_file, kb(outcome.md_bytes));
                println!("  {}  {}", outcome.jsonl_file, kb(outcome.jsonl_bytes));
                if outcome.hits.is_empty() {
                    println!("    脱敏命中：0");
                } else {
                    let mut sorted = outcome.hits.clone();
                    sorted.sort_by(|a, b| a.0.cmp(&b.0));
                    let detail = sorted
                        .iter()
                        .map(|(rule_id, count)| format!("{rule_id}×{count}"))
                        .collect::<Vec<_>>()
                        .join("、");
                    println!("    脱敏命中：{detail}");
                }
            }
            Err(ExportError::Residual(hits)) => {
                failures += 1;
                println!("  {} 未落盘：脱敏后仍有 {} 处命中", cand.stem(), hits.len());
                for hit in &hits {
                    println!("    {} 行 {}（{} 字符）", hit.rule_id, hit.line, hit.chars);
                }
            }
            Err(ExportError::Message(msg)) | Err(ExportError::Io(msg)) => {
                failures += 1;
                println!("  {} 未落盘：{msg}", cand.stem());
            }
        }
    }
    println!("manifest -> {}", out_root.join(MANIFEST_NAME).display());
    if failures > 0 {
        println!("{failures} 个会话未导出，按上面原因处理。");
        return 1;
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use rusqlite::Connection;

    const SESSION: &str = "aaaa-1111-2222";
    const SCHEMA: &str = "
CREATE TABLE sessions (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, cwd TEXT NOT NULL,
    started_at TEXT NOT NULL, ended_at TEXT, message_count INTEGER DEFAULT 0
);
CREATE TABLE messages (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL,
    content TEXT NOT NULL, timestamp TEXT NOT NULL, tool_calls TEXT
);
";

    fn fake_key() -> String {
        format!("sk-{}", "a1b2c3d4".repeat(4))
    }

    fn fixture_db() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sessions.db");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(SCHEMA).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, project, cwd, started_at, message_count) VALUES (?,?,?,?,?)",
            (
                SESSION,
                "alpha",
                "/home/u/repos/alpha",
                "2026-03-04T02:00:00.000Z",
                2,
            ),
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages (id, session_id, role, content, timestamp, tool_calls) VALUES (?,?,?,?,?,?)",
            ("m1", SESSION, "user", "帮我看看这个目录", "2026-03-04T02:00:01.000Z", None::<String>),
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages (id, session_id, role, content, timestamp, tool_calls) VALUES (?,?,?,?,?,?)",
            (
                "m2",
                SESSION,
                "assistant",
                "看过了，结论在下面",
                "2026-03-04T02:00:05.000Z",
                "[\"read_file\", \"bash\"]",
            ),
        )
        .unwrap();
        conn.close().unwrap();
        (dir, path)
    }

    fn shipped_rules() -> Vec<Rule> {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("data")
            .join("rules")
            .join("secrets.toml");
        redact::load_rules(&path).unwrap()
    }

    fn candidate() -> Candidate {
        Candidate {
            id: SESSION.to_string(),
            project: "alpha".to_string(),
            cwd: "/home/u/repos/alpha".to_string(),
            started_at: chrono::Utc
                .with_ymd_and_hms(2026, 3, 4, 2, 0, 0)
                .unwrap()
                .with_timezone(&chrono::FixedOffset::east_opt(0).unwrap()),
            ended_at: None,
            message_count: 2,
        }
    }

    #[test]
    fn test_load_messages_time_order() {
        let (_dir, db) = fixture_db();
        let messages = load_messages(SESSION, &db).unwrap();
        let ids: Vec<&str> = messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["m1", "m2"]);
        assert_eq!(messages[1].tool_calls, Some(json!(["read_file", "bash"])));
    }

    #[test]
    fn test_render_markdown_frontmatter_and_body() {
        let (_dir, db) = fixture_db();
        let messages = load_messages(SESSION, &db).unwrap();
        let text = render_markdown(&candidate(), &messages, Some("data/journal/pi/x.md"), 8, 0);
        assert!(text.starts_with("---\n"));
        assert!(text.contains(&format!("session: {SESSION}")));
        assert!(text.contains("journal: \"data/journal/pi/x.md\""));
        assert!(text.contains("帮我看看这个目录"));
        assert!(text.contains("### 工具调用"));
    }

    #[test]
    fn test_render_jsonl_one_message_per_line() {
        let (_dir, db) = fixture_db();
        let messages = load_messages(SESSION, &db).unwrap();
        let text = render_jsonl(&messages);
        let rows: Vec<Value> = text
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["role"], "user");
    }

    #[test]
    fn test_export_writes_files_and_records_manifest() {
        let (dir, db) = fixture_db();
        let out = dir.path().join("archive");
        let rules = shipped_rules();
        let outcome = export_session(&candidate(), &out, &rules, Some("日志.md"), &db).unwrap();
        assert!(out.join(&outcome.md_file).exists());
        assert!(out.join(&outcome.jsonl_file).exists());
        assert!(outcome.hits.is_empty());
        let rules_file = PathBuf::from("/rules/secrets.toml");
        let manifest = record(&out, &candidate(), &outcome, &rules_file, rules.len()).unwrap();
        assert_eq!(manifest["schema_version"], 1);
        assert_eq!(manifest["sessions"][0]["journal"], "日志.md");
        let ids = exported_ids(&out).unwrap();
        assert!(ids.contains(SESSION));
    }

    #[test]
    fn test_residual_after_redaction_not_written() {
        let (dir, db) = fixture_db();
        let conn = Connection::open(&db).unwrap();
        conn.execute(
            "INSERT INTO messages (id, session_id, role, content, timestamp, tool_calls) VALUES (?,?,?,?,?,?)",
            ("m3", SESSION, "user", "[REDACTED:loop]", "2026-03-04T02:00:09.000Z", None::<String>),
        )
        .unwrap();
        conn.close().unwrap();
        let loop_rule = Rule::compile(
            "loop",
            "",
            r"\[REDACTED:loop\]",
            "[REDACTED:loop]",
            false,
            "",
        )
        .unwrap();
        let out = dir.path().join("archive");
        let result = export_session(&candidate(), &out, &[loop_rule], None, &db);
        assert!(matches!(result, Err(ExportError::Residual(_))));
        let md_count = fs::read_dir(&out)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.path().extension().map(|x| x == "md").unwrap_or(false))
            .count();
        assert_eq!(md_count, 0);
    }

    #[test]
    fn test_secret_in_body_is_replaced() {
        let (dir, db) = fixture_db();
        let conn = Connection::open(&db).unwrap();
        conn.execute(
            "INSERT INTO messages (id, session_id, role, content, timestamp, tool_calls) VALUES (?,?,?,?,?,?)",
            (
                "m3",
                SESSION,
                "user",
                format!("我的 key 是 {}", fake_key()),
                "2026-03-04T02:00:09.000Z",
                None::<String>,
            ),
        )
        .unwrap();
        conn.close().unwrap();
        let rules = shipped_rules();
        let out = dir.path().join("archive");
        let outcome = export_session(&candidate(), &out, &rules, None, &db).unwrap();
        let text = fs::read_to_string(out.join(&outcome.md_file)).unwrap();
        assert!(!text.contains(&"a1b2c3d4".repeat(4)));
        assert!(text.contains("REDACTED:api_key"));
        let api_hits = outcome
            .hits
            .iter()
            .find(|(id, _)| id == "api_key")
            .map(|(_, c)| *c)
            .unwrap_or(0);
        assert_eq!(api_hits, 2);
    }
}
