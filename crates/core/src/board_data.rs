//! Persistent per-board data: key/value JSON, files and a SQLite database, for boards that need to keep state
//! across refreshes and rollbacks (the HTML is replaced, `data/` never is).
//!
//! Layout: `<root>/boards/<boardId>/data/data.sqlite` (created lazily on the first write; reads on a board that
//! has no data return empty results and create nothing) and `<root>/boards/<boardId>/data/files/<name>`. The
//! reserved tables `freddai_kv` and `freddai_files` live in that database; SQL run by a board cannot see or touch
//! any table named `freddai_*`. Deleting the board removes `boards/<id>/` and so the data with it.
//!
//! Every operation takes a per-board mutex, so a board window and a dashboard widget on the same board never
//! interleave. A failed operation logs `ev=board_data_failed board=<id> op=<op> reason=<why>` and returns the same
//! human-readable reason to the caller.

use crate::boards;
use crate::google::store::write_atomic;
use crate::runtime::Runtime;
use base64::Engine;
use rusqlite::{
    hooks::{AuthAction, AuthContext, Authorization},
    params_from_iter,
    types::{Value as Sql, ValueRef},
    Connection, OpenFlags,
};
use serde_json::{json, Map, Value};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};

type R<T> = Result<T, String>;

pub const MAX_KEY_CHARS: usize = 200;
pub const MAX_VALUE_BYTES: usize = 1024 * 1024;
/// Largest stored file. A phone reads a file through the encrypted relay, whose reply cap is 16 MiB of hex
/// ciphertext (about 6 MiB of base64-in-JSON), so anything bigger could be saved on the Mac but never shown on
/// the phone. 5 MiB (6.7 MB of base64) fits with room for the envelope.
pub const MAX_FILE_BYTES: u64 = 5 * 1024 * 1024;
/// Files plus database, per board.
pub const MAX_TOTAL_BYTES: u64 = 250 * 1024 * 1024;
pub const MAX_ROWS: usize = 5000;
const SQL_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_NAME_CHARS: usize = 200;
const MAX_TYPE_CHARS: usize = 200;
const DEFAULT_TYPE: &str = "application/octet-stream";

pub const OPS: &[&str] = &[
    "get",
    "set",
    "delete",
    "list",
    "sql",
    "file_save",
    "file_load",
    "file_list",
    "file_delete",
    "usage",
];

// ------------------------------------------------------------------ locking

fn mutexes() -> &'static Mutex<HashMap<String, Arc<Mutex<()>>>> {
    static M: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
    M.get_or_init(Default::default)
}

/// The mutex serialising every data operation (and the deletion) of one board.
pub(crate) fn board_mutex(id: &str) -> Arc<Mutex<()>> {
    mutexes()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry(id.to_owned())
        .or_default()
        .clone()
}

struct Store {
    dir: PathBuf,
}

/// Runs `f` on the board's data store with the board's mutex held. Unknown board -> error.
fn with_store<T>(rt: &Runtime, id: &str, f: impl FnOnce(&Store) -> R<T>) -> R<T> {
    let root = rt.root_dir();
    let board_dir = boards::existing_board_dir(&root, id)?;
    let m = board_mutex(id);
    let _g = m.lock().unwrap_or_else(|e| e.into_inner());
    // Deleted between the lookup and the lock: do not resurrect the folder.
    if !board_dir.is_dir() {
        return Err(format!("No board with id {id}"));
    }
    f(&Store {
        dir: board_dir.join("data"),
    })
}

// ------------------------------------------------------------------ helpers

fn mb(bytes: u64) -> String {
    // Rounded up, so a size just over a limit never prints as the limit itself.
    format!(
        "{:.1} MB",
        (bytes as f64 / 1_048_576.0 * 10.0).ceil() / 10.0
    )
}

fn dir_size(dir: &Path) -> u64 {
    let Ok(rd) = fs::read_dir(dir) else { return 0 };
    rd.flatten()
        .map(|e| match e.metadata() {
            Ok(m) if m.is_dir() => dir_size(&e.path()),
            Ok(m) => m.len(),
            Err(_) => 0,
        })
        .sum()
}

fn db_err(what: &str, e: rusqlite::Error) -> String {
    format!("{what}: {e}")
}

fn check_key(key: &str) -> R<()> {
    let n = key.chars().count();
    if n == 0 || n > MAX_KEY_CHARS {
        return Err(format!(
            "key must be 1 to {MAX_KEY_CHARS} characters (got {n})"
        ));
    }
    Ok(())
}

fn check_name(name: &str) -> R<()> {
    let n = name.chars().count();
    if n == 0 || n > MAX_NAME_CHARS {
        return Err(format!(
            "file name must be 1 to {MAX_NAME_CHARS} characters (got {n})"
        ));
    }
    if name.starts_with('.') {
        return Err(format!(
            "file name \"{name}\" must not start with a dot (this also rules out \".\" and \"..\")"
        ));
    }
    if let Some(c) = name.chars().find(|c| {
        matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control()
    }) {
        return Err(format!(
            "file name \"{name}\" must not contain {} (no slashes, NUL or control characters, and none of : * ? \" < > |): files are flat, there are no folders",
            if c.is_control() { "a control character".to_owned() } else { format!("\"{c}\"") }
        ));
    }
    if name.ends_with('.') || name.ends_with(' ') {
        return Err(format!(
            "file name \"{name}\" must not end with a dot or a space"
        ));
    }
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.as_bytes()[3].is_ascii_digit()
            && stem.as_bytes()[3] != b'0');
    if reserved {
        return Err(format!(
            "file name \"{name}\" is a reserved device name on Windows"
        ));
    }
    Ok(())
}

fn check_type(t: &str) -> R<()> {
    if t.is_empty() || t.chars().count() > MAX_TYPE_CHARS || t.chars().any(|c| c.is_control()) {
        return Err(format!(
            "type must be 1 to {MAX_TYPE_CHARS} printable characters, like \"image/png\""
        ));
    }
    Ok(())
}

fn str_of<'a>(p: &'a Value, key: &str) -> R<&'a str> {
    p[key]
        .as_str()
        .ok_or_else(|| format!("missing {key} (a string)"))
}

// ------------------------------------------------------------------ store

