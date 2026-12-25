//! 记忆真源的盘点与体检。
//!
//! 数清 pi 的记忆池（条数 / 字符 / 字节），并检出四类会腐烂的东西：
//! 失效路径、近似重复条目、状态快照措辞、写入留下的历史副本。
//! 只读；不改任何记忆文件（写回由人拍板后另行处理）。
//!
//! 条目分隔是单独一行的 `§`（写成空行分段会整篇粘成一条，这里按行判）。
//! 重复判定是字符级相似度，不做语义；措辞判据只给线索，最终由人判。

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use clap::Args;
use regex::Regex;
use serde::Serialize;

use crate::paths::{self, ENTRY_SEP, GLOBAL_MEMORY_FILES, PROJECT_MEMORY_FILE, SCHEMA_VERSION};

/// 只认这些顶层的路径（降低把命令片段当路径的概率）。
const PATH_TOPS: [&str; 10] = [
    "assets", "apps", "crates", "data", "docs", "examples", "packages", "scripts", "src", "tests",
];
const PATHLIKE_SUFFIXES: [&str; 10] = [
    ".md", ".py", ".rs", ".go", ".dart", ".toml", ".yaml", ".yml", ".json", ".sh",
];
/// 模板/占位路径：`<集>`、`*`、`{项目}` 这类不是字面量路径，核存在性没有意义。
const PLACEHOLDER_CHARS: [char; 5] = ['<', '>', '*', '{', '}'];
/// 自声明废弃：条目自己写着「已不存在 / 旧路径 / 待搬」时，里面的路径是有意留的墓碑，不算失效。
const TOMBSTONE_MARKERS: [&str; 7] = [
    "已不存在",
    "已废弃",
    "勿再引用",
    "旧路径",
    "已迁走",
    "已改名",
    "待搬",
];
/// 候选路径尾部要剪掉的标点。
const CUT_TAIL: [char; 14] = [
    '.', ',', ';', ':', '(', ')', '（', '）', '、', '，', '。', '：', '」', '』',
];

/// 判近似重复的缺省阈值。
pub const DEFAULT_DUP_THRESHOLD: f64 = 0.90;

// ---------------------------------------------------------------------------
// 模型
// ---------------------------------------------------------------------------

/// 记忆里的一条（相邻的补充行属于同一条）。
#[derive(Debug, Clone)]
pub struct Entry {
    pub file: PathBuf,
    pub index: usize,
    pub line: usize,
    pub text: String,
}

impl Entry {
    pub fn chars(&self) -> usize {
        self.text.chars().count()
    }
}

/// 一份记忆真源的 JSON 契约。
#[derive(Debug, Clone, Serialize)]
pub struct MemoryFileDto {
    pub path: String,
    pub scope: String,
    pub project: Option<String>,
    pub entries: usize,
    pub chars: usize,
    pub bytes: u64,
}

/// 一份记忆真源。
#[derive(Debug, Clone)]
pub struct MemoryFile {
    pub path: PathBuf,
    pub scope: &'static str,
    pub project: Option<String>,
    pub entries: Vec<Entry>,
    pub chars: usize,
    pub bytes: u64,
}

impl MemoryFile {
    pub fn to_dto(&self) -> MemoryFileDto {
        MemoryFileDto {
            path: self.path.display().to_string(),
            scope: self.scope.to_string(),
            project: self.project.clone(),
            entries: self.entries.len(),
            chars: self.chars,
            bytes: self.bytes,
        }
    }
}

/// 一条引用了仓内路径的条目，及其存在性判定。
#[derive(Debug, Clone, Serialize)]
pub struct PathIssue {
    pub path: String,
    pub verdict: String,
    pub entry: usize,
    pub head: String,
}

/// 两条高度相似的条目。
#[derive(Debug, Clone, Serialize)]
pub struct DuplicatePair {
    pub left: usize,
    pub right: usize,
    #[serde(serialize_with = "serialize_ratio")]
    pub ratio: f64,
    pub left_head: String,
    pub right_head: String,
}

fn serialize_ratio<S>(value: &f64, serializer: S) -> Result<S::Ok, S::Error>
where
    S: serde::Serializer,
{
    serializer.serialize_f64((value * 1000.0).round() / 1000.0)
}

/// 一条命中了状态快照措辞的条目。
#[derive(Debug, Clone, Serialize)]
pub struct WordingHit {
    pub entry: usize,
    pub kind: &'static str,
    pub sample: String,
    pub head: String,
}

