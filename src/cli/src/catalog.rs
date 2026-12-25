//! 候选会话挑选：从 pi 的 `sessions.db` 只读查出哪些会话该导出。
//!
//! 口径 = 会话 id 前缀匹配 或 起始时间落在本地日期窗口；默认排除已导出过的。
//! `sessions.started_at` 是 ISO 8601 文本（带 Z）；本地日期要按时区换算。
//! `sessions` 表没有 archived/hidden 列，是否已归档由归档目录的 manifest 判定。

use std::collections::HashSet;
use std::path::Path;

use chrono::{DateTime, FixedOffset, Local, LocalResult, NaiveDate, TimeZone, Utc};
use rusqlite::{Connection, OpenFlags};

/// 一个待导出的会话。
#[derive(Debug, Clone)]
pub struct Candidate {
    pub id: String,
    pub project: String,
    pub cwd: String,
    pub started_at: DateTime<FixedOffset>,
    pub ended_at: Option<DateTime<FixedOffset>>,
    pub message_count: i64,
}

impl Candidate {
    /// 标题：`<项目> · <cwd 目录名>`。
    pub fn display_title(&self) -> String {
        let base = Path::new(&self.cwd)
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| self.cwd.clone());
        format!("{} · {}", self.project, base)
    }

    /// 会话起始时间的本地日期。
    pub fn local_date(&self) -> NaiveDate {
        self.started_at.with_timezone(&Local).date_naive()
    }

    /// 归档文件名主干：`<YYYY-MM-DD>-<会话id>`。
    pub fn stem(&self) -> String {
        format!("{}-{}", self.local_date().format("%Y-%m-%d"), self.id)
    }
}

/// 把 pi 的 `'2026-10-20T17:17:42.306Z'` 解析成带偏移的 datetime。
pub fn parse_utc(text: &str) -> Result<DateTime<FixedOffset>, String> {
    DateTime::parse_from_rfc3339(text).map_err(|e| format!("时间格式有误（{text}）：{e}"))
}

fn local_midnight_utc(day: NaiveDate) -> DateTime<Utc> {
    let naive = day.and_hms_opt(0, 0, 0).expect("零点总是合法");
    match Local.from_local_datetime(&naive) {
        LocalResult::Single(dt) => dt.with_timezone(&Utc),
        LocalResult::Ambiguous(dt, _) => dt.with_timezone(&Utc),
        // 罕见：该时区当地零点不存在（夏令时跳变），退一步按 UTC 解释。
        LocalResult::None => Utc.from_utc_datetime(&naive),
    }
}

/// 本地日期 -> [起点, 终点) 的 UTC 区间。
pub fn day_window(day: NaiveDate) -> (DateTime<Utc>, DateTime<Utc>) {
    let next = day.succ_opt().expect("日期进位不溢出");
    (local_midnight_utc(day), local_midnight_utc(next))
}

struct RawRow {
    id: String,
    project: String,
    cwd: String,
    started_at: String,
    ended_at: Option<String>,
    message_count: Option<i64>,
}

fn map_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RawRow> {
    Ok(RawRow {
        id: row.get(0)?,
        project: row.get(1)?,
        cwd: row.get(2)?,
        started_at: row.get(3)?,
        ended_at: row.get(4)?,
        message_count: row.get(5)?,
    })
}

const BASE_SQL: &str =
    "SELECT s.id, s.project, s.cwd, s.started_at, s.ended_at, s.message_count FROM sessions s";

fn query_rows(db_path: &Path, project: &str) -> Result<Vec<RawRow>, String> {
    let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("打不开会话库 {}：{e}", db_path.display()))?;
    if project.is_empty() {
        let sql = format!("{BASE_SQL} ORDER BY s.started_at");
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mapped = stmt.query_map([], map_row).map_err(|e| e.to_string())?;
        mapped
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())
    } else {
        let sql = format!("{BASE_SQL} WHERE s.project = ?1 ORDER BY s.started_at");
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mapped = stmt
            .query_map([project], map_row)
            .map_err(|e| e.to_string())?;
        mapped
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())
    }
}

/// 查候选会话：给了 `session_ids` 就按前缀取，否则按 `day` 的起始时间窗口取。
///
/// 时间窗口在 Rust 里判（SQL 存的是 ISO 文本，跨时区比较交给 datetime 才不会错）。
pub fn list_candidates(
    day: Option<NaiveDate>,
    session_ids: Option<&[String]>,
    project: &str,
    exclude_ids: &HashSet<String>,
    db_path: &Path,
) -> Result<Vec<Candidate>, String> {
    let rows = query_rows(db_path, project)?;
    let mut picked: Vec<RawRow> = Vec::new();
    match session_ids.filter(|ids| !ids.is_empty()) {
        Some(ids) => {
            for row in rows {
                if ids.iter().any(|prefix| row.id.starts_with(prefix))
                    && !exclude_ids.contains(&row.id)
                {
                    picked.push(row);
                }
            }
        }
        None => {
            let target = day.unwrap_or_else(|| Local::now().date_naive());
            let (start, end) = day_window(target);
            for row in rows {
                if exclude_ids.contains(&row.id) {
                    continue;
                }
                let started = parse_utc(&row.started_at)?;
                let started = started.with_timezone(&Utc);
                if start <= started && started < end {
                    picked.push(row);
                }
            }
        }
    }

    let mut out = Vec::with_capacity(picked.len());
    for row in picked {
        let started_at = parse_utc(&row.started_at)?;
        let ended_at = match row.ended_at.as_deref() {
            Some(text) if !text.is_empty() => Some(parse_utc(text)?),
            _ => None,
        };
        out.push(Candidate {
            id: row.id,
            project: row.project,
            cwd: row.cwd,
            started_at,
            ended_at,
            message_count: row.message_count.unwrap_or(0),
        });
    }
    Ok(out)
}

