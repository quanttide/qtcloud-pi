use std::fs;
use std::path::Path;
use std::process::Command;

fn cli() -> Command {
    Command::new(env!("CARGO_BIN_EXE_qtcloud-pi"))
}

fn shipped_rules() -> String {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("data")
        .join("rules")
        .join("secrets.toml")
        .to_string_lossy()
        .to_string()
}

/// 在 tmp 下造一份 pi agent 根（含 sessions.db 与一条会话 + 两条消息）。
fn agent_with_sessions(tmp: &Path, secret: Option<&str>) -> std::path::PathBuf {
    let mem = tmp.join("pi-hermes-memory");
    fs::create_dir_all(&mem).unwrap();
    let db = mem.join("sessions.db");
    let conn = rusqlite::Connection::open(&db).unwrap();
    conn.execute_batch(
        "CREATE TABLE sessions (
            id TEXT PRIMARY KEY, project TEXT NOT NULL, cwd TEXT NOT NULL,
            started_at TEXT NOT NULL, ended_at TEXT, message_count INTEGER DEFAULT 0
        );
        CREATE TABLE messages (
            id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL,
            content TEXT NOT NULL, timestamp TEXT NOT NULL, tool_calls TEXT
        );
        INSERT INTO sessions (id, project, cwd, started_at, message_count)
            VALUES ('aaaa-1111-2222', 'alpha', '/home/u/repos/alpha', '2026-03-04T02:00:00.000Z', 2);",
    )
    .unwrap();
    conn.execute(
        "INSERT INTO messages (id, session_id, role, content, timestamp, tool_calls) VALUES (?,?,?,?,?,?)",
        (
            "m1",
            "aaaa-1111-2222",
            "user",
            "helo world",
            "2026-03-04T02:00:01.000Z",
            None::<String>,
        ),
    )
    .unwrap();
    let content = match secret {
        Some(secret) => format!("key is {secret}"),
        None => "done".to_string(),
    };
    conn.execute(
        "INSERT INTO messages (id, session_id, role, content, timestamp, tool_calls) VALUES (?,?,?,?,?,?)",
        (
            "m2",
            "aaaa-1111-2222",
            "assistant",
            content,
            "2026-03-04T02:00:05.000Z",
            "[\"bash\"]",
        ),
    )
    .unwrap();
    conn.close().unwrap();
    tmp.to_path_buf()
}

fn policy_home(tmp: &Path) -> std::path::PathBuf {
    let path = tmp.join(".pi/agent/npm/node_modules/pi-hermes-memory/src/constants.ts");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let body = [
        "DIRECT_REVIEW_SYSTEM_PROMPT",
        "COMBINED_REVIEW_PROMPT",
        "DIRECT_CORRECTION_SYSTEM_PROMPT",
        "CORRECTION_SAVE_PROMPT",
    ]
    .iter()
    .map(|name| format!("export const {name} = `\nprompt text\n`;\n"))
    .collect::<String>();
    fs::write(&path, body).unwrap();
    path
}

/// 在 tmp 下造一份 agent 根：全局 MEMORY.md（含一条失效路径 + 一条快照措辞）与项目 alpha 记忆。
fn agent_fixture(tmp: &Path) {
    let mem = tmp.join("pi-hermes-memory");
    fs::create_dir_all(&mem).unwrap();
    fs::write(
        mem.join("MEMORY.md"),
        "当前 5 项测试全绿\n\n§\n\n`packages/gone.md` 的指针\n",
    )
    .unwrap();

    let proj = tmp.join("projects-memory");
    fs::create_dir_all(proj.join("alpha")).unwrap();
    fs::write(
        proj.join("alpha").join("MEMORY.md"),
        "指针在 `docs/a.md` 里\n",
    )
    .unwrap();
}

fn repos_fixture(tmp: &Path) -> std::path::PathBuf {
    let repos = tmp.join("repos");
    let alpha = repos.join("alpha");
    fs::create_dir_all(alpha.join("docs")).unwrap();
    fs::write(alpha.join("docs").join("a.md"), "x").unwrap();
    fs::create_dir_all(alpha.join(".git")).unwrap();
    repos
}

#[test]
fn test_cli_help_lists_memory() {
    let output = cli().arg("--help").output().unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("memory"));
}

#[test]
fn test_cli_version_succeeds() {
    let output = cli().arg("--version").output().unwrap();
    assert!(output.status.success());
}