/// 一份记忆真源的体检报告。
#[derive(Debug, Clone, Serialize)]
pub struct LintReport {
    pub file: String,
    pub scope: String,
    pub project: Option<String>,
    pub entries: usize,
    pub ok: bool,
    pub dead_paths: Vec<PathIssue>,
    pub weak_paths: Vec<PathIssue>,
    pub exempt_paths: Vec<PathIssue>,
    pub duplicates: Vec<DuplicatePair>,
    pub wording: Vec<WordingHit>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Totals {
    pub files: usize,
    pub entries: usize,
    pub chars: usize,
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct Snapshots {
    pub count: usize,
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct InventoryReport {
    pub files: Vec<MemoryFileDto>,
    pub totals: Totals,
    pub snapshots: Snapshots,
}

// ---------------------------------------------------------------------------
// 解析
// ---------------------------------------------------------------------------

fn head(text: &str, width: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    flat.chars().take(width).collect()
}

/// 按单独一行的 `§` 切条目。连续多个 `§` 不产生空条目。
pub fn split_entries(text: &str, path: &Path) -> Vec<Entry> {
    let lines: Vec<&str> = text.lines().collect();
    let mut entries: Vec<Entry> = Vec::new();
    let mut buffer: Vec<&str> = Vec::new();
    let mut start_line = 1usize;
    let mut index = 0usize;

    let flush = |buffer: &mut Vec<&str>,
                 start_line: &mut usize,
                 index: &mut usize,
                 entries: &mut Vec<Entry>,
                 line_no: usize| {
        let body = buffer.join("\n");
        let body = body.trim();
        if !body.is_empty() {
            *index += 1;
            entries.push(Entry {
                file: path.to_path_buf(),
                index: *index,
                line: *start_line,
                text: body.to_string(),
            });
        }
        buffer.clear();
        *start_line = line_no + 1;
    };

    for (pos, line) in lines.iter().enumerate() {
        let number = pos + 1;
        if line.trim() == ENTRY_SEP {
            flush(
                &mut buffer,
                &mut start_line,
                &mut index,
                &mut entries,
                number,
            );
            continue;
        }
        if buffer.is_empty() {
            start_line = number;
        }
        buffer.push(line);
    }
    flush(
        &mut buffer,
        &mut start_line,
        &mut index,
        &mut entries,
        lines.len(),
    );
    entries
}

/// 读一份记忆真源并切线。
pub fn load_memory_file(path: &Path, scope: &'static str, project: Option<String>) -> MemoryFile {
    let bytes = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let raw = fs::read(path).unwrap_or_default();
    let text = String::from_utf8_lossy(&raw).into_owned();
    let entries = split_entries(&text, path);
    MemoryFile {
        path: path.to_path_buf(),
        scope,
        project,
        entries,
        chars: text.chars().count(),
        bytes,
    }
}

/// 列记忆真源：全局四份 + 各项目 `MEMORY.md`。`only` 给项目名时只取那一份。
pub fn list_memory_files(
    memory_dir: &Path,
    projects_dir: &Path,
    only: Option<&str>,
) -> Vec<MemoryFile> {
    if let Some(project) = only {
        let path = projects_dir.join(project).join(PROJECT_MEMORY_FILE);
        return if path.exists() {
            vec![load_memory_file(
                &path,
                "project",
                Some(project.to_string()),
            )]
        } else {
            Vec::new()
        };
    }

    let mut files: Vec<MemoryFile> = Vec::new();
    for name in GLOBAL_MEMORY_FILES {
        let path = memory_dir.join(name);
        if path.exists() {
            files.push(load_memory_file(&path, "global", None));
        }
    }

    let mut project_paths: Vec<PathBuf> = Vec::new();
    if let Ok(read_dir) = fs::read_dir(projects_dir) {
        for entry in read_dir.flatten() {
            let path = entry.path().join(PROJECT_MEMORY_FILE);
            if path.exists() {
                project_paths.push(path);
            }
        }
    }
    project_paths.sort();
    for path in project_paths {
        let project = path
            .parent()
            .and_then(|dir| dir.file_name())
            .map(|name| name.to_string_lossy().into_owned());
        files.push(load_memory_file(&path, "project", project));
    }
    files
}

// ---------------------------------------------------------------------------
// 历史副本与候选仓
// ---------------------------------------------------------------------------

fn is_snapshot_name(name: &str) -> bool {
    if let Some(rest) = name.strip_prefix('.') {
        if rest.contains(".recovery-") || rest.contains(".retired-") {
            return true;
        }
    }
    name.ends_with(".md.lock")
}

/// 写入留下的历史副本：`.recovery-*` / `.retired-*` / `*.md.lock`。纯派生冗余。
pub fn snapshot_junk(memory_dir: &Path) -> Snapshots {
    let mut snapshots = Snapshots::default();
    let Ok(read_dir) = fs::read_dir(memory_dir) else {
        return snapshots;
    };
    for entry in read_dir.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !is_snapshot_name(&name) {
            continue;
        }
        snapshots.count += 1;
        if let Ok(metadata) = entry.metadata() {
            if metadata.is_file() {
                snapshots.bytes += metadata.len();
            }
        }
    }
    snapshots
}

/// 仓族根下的候选仓：目录里有 `.git` 就算一个（子模块也各算一个）。返回 basename → 路径。
pub fn find_repo_roots(repos_root: &Path, max_depth: usize) -> BTreeMap<String, PathBuf> {
    let mut roots: BTreeMap<String, PathBuf> = BTreeMap::new();
    if !repos_root.exists() {
        return roots;
    }
    walk_repos(repos_root, 0, max_depth, &mut roots);
    roots
}

fn walk_repos(dir: &Path, depth: usize, max_depth: usize, roots: &mut BTreeMap<String, PathBuf>) {
    if dir.join(".git").exists() {
        if let Some(name) = dir.file_name() {
            roots
                .entry(name.to_string_lossy().into_owned())
                .or_insert_with(|| dir.to_path_buf());
        }
    }
    if depth >= max_depth {
        return;
    }
    let Ok(read_dir) = fs::read_dir(dir) else {
        return;
    };
    for entry in read_dir.flatten() {
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        if !is_dir {
            continue;
        }
        let path = entry.path();
        let Some(name) = path.file_name() else {
            continue;
        };
        if matches!(
            name.to_string_lossy().as_ref(),
            ".git" | "node_modules" | ".venv" | "__pycache__"
        ) {
            continue;
        }
        walk_repos(&path, depth + 1, max_depth, roots);
    }
}

// ---------------------------------------------------------------------------
// 路径抽取与判定
// ---------------------------------------------------------------------------

fn backtick_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"`([^`\n]{3,})`").unwrap())
}