impl Store {
    fn db_path(&self) -> PathBuf {
        self.dir.join("data.sqlite")
    }
    fn files_dir(&self) -> PathBuf {
        self.dir.join("files")
    }
    fn file_path(&self, name: &str) -> PathBuf {
        self.files_dir().join(name)
    }
    fn usage(&self) -> u64 {
        dir_size(&self.dir)
    }

    /// Opens (creating the folder, database and reserved tables if needed) for writing, capped so the database
    /// can never grow past what the files leave of the board's quota.
    fn open_rw(&self) -> R<Connection> {
        fs::create_dir_all(&self.dir)
            .map_err(|e| format!("Cannot create {}: {e}", self.dir.display()))?;
        let conn = Connection::open(self.db_path()).map_err(|e| db_err("open data", e))?;
        conn.busy_timeout(Duration::from_secs(5))
            .map_err(|e| db_err("open data", e))?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS freddai_kv(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS freddai_files(name TEXT PRIMARY KEY COLLATE NOCASE, type TEXT NOT NULL, size INTEGER NOT NULL, updated_at INTEGER NOT NULL);",
        )
        .map_err(|e| db_err("open data", e))?;
        self.cap_db(&conn)?;
        Ok(conn)
    }

    fn cap_db(&self, conn: &Connection) -> R<()> {
        let page: i64 = conn
            .query_row("PRAGMA page_size", [], |r| r.get(0))
            .map_err(|e| db_err("open data", e))?;
        let count: i64 = conn
            .query_row("PRAGMA page_count", [], |r| r.get(0))
            .map_err(|e| db_err("open data", e))?;
        let files = dir_size(&self.files_dir());
        let allowed = (MAX_TOTAL_BYTES.saturating_sub(files) as i64 / page.max(1)).max(count);
        conn.query_row(&format!("PRAGMA max_page_count = {allowed}"), [], |r| {
            r.get::<_, i64>(0)
        })
        .map_err(|e| db_err("open data", e))?;
        Ok(())
    }

    /// Opens an existing database, or `None` when the board has stored nothing yet.
    fn open_existing(&self) -> R<Option<Connection>> {
        if !self.db_path().is_file() {
            return Ok(None);
        }
        let conn = Connection::open_with_flags(self.db_path(), OpenFlags::SQLITE_OPEN_READ_WRITE)
            .map_err(|e| db_err("open data", e))?;
        conn.busy_timeout(Duration::from_secs(5))
            .map_err(|e| db_err("open data", e))?;
        Ok(Some(conn))
    }

    // ---- key/value

    fn get(&self, key: &str) -> R<Value> {
        check_key(key)?;
        let Some(conn) = self.open_existing()? else {
            return Ok(json!({"value": null}));
        };
        let raw: Option<String> =
            match conn.query_row("SELECT value FROM freddai_kv WHERE key = ?1", [key], |r| {
                r.get(0)
            }) {
                Ok(v) => Some(v),
                Err(rusqlite::Error::QueryReturnedNoRows) => None,
                Err(e) => return Err(db_err("read key", e)),
            };
        match raw {
            None => Ok(json!({"value": null})),
            Some(t) => Ok(
                json!({"value": serde_json::from_str::<Value>(&t).map_err(|e| format!("stored value of {key} is not valid JSON ({e})"))?}),
            ),
        }
    }

    fn set(&self, key: &str, value: &Value) -> R<Value> {
        check_key(key)?;
        let text = serde_json::to_string(value).map_err(|e| e.to_string())?;
        if text.len() > MAX_VALUE_BYTES {
            return Err(format!(
                "value too large: {key} is {}, limit {} per key (store big things as a file)",
                mb(text.len() as u64),
                mb(MAX_VALUE_BYTES as u64)
            ));
        }
        let conn = self.open_rw()?;
        let now = boards::now_ms();
        conn.execute(
            "INSERT INTO freddai_kv(key, value, updated_at) VALUES(?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            rusqlite::params![key, text, now],
        )
        .map_err(|e| self.write_err("save key", e))?;
        Ok(json!({"key": key, "updatedAt": now}))
    }

    fn delete(&self, key: &str) -> R<Value> {
        check_key(key)?;
        let Some(conn) = self.open_existing()? else {
            return Ok(json!({"deleted": false}));
        };
        let n = conn
            .execute("DELETE FROM freddai_kv WHERE key = ?1", [key])
            .map_err(|e| db_err("delete key", e))?;
        Ok(json!({"deleted": n > 0}))
    }

    fn list(&self, prefix: &str) -> R<Value> {
        let Some(conn) = self.open_existing()? else {
            return Ok(json!({"items": []}));
        };
        let mut stmt = conn
            .prepare("SELECT key, updated_at FROM freddai_kv WHERE substr(key, 1, length(?1)) = ?1 ORDER BY key")
            .map_err(|e| db_err("list keys", e))?;
        let items = stmt
            .query_map([prefix], |r| {
                Ok(json!({"key": r.get::<_, String>(0)?, "updatedAt": r.get::<_, i64>(1)?}))
            })
            .and_then(|rows| rows.collect::<Result<Vec<_>, _>>())
            .map_err(|e| db_err("list keys", e))?;
        Ok(json!({"items": items}))
    }

    fn write_err(&self, what: &str, e: rusqlite::Error) -> String {
        if let rusqlite::Error::SqliteFailure(f, _) = &e {
            if f.code == rusqlite::ErrorCode::DiskFull {
                return format!(
                    "{what}: board data is full ({} of {} used); delete files or rows first",
                    mb(self.usage()),
                    mb(MAX_TOTAL_BYTES)
                );
            }
        }
        db_err(what, e)
    }

    // ---- files