/// 把日期字符串解析成 `YYYY-MM-DD`；格式不对报错。
pub fn parse_date(text: &str) -> Result<NaiveDate, String> {
    NaiveDate::parse_from_str(text, "%Y-%m-%d")
        .map_err(|_| format!("日期格式应为 YYYY-MM-DD：{text}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Timelike;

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

    fn fixture_db() -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sessions.db");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(SCHEMA).unwrap();
        {
            let mut stmt = conn
                .prepare(
                    "INSERT INTO sessions (id, project, cwd, started_at, message_count) VALUES (?,?,?,?,?)",
                )
                .unwrap();
            stmt.execute((
                "aaaa-1111",
                "alpha",
                "/home/u/repos/alpha",
                "2026-03-04T02:00:00.000Z",
                3,
            ))
            .unwrap();
            stmt.execute((
                "bbbb-2222",
                "alpha",
                "/home/u/repos/alpha",
                "2026-03-04T20:00:00.000Z",
                5,
            ))
            .unwrap();
            stmt.execute((
                "cccc-3333",
                "beta",
                "/home/u/repos/beta",
                "2026-03-05T02:00:00.000Z",
                7,
            ))
            .unwrap();
        }
        conn.close().unwrap();
        (dir, path)
    }

    #[test]
    fn test_parse_utc_text() {
        let parsed = parse_utc("2026-10-20T17:17:42.306Z").unwrap();
        assert_eq!(parsed.hour(), 17);
        assert_eq!(parsed.offset().local_minus_utc(), 0);
    }

    #[test]
    fn test_day_window_span_is_a_day() {
        let day = NaiveDate::from_ymd_opt(2026, 3, 5).unwrap();
        let (start, end) = day_window(day);
        assert!(start < end);
        assert_eq!(start.with_timezone(&Local).date_naive(), day);
        assert_eq!(
            end.with_timezone(&Local).date_naive(),
            day.succ_opt().unwrap()
        );
        // 一天 23~25 小时（夏令时跳变时不是恰好 24 小时），本地日期才是硬判据。
        let hours = (end - start).num_hours();
        assert!((23..=25).contains(&hours), "window span hours = {hours}");
    }

    #[test]
    fn test_candidates_by_date_only_started_that_day() {
        let (_dir, db) = fixture_db();
        let day = NaiveDate::from_ymd_opt(2026, 3, 5).unwrap();
        let picked: HashSet<String> = list_candidates(Some(day), None, "", &HashSet::new(), &db)
            .unwrap()
            .into_iter()
            .map(|c| c.id)
            .collect();
        let all = list_candidates(
            None,
            Some(&["aaaa".to_string(), "bbbb".to_string(), "cccc".to_string()]),
            "",
            &HashSet::new(),
            &db,
        )
        .unwrap();
        let expected: HashSet<String> = all
            .iter()
            .filter(|c| c.local_date() == day)
            .map(|c| c.id.clone())
            .collect();
        assert_eq!(picked, expected);
        assert_eq!(all.len(), 3);
    }

    #[test]
    fn test_candidates_by_id_prefix() {
        let (_dir, db) = fixture_db();
        let ids = vec!["aaaa".to_string()];
        let picked = list_candidates(None, Some(&ids), "", &HashSet::new(), &db).unwrap();
        let got: Vec<String> = picked.into_iter().map(|c| c.id).collect();
        assert_eq!(got, vec!["aaaa-1111"]);
    }

    #[test]
    fn test_exclude_exported() {
        let (_dir, db) = fixture_db();
        let ids = vec!["aaaa".to_string()];
        let mut exclude = HashSet::new();
        exclude.insert("aaaa-1111".to_string());
        let picked = list_candidates(None, Some(&ids), "", &exclude, &db).unwrap();
        assert!(picked.is_empty());
    }

    #[test]
    fn test_project_filter() {
        let (_dir, db) = fixture_db();
        let ids = vec!["bbbb".to_string(), "cccc".to_string()];
        let picked = list_candidates(None, Some(&ids), "beta", &HashSet::new(), &db).unwrap();
        let got: Vec<String> = picked.into_iter().map(|c| c.id).collect();
        assert_eq!(got, vec!["cccc-3333"]);
    }

    #[test]
    fn test_stem_and_display_title() {
        let (_dir, db) = fixture_db();
        let ids = vec!["aaaa".to_string()];
        let cand = list_candidates(None, Some(&ids), "", &HashSet::new(), &db)
            .unwrap()
            .into_iter()
            .next()
            .unwrap();
        assert_eq!(
            cand.stem(),
            format!("{}-aaaa-1111", cand.local_date().format("%Y-%m-%d"))
        );
        assert!(cand.display_title().starts_with("alpha"));
    }
}