fn bare_path_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?:assets|apps|crates|data|docs|examples|packages|scripts|src|tests)/[A-Za-z0-9_.\-/<>{}*]+",
        )
        .unwrap()
    })
}

/// 抽出条目里像路径的串：反引号包住的优先，正文里裸写的也算。
pub fn extract_paths(text: &str) -> Vec<String> {
    let mut raw_candidates: Vec<&str> = Vec::new();
    for caps in backtick_re().captures_iter(text) {
        if let Some(m) = caps.get(1) {
            raw_candidates.push(m.as_str());
        }
    }
    for m in bare_path_re().find_iter(text) {
        // 等价于正则的后行断言 (?<![\w`/])：前一个字符是字词、反引号或斜杠就不算裸路径。
        let start = m.start();
        if start > 0 {
            let Some(prev) = text[..start].chars().next_back() else {
                continue;
            };
            if prev.is_alphanumeric() || prev == '_' || prev == '`' || prev == '/' {
                continue;
            }
        }
        raw_candidates.push(m.as_str());
    }

    let mut found: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for raw in raw_candidates {
        let candidate = raw.trim();
        let candidate = candidate.trim_end_matches(|c: char| CUT_TAIL.contains(&c));
        if candidate.is_empty() || seen.contains(candidate) {
            continue;
        }
        if candidate.contains(' ') || candidate.contains("://") || candidate.starts_with('~') {
            continue;
        }
        if candidate.chars().any(|c| PLACEHOLDER_CHARS.contains(&c)) {
            continue;
        }
        let first = candidate.split('/').next().unwrap_or("");
        if !PATH_TOPS.contains(&first) {
            continue;
        }
        if !candidate.contains('/') && !PATHLIKE_SUFFIXES.iter().any(|s| candidate.ends_with(s)) {
            continue;
        }
        if seen.insert(candidate.to_string()) {
            found.push(candidate.to_string());
        }
    }
    found
}

fn is_tombstone(text: &str) -> bool {
    TOMBSTONE_MARKERS.iter().any(|marker| text.contains(marker))
}

/// 核条目里引用的仓内路径。返回（失效, 待确认, 已声明废弃）。
///
/// - `ok`：在「与本份记忆同名的仓」下存在（强证据，不进结果列表）
/// - `weak`：只在别的仓下存在——路径可能迁走了，也可能记错了仓
/// - `dead`：哪个候选仓下都不存在（唯一判 FAIL 的一档）
/// - `exempt`：条目自己写着「已不存在 / 旧路径」，是有意留的墓碑，不算失效
///
/// 模板路径（`<集>`、`*`）直接不核：拿占位符去查存在性只会制造假阳性。
///
/// 首段判定：记忆条目大量写的是「某个子项目内部的相对路径」（`src/bin/`、
/// `tests/*.rs`），拿它去对仓根查存在性会一律报失效。因此先看首段在哪个
/// 候选仓下存在——首段在、整条不在是「漂了」（待确认），首段都不在才是「失效」。
pub fn check_paths(
    memory_file: &MemoryFile,
    repo_roots: &BTreeMap<String, PathBuf>,
) -> (Vec<PathIssue>, Vec<PathIssue>, Vec<PathIssue>) {
    let mut dead: Vec<PathIssue> = Vec::new();
    let mut weak: Vec<PathIssue> = Vec::new();
    let mut exempt: Vec<PathIssue> = Vec::new();
    let preferred = memory_file
        .project
        .as_deref()
        .and_then(|project| repo_roots.get(project));

    for entry in &memory_file.entries {
        let tombstone = is_tombstone(&entry.text);
        let entry_head = head(&entry.text, 40);
        for candidate in extract_paths(&entry.text) {
            if let Some(pref) = preferred {
                if pref.join(&candidate).exists() {
                    continue;
                }
            }
            if repo_roots
                .values()
                .any(|root| root.join(&candidate).exists())
            {
                weak.push(PathIssue {
                    path: candidate,
                    verdict: "weak".to_string(),
                    entry: entry.index,
                    head: entry_head.clone(),
                });
                continue;
            }
            if tombstone {
                exempt.push(PathIssue {
                    path: candidate,
                    verdict: "exempt".to_string(),
                    entry: entry.index,
                    head: entry_head.clone(),
                });
                continue;
            }
            let first = candidate.split('/').next().unwrap_or("");
            let drifted = match preferred {
                Some(pref) => pref.join(first).exists(),
                None => repo_roots.values().any(|root| root.join(first).exists()),
            };
            let issue = PathIssue {
                path: candidate,
                verdict: if drifted { "weak" } else { "dead" }.to_string(),
                entry: entry.index,
                head: entry_head.clone(),
            };
            if drifted {
                weak.push(issue);
            } else {
                dead.push(issue);
            }
        }
    }
    (dead, weak, exempt)
}