    fn file_meta(&self, conn: &Connection, name: &str) -> R<Option<(String, String, u64, i64)>> {
        match conn.query_row(
            "SELECT name, type, size, updated_at FROM freddai_files WHERE name = ?1",
            [name],
            |r| Ok((r.get(0)?, r.get(1)?, r.get::<_, i64>(2)? as u64, r.get(3)?)),
        ) {
            Ok(v) => Ok(Some(v)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(db_err("read file info", e)),
        }
    }

    fn file_save(&self, name: &str, bytes: &[u8], ty: Option<&str>) -> R<Value> {
        check_name(name)?;
        let ty = ty.unwrap_or(DEFAULT_TYPE);
        check_type(ty)?;
        if bytes.len() as u64 > MAX_FILE_BYTES {
            return Err(too_large(name, bytes.len() as u64));
        }
        let conn = self.open_rw()?;
        let existing = self.file_meta(&conn, name)?;
        let old = existing.as_ref().map_or(0, |m| m.2);
        let total = self.usage();
        if total - old.min(total) + bytes.len() as u64 > MAX_TOTAL_BYTES {
            return Err(format!(
                "board data limit reached: saving {name} ({}) would take this board to {}, limit {}",
                mb(bytes.len() as u64),
                mb(total - old.min(total) + bytes.len() as u64),
                mb(MAX_TOTAL_BYTES)
            ));
        }
        write_atomic(&self.file_path(name), bytes, true)?;
        let now = boards::now_ms();
        let saved = conn.execute(
            "INSERT INTO freddai_files(name, type, size, updated_at) VALUES(?1, ?2, ?3, ?4)
             ON CONFLICT(name) DO UPDATE SET name = excluded.name, type = excluded.type, size = excluded.size, updated_at = excluded.updated_at",
            rusqlite::params![name, ty, bytes.len() as i64, now],
        );
        if let Err(e) = saved {
            if existing.is_none() {
                let _ = fs::remove_file(self.file_path(name));
            }
            return Err(self.write_err("save file info", e));
        }
        // A different-case name replaced by this one (case-insensitive names): drop the old file name.
        if let Some((old_name, ..)) = existing.filter(|m| m.0 != name) {
            let _ = fs::remove_file(self.file_path(&old_name));
        }
        Ok(json!({"name": name, "size": bytes.len(), "type": ty, "updatedAt": now}))
    }

    /// `(type, size, updatedAt, absolute path)` of a stored file, `None` when there is no such file.
    fn file_info(&self, name: &str) -> R<Option<(String, String, u64, i64, PathBuf)>> {
        check_name(name)?;
        let Some(conn) = self.open_existing()? else {
            return Ok(None);
        };
        let Some((stored, ty, size, at)) = self.file_meta(&conn, name)? else {
            return Ok(None);
        };
        let path = self.file_path(&stored);
        if !path.is_file() {
            return Err(format!(
                "stored file {stored} is listed but missing on disk ({})",
                path.display()
            ));
        }
        Ok(Some((stored, ty, size, at, path)))
    }

    fn file_load(&self, name: &str) -> R<Value> {
        let Some((stored, ty, size, at, path)) = self.file_info(name)? else {
            return Ok(Value::Null);
        };
        let bytes = fs::read(&path).map_err(|e| format!("Cannot read {}: {e}", path.display()))?;
        Ok(
            json!({"name": stored, "size": size, "type": ty, "updatedAt": at,
            "base64": base64::engine::general_purpose::STANDARD.encode(bytes)}),
        )
    }

    fn file_list(&self) -> R<Value> {
        let Some(conn) = self.open_existing()? else {
            return Ok(json!({"files": []}));
        };
        let mut stmt = conn
            .prepare("SELECT name, type, size, updated_at FROM freddai_files ORDER BY name")
            .map_err(|e| db_err("list files", e))?;
        let files = stmt
            .query_map([], |r| {
                Ok(
                    json!({"name": r.get::<_, String>(0)?, "type": r.get::<_, String>(1)?,
                    "size": r.get::<_, i64>(2)?, "updatedAt": r.get::<_, i64>(3)?}),
                )
            })
            .and_then(|rows| rows.collect::<Result<Vec<_>, _>>())
            .map_err(|e| db_err("list files", e))?;
        Ok(json!({"files": files}))
    }

    fn file_delete(&self, name: &str) -> R<Value> {
        check_name(name)?;
        let Some(conn) = self.open_existing()? else {
            return Ok(json!({"deleted": false}));
        };
        let Some((stored, ..)) = self.file_meta(&conn, name)? else {
            return Ok(json!({"deleted": false}));
        };
        conn.execute("DELETE FROM freddai_files WHERE name = ?1", [name])
            .map_err(|e| db_err("delete file", e))?;
        match fs::remove_file(self.file_path(&stored)) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("Cannot delete file {stored}: {e}")),
        }
        Ok(json!({"deleted": true}))
    }

    // ---- sql

    fn sql(&self, query: &str, params: &[Value]) -> R<Value> {
        reject_unsupported(query)?;
        let vals: Vec<Sql> = params.iter().map(to_sql).collect();
        // A board with no database yet: read-only statements run against an empty in-memory one (so "no such
        // table" answers are real and nothing is created); a write creates the database.
        if !self.db_path().is_file() {
            let mem = Connection::open_in_memory().map_err(|e| db_err("sql", e))?;
            let flag = Arc::new(AtomicBool::new(false));
            guard(&mem, flag.clone());
            let readonly = mem
                .prepare(query)
                .map(|s| s.readonly())
                .map_err(|e| sql_err(e, &flag, self))?;
            if readonly {
                return run(&mem, query, &vals, &flag, self);
            }
        }
        let conn = self.open_rw()?;
        let flag = Arc::new(AtomicBool::new(false));
        guard(&conn, flag.clone());
        run(&conn, query, &vals, &flag, self)
    }
}

fn too_large(name: &str, size: u64) -> String {
    format!(
        "file too large: {name} is {}, limit {} per file",
        mb(size),
        mb(MAX_FILE_BYTES)
    )
}

// ------------------------------------------------------------------ sql guard

/// The statement text a board may not run at all. VACUUM is out because `VACUUM INTO 'path'` writes anywhere.
fn reject_unsupported(query: &str) -> R<()> {
    let mut s = query.trim_start();
    loop {
        if let Some(rest) = s.strip_prefix("--") {
            s = rest.split_once('\n').map_or("", |x| x.1).trim_start();
        } else if let Some(rest) = s.strip_prefix("/*") {
            s = rest.split_once("*/").map_or("", |x| x.1).trim_start();
        } else {
            break;
        }
    }
    if s.is_empty() {
        return Err("sql: the query is empty".into());
    }
    if s.get(..6).is_some_and(|w| w.eq_ignore_ascii_case("vacuum")) {
        return Err("sql: VACUUM is not allowed (VACUUM INTO can write outside the board)".into());
    }
    Ok(())
}