#[test]
fn test_inventory_json_contract() {
    let d = tempfile::tempdir().unwrap();
    agent_fixture(d.path());

    let output = cli()
        .env("PI_CODING_AGENT_DIR", d.path())
        .args(["memory", "inventory", "--json"])
        .output()
        .unwrap();

    assert!(output.status.success());
    let value: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(value["schema_version"], 1);
    assert_eq!(value["totals"]["files"], 2);
    assert_eq!(value["totals"]["entries"], 3);
}

#[test]
fn test_inventory_project_filter_json() {
    let d = tempfile::tempdir().unwrap();
    agent_fixture(d.path());

    let output = cli()
        .env("PI_CODING_AGENT_DIR", d.path())
        .args(["memory", "inventory", "--project", "alpha", "--json"])
        .output()
        .unwrap();

    assert!(output.status.success());
    let value: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(value["totals"]["files"], 1);
    assert_eq!(value["files"][0]["project"], "alpha");
}

#[test]
fn test_inventory_missing_source_exits_3() {
    let d = tempfile::tempdir().unwrap();

    let output = cli()
        .env("PI_CODING_AGENT_DIR", d.path())
        .args(["memory", "inventory"])
        .output()
        .unwrap();

    assert_eq!(output.status.code(), Some(3));
}

#[test]
fn test_lint_dead_path_exits_1() {
    let d = tempfile::tempdir().unwrap();
    agent_fixture(d.path());
    let repos = repos_fixture(d.path());

    let output = cli()
        .env("PI_CODING_AGENT_DIR", d.path())
        .args([
            "memory",
            "lint",
            "--repos",
            repos.to_str().unwrap(),
            "--json",
        ])
        .output()
        .unwrap();

    assert_eq!(output.status.code(), Some(1));
    let value: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert!(value["summary"]["dead_paths"].as_u64().unwrap() >= 1);
}

#[test]
fn test_lint_project_ok_exits_0() {
    let d = tempfile::tempdir().unwrap();
    agent_fixture(d.path());
    let repos = repos_fixture(d.path());

    let output = cli()
        .env("PI_CODING_AGENT_DIR", d.path())
        .env("QTCLOUD_PI_REPOS", &repos)
        .args(["memory", "lint", "--project", "alpha", "--json"])
        .output()
        .unwrap();

    assert!(output.status.success());
    let value: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(value["summary"]["dead_paths"], 0);
    assert_eq!(value["summary"]["files"], 1);
}

#[test]
fn test_cli_help_lists_session_and_policy() {
    let output = cli().arg("--help").output().unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("session"));
    assert!(stdout.contains("policy"));
}

#[test]
fn test_session_export_dry_run_lists_candidate() {
    let d = tempfile::tempdir().unwrap();
    agent_with_sessions(d.path(), None);
    let out = d.path().join("archive");

    let output = cli()
        .env("PI_CODING_AGENT_DIR", d.path())
        .env_remove("QTCLOUD_PI_DATA")
        .env_remove("QTCLOUD_PI_OUT")
        .args([
            "session",
            "export",
            "--session-id",
            "aaaa",
            "--out",
            out.to_str().unwrap(),
            "--dry-run",
        ])
        .output()
        .unwrap();

    assert!(output.status.success());
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("候选 1 个"));
    assert!(stdout.contains("aaaa-1111-2222"));
    assert!(!out.exists(), "dry-run 不应写盘");
}

#[test]
fn test_session_export_writes_files_and_manifest() {
    let d = tempfile::tempdir().unwrap();
    let secret = format!("sk-{}", "a1b2c3d4".repeat(4));
    agent_with_sessions(d.path(), Some(&secret));
    let out = d.path().join("archive");

    let output = cli()
        .env("PI_CODING_AGENT_DIR", d.path())
        .env_remove("QTCLOUD_PI_DATA")
        .env_remove("QTCLOUD_PI_OUT")
        .args([
            "session",
            "export",
            "--session-id",
            "aaaa",
            "--out",
            out.to_str().unwrap(),
            "--rules",
            &shipped_rules(),
        ])
        .output()
        .unwrap();

    assert!(output.status.success(), "{output:?}");
    let manifest_path = out.join("manifest.json");
    assert!(manifest_path.exists());
    let manifest: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&manifest_path).unwrap()).unwrap();
    assert_eq!(manifest["schema_version"], 1);
    assert_eq!(manifest["sessions"][0]["id"], "aaaa-1111-2222");
    assert_eq!(manifest["sessions"][0]["redaction"]["hits"]["api_key"], 2);
    let md_name = manifest["sessions"][0]["md"]["file"].as_str().unwrap();
    let md = fs::read_to_string(out.join(md_name)).unwrap();
    assert!(!md.contains(&secret));
    assert!(md.contains("REDACTED:api_key"));
}