// ---------------------------------------------------------------------------
// 近似重复
// ---------------------------------------------------------------------------

fn is_stripped_char(c: char) -> bool {
    c.is_whitespace()
        || matches!(
            c,
            '，' | '。'
                | '、'
                | '；'
                | '：'
                | '！'
                | '？'
                | '「'
                | '」'
                | '『'
                | '』'
                | '（'
                | '）'
                | '('
                | ')'
                | '《'
                | '〈'
                | '〉'
                | '"'
                | '\''
                | '`'
                | '*'
                | '#'
                | '>'
                | '='
                | '-'
                | '_'
                | '/'
                | '|'
        )
}

/// 归一化：去掉空白、标点与 Markdown 标记，只留字与词。
fn normalize(text: &str) -> Vec<char> {
    text.chars().filter(|c| !is_stripped_char(*c)).collect()
}

/// 计算两串的相似度：2 * 匹配字符数 / 两串总长。
///
/// 复刻 Python `difflib.SequenceMatcher(None, a, b).ratio()`：递归取最长匹配块，
/// 且 `len(b) >= 200` 时对 b 里的高频字符启用 autojunk（出现次数 > n/100+1 的
/// 字符不进索引），与 qfp 的输出口径对齐。
pub fn similarity(a: &[char], b: &[char]) -> f64 {
    let total = a.len() + b.len();
    if total == 0 {
        return 1.0;
    }
    let matches: usize = matching_blocks(a, b).iter().map(|&(_, _, k)| k).sum();
    (2.0 * matches as f64) / total as f64
}

fn matching_blocks(a: &[char], b: &[char]) -> Vec<(usize, usize, usize)> {
    let mut b2j: HashMap<char, Vec<usize>> = HashMap::new();
    for (j, &ch) in b.iter().enumerate() {
        b2j.entry(ch).or_default().push(j);
    }
    // autojunk：b 达到 200 字符时，b 里出现次数 > n/100+1 的字符不参与匹配。
    let n = b.len();
    if n >= 200 {
        let ntest = n / 100 + 1;
        b2j.retain(|_, idxs| idxs.len() <= ntest);
    }
    let mut queue: Vec<(usize, usize, usize, usize)> = vec![(0, a.len(), 0, b.len())];
    let mut blocks: Vec<(usize, usize, usize)> = Vec::new();
    while let Some((alo, ahi, blo, bhi)) = queue.pop() {
        let (i, j, k) = find_longest_match(a, b, &b2j, alo, ahi, blo, bhi);
        if k > 0 {
            blocks.push((i, j, k));
            if alo < i && blo < j {
                queue.push((alo, i, blo, j));
            }
            if i + k < ahi && j + k < bhi {
                queue.push((i + k, ahi, j + k, bhi));
            }
        }
    }
    blocks.sort();
    blocks
}

fn find_longest_match(
    a: &[char],
    b: &[char],
    b2j: &HashMap<char, Vec<usize>>,
    alo: usize,
    ahi: usize,
    blo: usize,
    bhi: usize,
) -> (usize, usize, usize) {
    let mut besti = alo;
    let mut bestj = blo;
    let mut bestsize = 0usize;
    let mut j2len: HashMap<usize, usize> = HashMap::new();
    for (i, item) in a.iter().enumerate().take(ahi).skip(alo) {
        let mut newj2len: HashMap<usize, usize> = HashMap::new();
        if let Some(js) = b2j.get(item) {
            for &j in js {
                if j < blo {
                    continue;
                }
                if j >= bhi {
                    break;
                }
                let prev = if j == 0 {
                    0
                } else {
                    *j2len.get(&(j - 1)).unwrap_or(&0)
                };
                let k = prev + 1;
                newj2len.insert(j, k);
                if k > bestsize {
                    besti = i + 1 - k;
                    bestj = j + 1 - k;
                    bestsize = k;
                }
            }
        }
        j2len = newj2len;
    }
    while besti > alo && bestj > blo && a[besti - 1] == b[bestj - 1] {
        besti -= 1;
        bestj -= 1;
        bestsize += 1;
    }
    while besti + bestsize < ahi
        && bestj + bestsize < bhi
        && a[besti + bestsize] == b[bestj + bestsize]
    {
        bestsize += 1;
    }
    (besti, bestj, bestsize)
}