/// `s` without leading whitespace, `;` and SQL comments.
fn skip_trivia(mut s: &str) -> &str {
    loop {
        s = s.trim_start_matches(|c: char| c.is_whitespace() || c == ';');
        if let Some(rest) = s.strip_prefix("--") {
            s = rest.split_once('\n').map_or("", |x| x.1);
        } else if let Some(rest) = s.strip_prefix("/*") {
            s = rest.split_once("*/").map_or("", |x| x.1);
        } else {
            return s;
        }
    }
}

/// Errors when `query` holds anything after its first statement (rusqlite itself does not refuse that).
fn single_statement(conn: &Connection, query: &str) -> R<()> {
    let sql =
        std::ffi::CString::new(query).map_err(|_| "sql: the query contains a NUL character")?;
    let mut tail_off = None;
    // SAFETY: the handle is valid for the borrow of `conn`; the statement is finalized before returning and the
    // tail pointer points into `sql`, which outlives it.
    unsafe {
        let mut stmt: *mut rusqlite::ffi::sqlite3_stmt = std::ptr::null_mut();
        let mut tail: *const std::os::raw::c_char = std::ptr::null();
        let rc = rusqlite::ffi::sqlite3_prepare_v2(
            conn.handle(),
            sql.as_ptr(),
            -1,
            &mut stmt,
            &mut tail,
        );
        if rc == rusqlite::ffi::SQLITE_OK && !tail.is_null() {
            tail_off = Some(tail.offset_from(sql.as_ptr()) as usize);
        }
        if !stmt.is_null() {
            rusqlite::ffi::sqlite3_finalize(stmt);
        }
    }
    if let Some(off) = tail_off {
        if !skip_trivia(query.get(off..).unwrap_or("")).is_empty() {
            return Err("sql: exactly one statement per call; this query has more than one (run them as separate calls)".into());
        }
    }
    Ok(())
}

fn reserved(table: &str) -> bool {
    table.len() >= 8 && table[..8].eq_ignore_ascii_case("freddai_")
}

fn authorize(ctx: AuthContext<'_>) -> Authorization {
    use AuthAction::*;
    let table = match ctx.action {
        Attach { .. } | Detach { .. } => return Authorization::Deny,
        Pragma { pragma_name, .. } => {
            return if ["table_info", "table_list", "index_list", "table_xinfo"]
                .iter()
                .any(|p| pragma_name.eq_ignore_ascii_case(p))
            {
                Authorization::Allow
            } else {
                Authorization::Deny
            }
        }
        Function { function_name } => {
            return if ["load_extension", "fts3_tokenizer"]
                .iter()
                .any(|f| function_name.eq_ignore_ascii_case(f))
            {
                Authorization::Deny
            } else {
                Authorization::Allow
            }
        }
        // sqlite_master is written internally by CREATE/DROP/ALTER, so those actions on it must pass; SQLite itself
        // refuses a direct UPDATE/INSERT/DELETE ("may not be modified") because writable_schema is a denied PRAGMA.
        Read { table_name, .. }
        | Insert { table_name }
        | Update { table_name, .. }
        | Delete { table_name }
        | CreateTable { table_name }
        | CreateTempTable { table_name }
        | DropTable { table_name }
        | DropTempTable { table_name }
        | CreateIndex { table_name, .. }
        | CreateTempIndex { table_name, .. }
        | DropIndex { table_name, .. }
        | DropTempIndex { table_name, .. }
        | CreateTrigger { table_name, .. }
        | CreateTempTrigger { table_name, .. }
        | DropTrigger { table_name, .. }
        | DropTempTrigger { table_name, .. }
        | AlterTable { table_name, .. }
        | Analyze { table_name }
        | CreateVtable { table_name, .. }
        | DropVtable { table_name, .. } => table_name,
        CreateView { view_name }
        | CreateTempView { view_name }
        | DropView { view_name }
        | DropTempView { view_name } => view_name,
        Reindex { index_name } => index_name,
        _ => return Authorization::Allow,
    };
    if reserved(table) {
        Authorization::Deny
    } else {
        Authorization::Allow
    }
}

/// Installs the authorizer and the 5 second abort on a connection that runs board SQL.
fn guard(conn: &Connection, timed_out: Arc<AtomicBool>) {
    conn.authorizer(Some(authorize));
    let start = Instant::now();
    conn.progress_handler(
        1000,
        Some(move || {
            let over = start.elapsed() > SQL_TIMEOUT;
            if over {
                timed_out.store(true, Ordering::Relaxed);
            }
            over
        }),
    );
}

fn to_sql(v: &Value) -> Sql {
    match v {
        Value::Null => Sql::Null,
        Value::Bool(b) => Sql::Integer(*b as i64),
        Value::Number(n) => n
            .as_i64()
            .map(Sql::Integer)
            .unwrap_or_else(|| Sql::Real(n.as_f64().unwrap_or(0.0))),
        Value::String(s) => Sql::Text(s.clone()),
        other => Sql::Text(other.to_string()),
    }
}

fn from_sql(v: ValueRef<'_>) -> Value {
    match v {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => json!(i),
        ValueRef::Real(f) => serde_json::Number::from_f64(f).map_or(Value::Null, Value::Number),
        ValueRef::Text(t) => Value::String(String::from_utf8_lossy(t).into_owned()),
        ValueRef::Blob(b) => {
            json!({"$base64": base64::engine::general_purpose::STANDARD.encode(b)})
        }
    }
}

fn sql_err(e: rusqlite::Error, timed_out: &AtomicBool, store: &Store) -> String {
    if timed_out.load(Ordering::Relaxed) {
        return format!(
            "sql: the statement ran longer than {} s and was aborted",
            SQL_TIMEOUT.as_secs()
        );
    }
    match &e {
        rusqlite::Error::MultipleStatement => {
            "sql: exactly one statement per call; this query has more than one (run them as separate calls)".into()
        }
        rusqlite::Error::SqliteFailure(f, msg) => match f.code {
            rusqlite::ErrorCode::AuthorizationForStatementDenied => "sql: not authorized: ATTACH/DETACH, PRAGMAs other than table_info/table_list/index_list/table_xinfo, and tables named freddai_* are not allowed".into(),
            rusqlite::ErrorCode::DiskFull => store.write_err("sql", e),
            _ if msg.as_deref() == Some("not authorized") => "sql: not authorized: ATTACH/DETACH, PRAGMAs other than table_info/table_list/index_list/table_xinfo, and tables named freddai_* are not allowed".into(),
            _ => format!("sql: {e}"),
        },
        _ => format!("sql: {e}"),
    }
}