#[test]
fn test_session_export_no_candidates_exits_1() {
    let d = tempfile::tempdir().unwrap();
    agent_with_sessions(d.path(), None);
    let out = d.path().join("archive");

    let output = cli()
        .env("PI_CODING_AGENT_DIR", d.path())
        .env_remove("QTCLOUD_PI_DATA")
        .env_remove("QTCLOUD_PI_OUT")
        .args([
            "session",
            "export",
            "--session-id",
            "zzzz",
            "--out",
            out.to_str().unwrap(),
        ])
        .output()
        .unwrap();

    assert_eq!(output.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&output.stdout).contains("没有符合条件的会话"));
}

#[test]
fn test_session_export_missing_db_exits_3() {
    let d = tempfile::tempdir().unwrap();
    let out = d.path().join("archive");

    let output = cli()
        .env("PI_CODING_AGENT_DIR", d.path())
        .env_remove("QTCLOUD_PI_DATA")
        .env_remove("QTCLOUD_PI_OUT")
        .args([
            "session",
            "export",
            "--session-id",
            "aaaa",
            "--out",
            out.to_str().unwrap(),
        ])
        .output()
        .unwrap();

    assert_eq!(output.status.code(), Some(3));
}

#[test]
fn test_session_export_missing_output_root_exits_2() {
    let output = cli()
        .env_remove("QTCLOUD_PI_DATA")
        .env_remove("QTCLOUD_PI_OUT")
        .args(["session", "export", "--session-id", "aaaa"])
        .output()
        .unwrap();

    assert_eq!(output.status.code(), Some(2));
}

#[test]
fn test_session_check_hits_exits_1() {
    let d = tempfile::tempdir().unwrap();
    let secret = format!("key=sk-{}", "a1b2c3d4".repeat(4));
    fs::write(d.path().join("a.md"), secret).unwrap();

    let output = cli()
        .env_remove("QTCLOUD_PI_DATA")
        .args([
            "session",
            "check",
            d.path().to_str().unwrap(),
            "--rules",
            &shipped_rules(),
        ])
        .output()
        .unwrap();

    assert_eq!(output.status.code(), Some(1));
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("api_key"));
}

#[test]
fn test_session_check_clean_exits_0() {
    let d = tempfile::tempdir().unwrap();
    fs::write(d.path().join("a.md"), "nothing to see here\n").unwrap();

    let output = cli()
        .env_remove("QTCLOUD_PI_DATA")
        .args([
            "session",
            "check",
            d.path().to_str().unwrap(),
            "--rules",
            &shipped_rules(),
        ])
        .output()
        .unwrap();

    assert!(output.status.success());
    assert!(String::from_utf8_lossy(&output.stdout).contains("命中 0"));
}

#[test]
fn test_policy_apply_and_check_idempotent() {
    let d = tempfile::tempdir().unwrap();
    let constants = policy_home(d.path());

    let apply = cli()
        .env("HOME", d.path())
        .args(["policy", "apply"])
        .output()
        .unwrap();
    assert!(apply.status.success());
    let text = fs::read_to_string(&constants).unwrap();
    assert_eq!(text.matches("[record-policy:begin]").count(), 4);

    let check = cli()
        .env("HOME", d.path())
        .args(["policy", "check"])
        .output()
        .unwrap();
    assert!(check.status.success());
    assert!(String::from_utf8_lossy(&check.stdout).contains("判据块 4/4 已就位"));

    // 再跑一次是幂等的（无改动）
    let again = cli()
        .env("HOME", d.path())
        .args(["policy", "apply"])
        .output()
        .unwrap();
    assert!(again.status.success());
    assert!(String::from_utf8_lossy(&again.stdout).contains("无（已是最新）"));
}

#[test]
fn test_policy_check_unpatched_exits_1() {
    let d = tempfile::tempdir().unwrap();
    policy_home(d.path());

    let check = cli()
        .env("HOME", d.path())
        .args(["policy", "check"])
        .output()
        .unwrap();

    assert_eq!(check.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&check.stdout).contains("判据块 0/4 缺失"));
}

#[test]
fn test_policy_missing_package_exits_2() {
    let d = tempfile::tempdir().unwrap();

    let check = cli()
        .env("HOME", d.path())
        .args(["policy", "check"])
        .output()
        .unwrap();

    assert_eq!(check.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&check.stderr).contains("找不到 pi-hermes-memory"));
}

#[test]
fn test_lint_missing_source_exits_3() {
    let d = tempfile::tempdir().unwrap();

    let output = cli()
        .env("PI_CODING_AGENT_DIR", d.path())
        .args(["memory", "lint"])
        .output()
        .unwrap();

    assert_eq!(output.status.code(), Some(3));
}