/// 近似重复条目：归一化后字符级相似度 ≥ 阈值的两两配对。
///
/// 先按长度比例粗筛（长度差一倍以上的不可能是同一句话），再算相似度。
pub fn find_duplicates(memory_file: &MemoryFile, threshold: f64) -> Vec<DuplicatePair> {
    let entries = &memory_file.entries;
    let normalized: Vec<Vec<char>> = entries.iter().map(|e| normalize(&e.text)).collect();
    let mut pairs: Vec<DuplicatePair> = Vec::new();
    for i in 0..entries.len() {
        let left_norm = &normalized[i];
        if left_norm.is_empty() {
            continue;
        }
        for j in (i + 1)..entries.len() {
            let right_norm = &normalized[j];
            if right_norm.is_empty() {
                continue;
            }
            let (la, lb) = (left_norm.len(), right_norm.len());
            let short = la.min(lb) as f64;
            let long = la.max(lb) as f64;
            if short / long < 0.7 {
                continue;
            }
            let ratio = similarity(left_norm, right_norm);
            if ratio >= threshold {
                pairs.push(DuplicatePair {
                    left: entries[i].index,
                    right: entries[j].index,
                    ratio,
                    left_head: head(&entries[i].text, 40),
                    right_head: head(&entries[j].text, 40),
                });
            }
        }
    }
    pairs
}

// ---------------------------------------------------------------------------
// 状态快照措辞
// ---------------------------------------------------------------------------

fn version_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"v?\d+\.\d+\.\d+").unwrap())
}

fn count_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\d+\s*(?:条|项|个|例|处|字符|字节|KB|MB|次)").unwrap())
}

fn progress_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new("进行中|当前|已建|已迁出|待迁").unwrap())
}

/// 版本号：手工模拟 `(?<![A-Za-z0-9])v?\d+\.\d+\.\d+(?![0-9])`（Rust regex 不支持环视）。
fn find_version(text: &str) -> Option<String> {
    for m in version_re().find_iter(text) {
        let prev_ok = match text[..m.start()].chars().next_back() {
            Some(c) => !c.is_ascii_alphanumeric(),
            None => true,
        };
        let next_ok = match text[m.end()..].chars().next() {
            Some(c) => !c.is_ascii_digit(),
            None => true,
        };
        if prev_ok && next_ok {
            return Some(m.as_str().to_string());
        }
    }
    None
}

/// 状态快照措辞：写入即腐烂的那类句子。
pub fn find_wording(memory_file: &MemoryFile) -> Vec<WordingHit> {
    let mut hits: Vec<WordingHit> = Vec::new();
    for entry in &memory_file.entries {
        let entry_head = head(&entry.text, 40);
        if let Some(sample) = find_version(&entry.text) {
            hits.push(WordingHit {
                entry: entry.index,
                kind: "版本号",
                sample,
                head: entry_head.clone(),
            });
        }
        if let Some(m) = count_re().find(&entry.text) {
            hits.push(WordingHit {
                entry: entry.index,
                kind: "计数",
                sample: m.as_str().to_string(),
                head: entry_head.clone(),
            });
        }
        if let Some(m) = progress_re().find(&entry.text) {
            hits.push(WordingHit {
                entry: entry.index,
                kind: "进行中",
                sample: m.as_str().to_string(),
                head: entry_head,
            });
        }
    }
    hits
}

// ---------------------------------------------------------------------------
// 盘点与体检
// ---------------------------------------------------------------------------

/// 盘点：逐份条数与体量，外加历史副本的体量。
pub fn inventory(files: &[MemoryFile], memory_dir: &Path) -> InventoryReport {
    let dto: Vec<MemoryFileDto> = files.iter().map(|item| item.to_dto()).collect();
    let totals = Totals {
        files: files.len(),
        entries: files.iter().map(|item| item.entries.len()).sum(),
        chars: files.iter().map(|item| item.chars).sum(),
        bytes: files.iter().map(|item| item.bytes).sum(),
    };
    InventoryReport {
        files: dto,
        totals,
        snapshots: snapshot_junk(memory_dir),
    }
}

/// 体检一份记忆真源。
pub fn lint_file(
    memory_file: &MemoryFile,
    repo_roots: &BTreeMap<String, PathBuf>,
    dup_threshold: f64,
) -> LintReport {
    let (dead, weak, exempt) = check_paths(memory_file, repo_roots);
    let duplicates = find_duplicates(memory_file, dup_threshold);
    let wording = find_wording(memory_file);
    LintReport {
        file: memory_file.path.display().to_string(),
        scope: memory_file.scope.to_string(),
        project: memory_file.project.clone(),
        entries: memory_file.entries.len(),
        ok: dead.is_empty(),
        dead_paths: dead,
        weak_paths: weak,
        exempt_paths: exempt,
        duplicates,
        wording,
    }
}

// ---------------------------------------------------------------------------
// 命令行
// ---------------------------------------------------------------------------

/// `qtcloud-pi memory inventory`
#[derive(Args, Debug)]
pub struct InventoryArgs {
    /// 只看这个项目（缺省全局四份 + 全部项目）
    #[arg(long)]
    pub project: Option<String>,
    /// 输出 JSON（稳定契约）
    #[arg(long)]
    pub json: bool,
}