fn run(conn: &Connection, query: &str, vals: &[Sql], flag: &AtomicBool, store: &Store) -> R<Value> {
    let fail = |e| sql_err(e, flag, store);
    single_statement(conn, query)?;
    let mut stmt = conn.prepare(query).map_err(fail)?;
    let readonly = stmt.readonly();
    let columns: Vec<String> = {
        let mut seen: HashMap<String, usize> = HashMap::new();
        stmt.column_names()
            .into_iter()
            .map(|c| {
                let n = seen.entry(c.to_owned()).or_insert(0);
                *n += 1;
                if *n == 1 {
                    c.to_owned()
                } else {
                    format!("{c}_{n}")
                }
            })
            .collect()
    };
    let mut rows_out: Vec<Value> = Vec::new();
    {
        let mut rows = stmt.query(params_from_iter(vals.iter())).map_err(fail)?;
        while let Some(row) = rows.next().map_err(fail)? {
            if rows_out.len() >= MAX_ROWS {
                return Err(format!(
                    "sql: the result has more than {MAX_ROWS} rows; add a LIMIT or narrow the query"
                ));
            }
            let mut o = Map::new();
            for (i, c) in columns.iter().enumerate() {
                o.insert(c.clone(), from_sql(row.get_ref(i).map_err(fail)?));
            }
            rows_out.push(Value::Object(o));
        }
    }
    drop(stmt);
    let (changes, last) = if readonly {
        (0, 0)
    } else {
        (conn.changes(), conn.last_insert_rowid())
    };
    Ok(json!({"columns": columns, "rows": rows_out, "changes": changes, "lastInsertRowid": last}))
}

// ------------------------------------------------------------------ entry points

fn log_failure(rt: &Runtime, id: &str, op: &str, reason: &str) {
    let line = format!("ev=board_data_failed board={id:?} op={op:?} reason={reason:?}");
    #[cfg(test)]
    tests::LOG.with(|l| l.borrow_mut().push(line.clone()));
    crate::runtime::preferences_log(&rt.root_dir(), &line);
}

fn logged<T>(rt: &Runtime, id: &str, op: &str, r: R<T>) -> R<T> {
    if let Err(e) = &r {
        log_failure(rt, id, op, e);
    }
    r
}