/// `qtcloud-pi memory lint`
#[derive(Args, Debug)]
pub struct LintArgs {
    /// 只查这个项目
    #[arg(long)]
    pub project: Option<String>,
    /// 仓族根（缺省按 QTCLOUD_PI_REPOS，默认 ~/repos）
    #[arg(long)]
    pub repos: Option<PathBuf>,
    /// 判重复的相似度阈值（缺省 0.90）
    #[arg(long, default_value_t = DEFAULT_DUP_THRESHOLD)]
    pub dup_threshold: f64,
    /// 输出 JSON（稳定契约）
    #[arg(long)]
    pub json: bool,
}

fn kb(size: u64) -> String {
    format!("{:.0} KB", size as f64 / 1024.0)
}

/// 跑 `memory inventory`，返回退出码（0 成功 / 3 找不到记忆真源）。
pub fn run_inventory(args: &InventoryArgs) -> i32 {
    let memory_dir = paths::memory_dir();
    let projects_dir = paths::projects_dir();
    let files = list_memory_files(&memory_dir, &projects_dir, args.project.as_deref());
    if files.is_empty() {
        println!(
            "没找到记忆真源（{} 与 {} 都是空的）。",
            memory_dir.display(),
            projects_dir.display()
        );
        return 3;
    }
    let report = inventory(&files, &memory_dir);
    if args.json {
        let payload = serde_json::json!({
            "schema_version": SCHEMA_VERSION,
            "files": report.files,
            "totals": report.totals,
            "snapshots": report.snapshots,
        });
        println!(
            "{}",
            serde_json::to_string_pretty(&payload).unwrap_or_else(|_| "{}".to_string())
        );
        return 0;
    }
    let total = &report.totals;
    println!(
        "{} 份记忆真源 / {} 条 / {} 字符 / {} 字节",
        total.files,
        total.entries,
        total.chars,
        kb(total.bytes)
    );
    for item in &report.files {
        let label = item.project.clone().unwrap_or_else(|| "全局".to_string());
        println!(
            "  {label:<28} {:>4} 条  {:>7} 字符  {:>8}  {}",
            item.entries,
            item.chars,
            kb(item.bytes),
            item.path
        );
    }
    println!(
        "历史副本（.recovery/.retired/.lock）：{} 个 / {}",
        report.snapshots.count,
        kb(report.snapshots.bytes)
    );
    0
}

/// 跑 `memory lint`，返回退出码（0 无失效 / 1 有失效 / 3 找不到记忆真源）。
pub fn run_lint(args: &LintArgs) -> i32 {
    let memory_dir = paths::memory_dir();
    let projects_dir = paths::projects_dir();
    let files = list_memory_files(&memory_dir, &projects_dir, args.project.as_deref());
    if files.is_empty() {
        println!("没找到记忆真源。");
        return 3;
    }
    let repos_root = match args.repos.as_deref() {
        Some(dir) => dir.to_path_buf(),
        None => paths::repos_root(),
    };
    let roots = find_repo_roots(&repos_root, 4);
    if roots.is_empty() {
        println!(
            "仓族根 {} 下没找到任何仓（.git），路径检查会全部判失效，先核 --repos。",
            repos_root.display()
        );
    }
    let reports: Vec<LintReport> = files
        .iter()
        .map(|item| lint_file(item, &roots, args.dup_threshold))
        .collect();
    let dead_total: usize = reports.iter().map(|r| r.dead_paths.len()).sum();
    let weak_total: usize = reports.iter().map(|r| r.weak_paths.len()).sum();
    let exempt_total: usize = reports.iter().map(|r| r.exempt_paths.len()).sum();
    let dup_total: usize = reports.iter().map(|r| r.duplicates.len()).sum();
    let wording_total: usize = reports.iter().map(|r| r.wording.len()).sum();

    if args.json {
        let payload = serde_json::json!({
            "schema_version": SCHEMA_VERSION,
            "repos_root": repos_root.display().to_string(),
            "repo_roots": roots.len(),
            "summary": {
                "files": reports.len(),
                "dead_paths": dead_total,
                "weak_paths": weak_total,
                "exempt_paths": exempt_total,
                "duplicates": dup_total,
                "wording": wording_total,
            },
            "files": reports,
        });
        println!(
            "{}",
            serde_json::to_string_pretty(&payload).unwrap_or_else(|_| "{}".to_string())
        );
        return if dead_total == 0 { 0 } else { 1 };
    }

    println!(
        "体检 {} 份（仓族根 {}，识别到 {} 个仓）：失效路径 {} / 待确认 {} / 已声明废弃 {} / 近似重复 {} / 快照措辞 {}",
        reports.len(),
        repos_root.display(),
        roots.len(),
        dead_total,
        weak_total,
        exempt_total,
        dup_total,
        wording_total
    );
    for report in &reports {
        if report.ok
            && report.duplicates.is_empty()
            && report.wording.is_empty()
            && report.weak_paths.is_empty()
            && report.exempt_paths.is_empty()
        {
            continue;
        }
        let label = report.project.clone().unwrap_or_else(|| "全局".to_string());
        println!("\n== {} · {} 条 · {}", label, report.entries, report.file);
        for issue in &report.dead_paths {
            println!(
                "  [失效] {}  第 {} 条：{}",
                issue.path, issue.entry, issue.head
            );
        }
        for issue in &report.weak_paths {
            println!(
                "  [待确认] {}  第 {} 条：{}",
                issue.path, issue.entry, issue.head
            );
        }
        for issue in &report.exempt_paths {
            println!(
                "  [已声明废弃] {}  第 {} 条：{}",
                issue.path, issue.entry, issue.head
            );
        }
        for pair in &report.duplicates {
            println!(
                "  [重复] {} ↔ {} 相似 {:.2}：{} / {}",
                pair.left, pair.right, pair.ratio, pair.left_head, pair.right_head
            );
        }
        for hit in &report.wording {
            println!(
                "  [快照措辞] 第 {} 条（{}「{}」）：{}",
                hit.entry, hit.kind, hit.sample, hit.head
            );
        }
    }
    if dead_total > 0 {
        println!("\n失效路径要逐条核实：要么改指针到新位置，要么承认正本已不存在。别整体重写。");
        return 1;
    }
    0
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn sep_join(entries: &[&str]) -> String {
        format!("{}\n", entries.join("\n§\n"))
    }

    fn memory_file_in(tmp: &Path, project: &str, entries: &[&str]) -> MemoryFile {
        let path = tmp.join("MEMORY.md");
        fs::write(&path, sep_join(entries)).unwrap();
        load_memory_file(&path, "project", Some(project.to_string()))
    }

    fn fake_repos(tmp: &Path) -> BTreeMap<String, PathBuf> {
        let alpha = tmp.join("alpha");
        fs::create_dir_all(alpha.join("docs")).unwrap();
        fs::write(alpha.join("docs").join("a.md"), "x").unwrap();
        fs::create_dir_all(alpha.join("src")).unwrap();
        fs::create_dir_all(alpha.join(".git")).unwrap();

        let beta = tmp.join("beta");
        fs::create_dir_all(beta.join("src")).unwrap();
        fs::write(beta.join("src").join("b.py"), "x").unwrap();
        fs::create_dir_all(beta.join(".git")).unwrap();

        let mut roots = BTreeMap::new();
        roots.insert("alpha".to_string(), alpha);
        roots.insert("beta".to_string(), beta);
        roots
    }

    #[test]
    fn test_split_entries_recognizes_single_line_separator() {
        let path = PathBuf::from("MEMORY.md");
        let text = "第一条\n补充行\n\n§\n第二条\n\n§\n\n§\n第三条\n";
        let entries = split_entries(text, &path);
        let indexes: Vec<usize> = entries.iter().map(|e| e.index).collect();
        assert_eq!(indexes, vec![1, 2, 3]);
        assert_eq!(entries[0].text, "第一条\n补充行");
        assert_eq!(entries[1].text, "第二条");
    }

    #[test]
    fn test_blank_line_does_not_split_entries() {
        let path = PathBuf::from("MEMORY.md");
        let text = "第一条\n\n第二条\n\n第三条\n";
        let entries = split_entries(text, &path);
        assert_eq!(entries.len(), 1);
    }

    #[test]
    fn test_entry_count_equals_separator_plus_one() {
        let tmp = tempdir().unwrap();
        let file = memory_file_in(tmp.path(), "alpha", &["a", "b", "c", "d"]);
        assert_eq!(file.entries.len(), 4);
        let text = fs::read_to_string(tmp.path().join("MEMORY.md")).unwrap();
        assert_eq!(text.matches("\n§\n").count(), 3);
    }

    #[test]
    fn test_path_verdicts_three_tiers() {
        let tmp = tempdir().unwrap();
        let repos = fake_repos(tmp.path());
        let file = memory_file_in(
            tmp.path(),
            "alpha",
            &[
                "指针在 `docs/a.md` 里",
                "只有 beta 有 `src/b.py`",
                "这条指向 `docs/gone.md`：首段在、整条不在",
                "这条指向 `packages/gone.md`：首段在任何仓下都没有",
            ],
        );
        let (dead, weak, exempt) = check_paths(&file, &repos);
        let weak_paths: HashSet<String> = weak.iter().map(|i| i.path.clone()).collect();
        assert_eq!(
            weak_paths,
            HashSet::from(["src/b.py".to_string(), "docs/gone.md".to_string()])
        );
        assert_eq!(dead.len(), 1);
        assert_eq!(dead[0].path, "packages/gone.md");
        assert_eq!(dead[0].entry, 4);
        assert!(exempt.is_empty());
    }

    #[test]
    fn test_only_missing_head_is_dead() {
        let tmp = tempdir().unwrap();
        let repos = fake_repos(tmp.path());
        let file = memory_file_in(
            tmp.path(),
            "alpha",
            &["cargo quirks：`src/bin/` 每个文件是独立可执行"],
        );
        let (dead, weak, _exempt) = check_paths(&file, &repos);
        assert!(dead.is_empty());
        assert_eq!(weak.len(), 1);
        assert_eq!(weak[0].path, "src/bin/");
    }

    #[test]
    fn test_declared_tombstone_is_exempt() {
        let tmp = tempdir().unwrap();
        let repos = fake_repos(tmp.path());
        let file = memory_file_in(
            tmp.path(),
            "alpha",
            &[
                "旧路径 `assets/memory/README.md` 已不存在，勿再引用",
                "`examples/memory-factory/` 待搬",
            ],
        );
        let (dead, _weak, exempt) = check_paths(&file, &repos);
        assert!(dead.is_empty());
        let exempt_paths: HashSet<String> = exempt.iter().map(|i| i.path.clone()).collect();
        assert_eq!(
            exempt_paths,
            HashSet::from([
                "assets/memory/README.md".to_string(),
                "examples/memory-factory/".to_string()
            ])
        );
    }

    #[test]
    fn test_template_paths_are_not_checked() {
        let tmp = tempdir().unwrap();
        let repos = fake_repos(tmp.path());
        let file = memory_file_in(
            tmp.path(),
            "alpha",
            &["图谱在 `data/profile/<集>/index.ttl`，校验看 `docs/{项目}/x.md`"],
        );
        let (dead, weak, exempt) = check_paths(&file, &repos);
        assert!(dead.is_empty() && weak.is_empty() && exempt.is_empty());
    }

    #[test]
    fn test_near_duplicates_pairing() {
        let tmp = tempdir().unwrap();
        let first = "图谱与档案一致性定则：档案是正本，图谱是索引，对不上改图谱不改档案。";
        let second = "图谱与档案一致性定则：档案是正本、图谱是索引，对不上就改图谱，不改档案。";
        let file = memory_file_in(
            tmp.path(),
            "alpha",
            &[first, second, "完全不同的另一条：标题口味要直白。"],
        );
        let pairs = find_duplicates(&file, 0.85);
        assert_eq!(pairs.len(), 1);
        let (left, right) = (pairs[0].left, pairs[0].right);
        assert!(left != right && (left == 1 && right == 2));
    }

    #[test]
    fn test_wording_detects_version_and_count() {
        let tmp = tempdir().unwrap();
        let file = memory_file_in(
            tmp.path(),
            "alpha",
            &[
                "当前 56 项测试全绿",
                "pi 版本 v0.52.1 已装好",
                "工具坑：pgrep 会命中自己那条命令行",
            ],
        );
        let hits = find_wording(&file);
        let kinds: HashSet<&str> = hits.iter().map(|h| h.kind).collect();
        for expected in ["计数", "版本号", "进行中"] {
            assert!(kinds.contains(expected), "missing kind {expected}");
        }
        assert!(hits.iter().all(|h| h.entry == 1 || h.entry == 2));
    }

    #[test]
    fn test_snapshot_junk_counts_size() {
        let tmp = tempdir().unwrap();
        fs::write(
            tmp.path().join(".MEMORY.md.recovery-1-abc"),
            "x".repeat(100),
        )
        .unwrap();
        fs::write(tmp.path().join(".USER.md.retired-2-def"), "y".repeat(50)).unwrap();
        fs::write(tmp.path().join("MEMORY.md.lock"), "").unwrap();
        fs::write(tmp.path().join("MEMORY.md"), "正文").unwrap();
        let junk = snapshot_junk(tmp.path());
        assert_eq!(junk.count, 3);
        assert_eq!(junk.bytes, 150);
    }

    #[test]
    fn test_repo_roots_only_with_git() {
        let tmp = tempdir().unwrap();
        fs::create_dir_all(tmp.path().join("repo-a").join(".git")).unwrap();
        fs::create_dir_all(tmp.path().join("not-a-repo").join("sub")).unwrap();
        fs::create_dir_all(tmp.path().join("repo-a").join("node_modules").join(".git")).unwrap();
        let roots = find_repo_roots(tmp.path(), 4);
        let names: HashSet<String> = roots.keys().cloned().collect();
        assert_eq!(names, HashSet::from(["repo-a".to_string()]));
    }

    #[test]
    fn test_inventory_summary_and_json_contract() {
        let tmp = tempdir().unwrap();
        let file = memory_file_in(tmp.path(), "alpha", &["a", "b"]);
        let report = inventory(&[file], tmp.path());
        assert_eq!(report.totals.files, 1);
        assert_eq!(report.totals.entries, 2);
        let payload = serde_json::to_string(&report).unwrap();
        let value: serde_json::Value = serde_json::from_str(&payload).unwrap();
        assert_eq!(value["totals"]["entries"], 2);
    }

    #[test]
    fn test_lint_report_serializable() {
        let tmp = tempdir().unwrap();
        let repos = fake_repos(tmp.path());
        let file = memory_file_in(
            tmp.path(),
            "alpha",
            &["`packages/gone.md` 与 `docs/a.md`", "当前 12 条"],
        );
        let report = lint_file(&file, &repos, DEFAULT_DUP_THRESHOLD);
        assert!(!report.ok);
        let value = serde_json::to_value(&report).unwrap();
        assert_eq!(value["dead_paths"][0]["path"], "packages/gone.md");
        assert_eq!(value["wording"][0]["kind"], "计数");
    }
}