/// The `boards_data` host method: `{id, op, ...args}`.
pub fn host_call(rt: &Runtime, p: &Value) -> R<Value> {
    let id = p["id"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("missing id")?;
    let op = p["op"].as_str().unwrap_or("");
    let r = op_call(rt, id, op, p);
    logged(rt, id, if op.is_empty() { "?" } else { op }, r)
}

fn op_call(rt: &Runtime, id: &str, op: &str, p: &Value) -> R<Value> {
    if !OPS.contains(&op) {
        return Err(format!(
            "unknown op \"{op}\": supply op as one of {}",
            OPS.join(", ")
        ));
    }
    with_store(rt, id, |s| match op {
        "get" => s.get(str_of(p, "key")?),
        "set" => {
            if p.get("value").is_none() {
                return Err("missing value (any JSON)".into());
            }
            s.set(str_of(p, "key")?, &p["value"])
        }
        "delete" => s.delete(str_of(p, "key")?),
        "list" => s.list(p["prefix"].as_str().unwrap_or("")),
        "sql" => {
            let params = match &p["params"] {
                Value::Null => &[][..],
                Value::Array(a) => a.as_slice(),
                _ => return Err("params must be an array".into()),
            };
            s.sql(str_of(p, "query")?, params)
        }
        "file_save" => {
            let name = str_of(p, "name")?;
            check_name(name)?;
            let b64 = str_of(p, "base64")?.trim();
            // Refuse before decoding so a huge payload never allocates.
            let approx = (b64.len() as u64 / 4) * 3;
            if approx > MAX_FILE_BYTES + 3 {
                return Err(too_large(name, approx));
            }
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(b64)
                .map_err(|e| format!("base64 is not valid ({e})"))?;
            s.file_save(name, &bytes, p["type"].as_str().filter(|t| !t.is_empty()))
        }
        "file_load" => s.file_load(str_of(p, "name")?),
        "file_list" => s.file_list(),
        "file_delete" => s.file_delete(str_of(p, "name")?),
        _ => Ok(json!({"bytes": s.usage(), "limitBytes": MAX_TOTAL_BYTES})),
    })
}

/// Agent path (MCP): stored file info with its absolute path, `None` when missing.
pub fn file_path(rt: &Runtime, id: &str, name: &str) -> R<Option<Value>> {
    let r = with_store(rt, id, |s| {
        Ok(s.file_info(name)?.map(|(n, ty, size, at, path)| {
            json!({"name": n, "type": ty, "size": size, "updatedAt": at, "path": path.display().to_string()})
        }))
    });
    logged(rt, id, "file_read", r)
}

/// Agent path (MCP): save bytes already read from a local file.
pub fn file_write(rt: &Runtime, id: &str, name: &str, bytes: &[u8], ty: Option<&str>) -> R<Value> {
    let r = with_store(rt, id, |s| s.file_save(name, bytes, ty));
    logged(rt, id, "file_write", r)
}

/// Agent path (MCP): any of the plain ops through the same code as the host method.
pub fn op(rt: &Runtime, id: &str, op: &str, args: &Value) -> R<Value> {
    let r = op_call(rt, id, op, args);
    logged(rt, id, op, r)
}

pub fn max_file_bytes() -> u64 {
    MAX_FILE_BYTES
}
pub fn too_large_message(name: &str, size: u64) -> String {
    too_large(name, size)
}

// ------------------------------------------------------------------ tests

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::boards::tests::{fx, new_board, Fx};
    use crate::boards::{rollback, update, Actor, Patch, Report};
    use std::cell::RefCell;

    thread_local! {
        pub(crate) static LOG: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
    }

    fn call(f: &Fx, id: &str, op: &str, args: Value) -> R<Value> {
        let mut p = json!({"id": id, "op": op});
        for (k, v) in args.as_object().unwrap() {
            p[k] = v.clone();
        }
        host_call(&f.rt, &p)
    }
    fn b64(b: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(b)
    }
    fn setup() -> (Fx, String) {
        let f = fx();
        let id = new_board(&f, "Data", "<p>v1</p>").id;
        (f, id)
    }
    fn data_dir(f: &Fx, id: &str) -> PathBuf {
        f.root.join("boards").join(id).join("data")
    }
    fn sql(f: &Fx, id: &str, q: &str, params: Value) -> R<Value> {
        call(f, id, "sql", json!({"query": q, "params": params}))
    }

    #[test]
    fn kv_round_trip_and_prefix_list() {
        let (f, id) = setup();
        assert_eq!(
            call(&f, &id, "get", json!({"key": "a"})).unwrap()["value"],
            Value::Null
        );
        assert!(!data_dir(&f, &id).exists(), "a read creates nothing");
        let set = call(
            &f,
            &id,
            "set",
            json!({"key": "cfg/a", "value": {"n": [1, 2], "ok": true}}),
        )
        .unwrap();
        assert_eq!(set["key"], "cfg/a");
        assert!(set["updatedAt"].as_i64().unwrap() > 0);
        call(&f, &id, "set", json!({"key": "cfg/b", "value": "x"})).unwrap();
        call(&f, &id, "set", json!({"key": "other", "value": 3})).unwrap();
        assert_eq!(
            call(&f, &id, "get", json!({"key": "cfg/a"})).unwrap()["value"],
            json!({"n": [1, 2], "ok": true})
        );
        call(&f, &id, "set", json!({"key": "cfg/a", "value": null})).unwrap();
        let keys = |prefix: Value| -> Vec<String> {
            call(&f, &id, "list", json!({"prefix": prefix})).unwrap()["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|i| i["key"].as_str().unwrap().to_owned())
                .collect()
        };
        assert_eq!(keys(json!("cfg/")), ["cfg/a", "cfg/b"]);
        assert_eq!(keys(Value::Null), ["cfg/a", "cfg/b", "other"]);
        assert_eq!(
            call(&f, &id, "delete", json!({"key": "cfg/b"})).unwrap()["deleted"],
            true
        );
        assert_eq!(
            call(&f, &id, "delete", json!({"key": "cfg/b"})).unwrap()["deleted"],
            false
        );
        assert_eq!(keys(json!("cfg/")), ["cfg/a"]);
    }

    #[test]
    fn kv_limits() {
        let (f, id) = setup();
        let e = call(&f, &id, "set", json!({"key": "", "value": 1})).unwrap_err();
        assert!(e.contains("1 to 200"), "{e}");
        let e = call(&f, &id, "set", json!({"key": "k".repeat(201), "value": 1})).unwrap_err();
        assert!(e.contains("201"), "{e}");
        let big = "x".repeat(MAX_VALUE_BYTES);
        let e = call(&f, &id, "set", json!({"key": "big", "value": big})).unwrap_err();
        assert!(e.contains("value too large") && e.contains("big"), "{e}");
        call(
            &f,
            &id,
            "set",
            json!({"key": "ok", "value": "x".repeat(MAX_VALUE_BYTES - 10)}),
        )
        .unwrap();
        assert!(LOG.with(|l| l
            .borrow()
            .iter()
            .any(|x| x.contains("ev=board_data_failed") && x.contains("op=\"set\""))));
    }

    #[test]
    fn unknown_board_and_op() {
        let (f, id) = setup();
        let e = call(&f, "board_nope", "get", json!({"key": "a"})).unwrap_err();
        assert!(e.contains("No board with id board_nope"), "{e}");
        assert!(!f.root.join("boards/board_nope").exists());
        let e = call(&f, &id, "frobnicate", json!({})).unwrap_err();
        assert!(e.contains("unknown op"), "{e}");
    }

    #[test]
    fn files_save_load_list_delete() {
        let (f, id) = setup();
        assert_eq!(
            call(&f, &id, "file_load", json!({"name": "a.bin"})).unwrap(),
            Value::Null
        );
        assert_eq!(
            call(&f, &id, "file_list", json!({})).unwrap()["files"],
            json!([])
        );
        let bytes: Vec<u8> = (0..=255).collect();
        let saved = call(
            &f,
            &id,
            "file_save",
            json!({"name": "a.bin", "base64": b64(&bytes), "type": "audio/wav"}),
        )
        .unwrap();
        assert_eq!(
            (saved["size"].as_u64(), saved["type"].as_str()),
            (Some(256), Some("audio/wav"))
        );
        call(
            &f,
            &id,
            "file_save",
            json!({"name": "b.txt", "base64": b64(b"hi")}),
        )
        .unwrap();
        assert_eq!(
            fs::read(data_dir(&f, &id).join("files/a.bin")).unwrap(),
            bytes
        );
        let loaded = call(&f, &id, "file_load", json!({"name": "a.bin"})).unwrap();
        assert_eq!(loaded["base64"], b64(&bytes));
        assert_eq!(loaded["type"], "audio/wav");
        let list = call(&f, &id, "file_list", json!({})).unwrap();
        assert_eq!(list["files"][0]["name"], "a.bin");
        assert_eq!(list["files"][1]["type"], DEFAULT_TYPE);
        // Overwrite keeps one entry.
        call(
            &f,
            &id,
            "file_save",
            json!({"name": "b.txt", "base64": b64(b"hello")}),
        )
        .unwrap();
        let list = call(&f, &id, "file_list", json!({})).unwrap();
        assert_eq!(list["files"].as_array().unwrap().len(), 2);
        assert_eq!(list["files"][1]["size"], 5);
        assert_eq!(
            call(&f, &id, "file_delete", json!({"name": "a.bin"})).unwrap()["deleted"],
            true
        );
        assert_eq!(
            call(&f, &id, "file_delete", json!({"name": "a.bin"})).unwrap()["deleted"],
            false
        );
        assert!(!data_dir(&f, &id).join("files/a.bin").exists());
        assert_eq!(
            call(&f, &id, "file_load", json!({"name": "a.bin"})).unwrap(),
            Value::Null
        );
        let usage = call(&f, &id, "usage", json!({})).unwrap();
        assert!(usage["bytes"].as_u64().unwrap() > 0);
        assert_eq!(usage["limitBytes"], MAX_TOTAL_BYTES);
    }

    #[test]
    fn bad_file_names_say_why() {
        let (f, id) = setup();
        for (name, why) in [
            ("", "1 to 200"),
            ("a/b", "slash"),
            ("a\\b", "slash"),
            ("a\0b", "control"),
            (".hidden", "dot"),
            ("..", "dot"),
            (".", "dot"),
            ("a:b", ":"),
            ("trailing.", "end with"),
            ("CON.txt", "reserved"),
        ] {
            let e = call(
                &f,
                &id,
                "file_save",
                json!({"name": name, "base64": b64(b"x")}),
            )
            .unwrap_err();
            assert!(e.contains(why), "{name:?}: {e}");
        }
        let e = call(
            &f,
            &id,
            "file_save",
            json!({"name": "n".repeat(201), "base64": ""}),
        )
        .unwrap_err();
        assert!(e.contains("201"), "{e}");
        let e = call(&f, &id, "file_load", json!({"name": "a/../index.json"})).unwrap_err();
        assert!(e.contains("slash"), "{e}");
        let e = call(&f, &id, "file_save", json!({"name": "x", "base64": "!!!"})).unwrap_err();
        assert!(e.contains("base64"), "{e}");
    }

    #[test]
    fn file_and_total_limits() {
        let (f, id) = setup();
        let over = vec![0u8; MAX_FILE_BYTES as usize + 1];
        let e = call(
            &f,
            &id,
            "file_save",
            json!({"name": "song.wav", "base64": b64(&over)}),
        )
        .unwrap_err();
        assert!(
            e.contains("file too large") && e.contains("song.wav") && e.contains("limit 5.0 MB"),
            "{e}"
        );
        let ok = vec![1u8; MAX_FILE_BYTES as usize];
        call(
            &f,
            &id,
            "file_save",
            json!({"name": "max.bin", "base64": b64(&ok)}),
        )
        .unwrap();
        // Fill the quota with sparse stand-ins on disk, then the next save is refused with numbers.
        fs::write(data_dir(&f, &id).join("files/filler.bin"), []).unwrap();
        let filler = fs::OpenOptions::new()
            .write(true)
            .open(data_dir(&f, &id).join("files/filler.bin"))
            .unwrap();
        filler.set_len(MAX_TOTAL_BYTES - MAX_FILE_BYTES).unwrap();
        let e = call(
            &f,
            &id,
            "file_save",
            json!({"name": "more.bin", "base64": b64(b"1234")}),
        )
        .unwrap_err();
        assert!(
            e.contains("board data limit reached") && e.contains("250.0 MB"),
            "{e}"
        );
        // Replacing an existing file counts only the difference.
        call(
            &f,
            &id,
            "file_save",
            json!({"name": "max.bin", "base64": b64(b"small")}),
        )
        .unwrap();
        call(
            &f,
            &id,
            "file_save",
            json!({"name": "more.bin", "base64": b64(b"1234")}),
        )
        .unwrap();
        // The database cannot grow past the quota either.
        let e = sql(&f, &id, "CREATE TABLE t(x)", json!([])).and_then(|_| {
            let mut last = Ok(json!(null));
            for _ in 0..400 {
                last = sql(
                    &f,
                    &id,
                    "INSERT INTO t SELECT randomblob(900000)",
                    json!([]),
                );
                if last.is_err() {
                    break;
                }
            }
            last
        });
        assert!(e.unwrap_err().contains("board data is full"));
    }

    #[test]
    fn sql_create_insert_select_with_params() {
        let (f, id) = setup();
        let e = sql(&f, &id, "SELECT * FROM songs", json!([])).unwrap_err();
        assert!(e.contains("sql: no such table: songs"), "{e}");
        assert!(
            !data_dir(&f, &id).exists(),
            "a failing read creates nothing"
        );
        let r = sql(&f, &id, "SELECT 1 AS one, 'x' AS s", json!([])).unwrap();
        assert_eq!(r["rows"][0], json!({"one": 1, "s": "x"}));
        assert!(!data_dir(&f, &id).exists());
        sql(&f, &id, "CREATE TABLE songs(id INTEGER PRIMARY KEY, title TEXT, ok INT, meta TEXT, score REAL, art BLOB)", json!([])).unwrap();
        let r = sql(
            &f,
            &id,
            "INSERT INTO songs(title, ok, meta, score, art) VALUES(?, ?, ?, ?, ?)",
            json!(["Blue", true, {"a": 1}, 2.5, null]),
        )
        .unwrap();
        assert_eq!(
            (r["changes"].as_i64(), r["lastInsertRowid"].as_i64()),
            (Some(1), Some(1))
        );
        let r = sql(
            &f,
            &id,
            "SELECT * FROM songs WHERE title = ?",
            json!(["Blue"]),
        )
        .unwrap();
        assert_eq!(
            r["columns"],
            json!(["id", "title", "ok", "meta", "score", "art"])
        );
        assert_eq!(
            r["rows"][0],
            json!({"id": 1, "title": "Blue", "ok": 1, "meta": "{\"a\":1}", "score": 2.5, "art": null})
        );
        assert_eq!(r["changes"], 0);
        let e = sql(&f, &id, "SELECT ?, ?", json!([1])).unwrap_err();
        assert!(e.starts_with("sql: "), "{e}");
        let r = sql(&f, &id, "PRAGMA table_info(songs)", json!([])).unwrap();
        assert_eq!(r["rows"].as_array().unwrap().len(), 6);
        // Schema changes and drops work.
        sql(
            &f,
            &id,
            "ALTER TABLE songs ADD COLUMN extra TEXT",
            json!([]),
        )
        .unwrap();
        sql(
            &f,
            &id,
            "CREATE INDEX songs_title ON songs(title)",
            json!([]),
        )
        .unwrap();
        sql(&f, &id, "DROP TABLE songs", json!([])).unwrap();
    }

    #[test]
    fn sql_blob_base64() {
        let (f, id) = setup();
        let r = sql(&f, &id, "SELECT x'00ff10' AS b", json!([])).unwrap();
        assert_eq!(r["rows"][0]["b"], json!({"$base64": b64(&[0, 255, 16])}));
    }

    #[test]
    fn sql_rejects_multiple_statements() {
        let (f, id) = setup();
        let e = sql(&f, &id, "CREATE TABLE a(x); DROP TABLE a", json!([])).unwrap_err();
        assert!(e.contains("exactly one statement"), "{e}");
        sql(&f, &id, "CREATE TABLE a(x);", json!([])).unwrap();
        let e = sql(&f, &id, "SELECT 1; SELECT 2", json!([])).unwrap_err();
        assert!(e.contains("exactly one statement"), "{e}");
        assert!(sql(&f, &id, "  ", json!([])).unwrap_err().contains("empty"));
    }

    #[test]
    fn sql_denies_attach_pragma_reserved_tables_and_vacuum() {
        let (f, id) = setup();
        call(&f, &id, "set", json!({"key": "k", "value": 1})).unwrap();
        let outside = f.root.join("outside.db");
        for q in [
            format!("ATTACH DATABASE '{}' AS o", outside.display()),
            "DETACH DATABASE main".into(),
            "PRAGMA writable_schema = 1".into(),
            "PRAGMA journal_mode = off".into(),
            "PRAGMA database_list".into(),
            "SELECT * FROM freddai_kv".into(),
            "SELECT * FROM FREDDAI_files".into(),
            "INSERT INTO freddai_kv VALUES('x','1',0)".into(),
            "DELETE FROM freddai_kv".into(),
            "DROP TABLE freddai_kv".into(),
            "UPDATE freddai_files SET size = 0".into(),
            "CREATE TABLE freddai_mine(x)".into(),
            "ALTER TABLE freddai_kv RENAME TO other".into(),
            "UPDATE sqlite_master SET sql = ''".into(),
            "SELECT load_extension('x')".into(),
        ] {
            let e = sql(&f, &id, &q, json!([])).unwrap_err();
            if q.contains("sqlite_master") {
                assert!(e.contains("may not be modified"), "{q}: {e}");
            } else {
                assert!(e.contains("not authorized"), "{q}: {e}");
            }
        }
        assert!(!outside.exists());
        for q in ["VACUUM", "  /* x */ vacuum INTO '/tmp/x'"] {
            assert!(
                sql(&f, &id, q, json!([])).unwrap_err().contains("VACUUM"),
                "{q}"
            );
        }
        // The reserved data is untouched and still readable through the kv API.
        assert_eq!(
            call(&f, &id, "get", json!({"key": "k"})).unwrap()["value"],
            1
        );
        // Allowed pragmas and reading the schema work.
        sql(&f, &id, "SELECT name FROM sqlite_master", json!([])).unwrap();
        sql(&f, &id, "PRAGMA table_list", json!([])).unwrap();
        sql(&f, &id, "PRAGMA index_list(sqlite_master)", json!([])).unwrap();
    }

    #[test]
    fn sql_row_cap_and_timeout() {
        let (f, id) = setup();
        let q = |n: usize| {
            format!("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < {n}) SELECT x FROM c")
        };
        assert_eq!(
            sql(&f, &id, &q(MAX_ROWS), json!([])).unwrap()["rows"]
                .as_array()
                .unwrap()
                .len(),
            MAX_ROWS
        );
        let e = sql(&f, &id, &q(MAX_ROWS + 1), json!([])).unwrap_err();
        assert!(
            e.contains("more than 5000 rows") && e.contains("LIMIT"),
            "{e}"
        );
        let started = Instant::now();
        let e = sql(
            &f,
            &id,
            "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT count(*) FROM c",
            json!([]),
        )
        .unwrap_err();
        assert!(e.contains("longer than 5 s"), "{e}");
        assert!(started.elapsed() < Duration::from_secs(15));
    }

    #[test]
    fn data_survives_update_and_rollback_and_goes_with_the_board() {
        let (f, id) = setup();
        call(&f, &id, "set", json!({"key": "k", "value": "kept"})).unwrap();
        call(
            &f,
            &id,
            "file_save",
            json!({"name": "f.txt", "base64": b64(b"file")}),
        )
        .unwrap();
        sql(&f, &id, "CREATE TABLE t(x)", json!([])).unwrap();
        sql(&f, &id, "INSERT INTO t VALUES(7)", json!([])).unwrap();
        // More updates than versions kept: pruning old versions never touches data/.
        for i in 2..=(boards::KEEP_VERSIONS + 4) {
            update(
                &f.rt,
                &id,
                Patch {
                    report: Report::Html(format!("<p>v{i}</p>")),
                    ..Patch::default()
                },
                &Actor::default(),
            )
            .unwrap();
        }
        rollback(&f.rt, &id, None, &Actor::default()).unwrap();
        assert_eq!(
            call(&f, &id, "get", json!({"key": "k"})).unwrap()["value"],
            "kept"
        );
        assert_eq!(
            call(&f, &id, "file_load", json!({"name": "f.txt"})).unwrap()["base64"],
            b64(b"file")
        );
        assert_eq!(
            sql(&f, &id, "SELECT x FROM t", json!([])).unwrap()["rows"][0]["x"],
            7
        );
        assert!(
            !f.root.join("boards").join(&id).join("v1.html").exists(),
            "old versions were pruned"
        );

        let dir = f.root.join("boards").join(&id);
        assert!(data_dir(&f, &id).is_dir());
        boards::delete(&f.rt, &id).unwrap();
        assert!(!dir.exists(), "deleting the board removes its data");
        let e = call(&f, &id, "get", json!({"key": "k"})).unwrap_err();
        assert!(e.contains("No board with id"), "{e}");
        assert!(
            !dir.exists(),
            "a late data call does not resurrect the folder"
        );
    }

    #[test]
    fn concurrent_writers_do_not_corrupt() {
        let (f, id) = setup();
        let rt = std::sync::Arc::new(f.rt.clone());
        let hs: Vec<_> = (0..8)
            .map(|t| {
                let (rt, id) = (rt.clone(), id.clone());
                std::thread::spawn(move || {
                    for i in 0..10 {
                        host_call(
                            &rt,
                            &json!({"id": id, "op": "set", "key": format!("t{t}/{i}"), "value": i}),
                        )
                        .unwrap();
                    }
                })
            })
            .collect();
        for h in hs {
            h.join().unwrap();
        }
        assert_eq!(
            call(&f, &id, "list", json!({})).unwrap()["items"]
                .as_array()
                .unwrap()
                .len(),
            80
        );
    }
}
