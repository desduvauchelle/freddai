use super::*;
use serde_json::json;

fn temp_root() -> PathBuf {
    let root = std::env::temp_dir().join(format!("freddai-store-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    root
}
fn big_json_tool() -> String {
    // Multi-byte characters straddle both preview cut points.
    json!({"type":"tool_use","id":"call1","name":"Bash","status":"completed","input":{"command":"ls"},
        "result": format!("a{}", "🦀é".repeat(3000))}).to_string()
}
fn big_plain_tool() -> String {
    format!("é{}", "x\u{1F980}".repeat(2000))
}
fn fixture() -> Value {
    json!({
        "accounts":[{"id":"acct","name":"A","provider":"claude","color":"#fff"}],
        "projects":[{"id":"p","name":"P","path":"/tmp/p","color":"#fff","policy":"inherit","account":null,"last":null}],
        "sessions":[
            {"id":"t1","project":"p","account":"acct","title":"One","status":"done","updated":5,"provider_id":"x",
             "messages":[{"id":"m1","role":"user","text":"hello"},{"id":"m2","role":"assistant","text":"hi"}],
             "pending":null,"error":null},
            {"id":"t2","project":"p","account":"acct","title":"Two","status":"running","updated":6,"provider_id":null,
             "messages":[{"id":"m1","role":"tool","text":"{\"type\":\"tool_use\"}"},
                         {"id":"big","role":"tool","text":big_json_tool()},
                         {"id":"plain","role":"tool","text":big_plain_tool()}],"pending":null,"error":null},
            {"id":"t3","project":"p","account":"acct","title":"Three","status":"idle","updated":7,"provider_id":null,
             "messages":[],"pending":null,"error":null}
        ],
        "queues":[{"session":"t2","paused":false,"error":null,"messages":[{"id":"q","prompt":"next","options":{}}]}],
        "preferences":{"last":"acct"},
        "schedules":[]
    })
}
fn counts(root: &Path) -> (i64, i64) {
    let conn = Connection::open(root.join(DB_FILE)).unwrap();
    let c = |sql: &str| conn.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
    (
        c("SELECT COUNT(*) FROM sessions"),
        c("SELECT COUNT(*) FROM messages"),
    )
}
fn output_rows(root: &Path) -> i64 {
    let conn = Connection::open(root.join(DB_FILE)).unwrap();
    conn.query_row("SELECT COUNT(*) FROM tool_outputs", [], |r| r.get(0))
        .unwrap()
}
/// Load every transcript and put stored full outputs back in place of their previews.
fn load_all(h: &Handle, db: &mut Database) {
    for s in &mut db.sessions {
        s.messages = h.load_thread(&s.id).unwrap();
        s.messages_loaded = true;
    }
}
fn restore_full(h: &Handle, db: &mut Database) {
    for s in &mut db.sessions {
        for m in &mut s.messages {
            if m.full.is_some() {
                match h.tool_output(&s.id, &m.id).unwrap() {
                    ToolOutput::Text(t) => m.text = t.as_str().into(),
                    ToolOutput::Expired => panic!("expired"),
                }
                m.full = None;
            }
        }
    }
}
/// Compare ignoring the stored `summary` (absent from legacy JSON).
fn as_value(db: &Database) -> Value {
    let mut v = serde_json::to_value(db).unwrap();
    for s in v["sessions"].as_array_mut().unwrap() {
        s.as_object_mut().unwrap().remove("summary");
    }
    v
}
/// A schema-v1 database written the way the previous build wrote it.
fn write_v1(root: &Path, fixture: &Value) {
    let conn = Connection::open(root.join(DB_FILE)).unwrap();
    conn.execute_batch(MIGRATIONS[0].0).unwrap();
    conn.pragma_update(None, "user_version", 1).unwrap();
    for key in KV_KEYS {
        conn.execute(
            "INSERT INTO kv(key,value) VALUES(?1,?2)",
            params![key, fixture[key].to_string()],
        )
        .unwrap();
    }
    let order: Vec<&str> = fixture["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["id"].as_str().unwrap())
        .collect();
    conn.execute(
        "INSERT INTO kv(key,value) VALUES(?1,?2)",
        params![ORDER_KEY, json!(order).to_string()],
    )
    .unwrap();
    for s in fixture["sessions"].as_array().unwrap() {
        let id = s["id"].as_str().unwrap();
        let mut body = s.clone();
        body.as_object_mut().unwrap().remove("messages");
        let session: Session = serde_json::from_value(s.clone()).unwrap();
        conn.execute(
            "INSERT INTO sessions(id,body) VALUES(?1,?2)",
            params![id, session_meta_v1(&session)],
        )
        .unwrap();
        for (i, m) in session.messages.iter().enumerate() {
            conn.execute(
                "INSERT INTO messages(session_id,ord,body) VALUES(?1,?2,?3)",
                params![id, i as i64, serde_json::to_string(m).unwrap()],
            )
            .unwrap();
        }
    }
    conn.execute("INSERT INTO meta(key,value) VALUES('state','ready')", [])
        .unwrap();
    conn.query_row("PRAGMA journal_mode=WAL", [], |r| r.get::<_, String>(0))
        .unwrap();
}
fn session_meta_v1(s: &Session) -> String {
    let _omit = OmitMessages::on();
    serde_json::to_string(s).unwrap()
}

#[test]
fn round_trip_save_reopen_equal() {
    let root = temp_root();
    let (_, h) = open(&root).unwrap();
    let db: Database = serde_json::from_value(fixture()).unwrap();
    h.save(&db, true).unwrap();
    drop(h);
    let (mut loaded, h) = open(&root).unwrap();
    assert!(
        loaded
            .sessions
            .iter()
            .all(|s| !s.messages_loaded && s.messages.is_empty()),
        "open loads no transcripts"
    );
    load_all(&h, &mut loaded);
    restore_full(&h, &mut loaded);
    assert_eq!(as_value(&loaded), as_value(&db));
    assert_eq!(counts(&root), (3, 5));
    assert_eq!(output_rows(&root), 2);
    let conn = Connection::open(root.join(DB_FILE)).unwrap();
    assert_eq!(
        conn.query_row("PRAGMA journal_mode", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "wal"
    );
    assert_eq!(
        conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        MIGRATIONS.len() as i64
    );
    assert_eq!(
        conn.query_row("PRAGMA auto_vacuum", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        2
    );
    let _ = fs::remove_dir_all(root);
}

#[test]
fn large_tool_output_round_trips_exactly_and_small_stays_inline() {
    let root = temp_root();
    let (_, h) = open(&root).unwrap();
    let db: Database = serde_json::from_value(fixture()).unwrap();
    h.save(&db, true).unwrap();
    let conn = Connection::open(root.join(DB_FILE)).unwrap();
    let row = |id: &str| -> Message {
        let body: String = conn
            .query_row(
                "SELECT body FROM messages WHERE session_id='t2' AND json_extract(body,'$.id')=?1",
                [id],
                |r| r.get(0),
            )
            .unwrap();
        serde_json::from_str(&body).unwrap()
    };
    // Small output: inline and unchanged, no stored copy.
    let small = row("m1");
    assert_eq!(small.text, "{\"type\":\"tool_use\"}");
    assert!(small.full.is_none());
    for (id, original) in [("big", big_json_tool()), ("plain", big_plain_tool())] {
        let preview = row(id);
        let full = preview
            .full
            .clone()
            .expect("large output has a full marker");
        assert_eq!(full.bytes as usize, original.len());
        assert_eq!(full.hash, crate::desktop_snapshot::text_hash(&original));
        assert!(full.available);
        assert!(
            preview.text.len() < 2 * PREVIEW_EDGE_BYTES + 512,
            "preview is bounded: {}",
            preview.text.len()
        );
        let v: Value = serde_json::from_str(&preview.text).expect("preview stays a JSON object");
        let (head, tail) = (
            v["preview_head"].as_str().unwrap(),
            v["preview_tail"].as_str().unwrap(),
        );
        assert!(original.starts_with(head) && original.ends_with(tail));
        assert!(head.len() <= PREVIEW_EDGE_BYTES && head.len() > PREVIEW_EDGE_BYTES - 4);
        assert!(tail.len() <= PREVIEW_EDGE_BYTES && tail.len() > PREVIEW_EDGE_BYTES - 4);
        match h.tool_output("t2", id).unwrap() {
            ToolOutput::Text(t) => assert_eq!(*t, original),
            ToolOutput::Expired => panic!("stored output reported expired"),
        }
    }
    // JSON metadata survives in the preview (UI reads type/id/name).
    let v: Value = serde_json::from_str(&row("big").text).unwrap();
    assert_eq!(
        (v["type"].as_str(), v["id"].as_str(), v["name"].as_str()),
        (Some("tool_use"), Some("call1"), Some("Bash"))
    );
    let _ = fs::remove_dir_all(root);
}

#[test]
fn utf8_cut_points_never_split_a_character() {
    for pad in 0..4 {
        let text = format!("{}{}", "a".repeat(pad), "🦀".repeat(3000));
        let (head, tail) = (preview_head(&text), preview_tail(&text));
        assert!(text.starts_with(head) && text.ends_with(tail));
        assert!(head.len() <= PREVIEW_EDGE_BYTES && tail.len() <= PREVIEW_EDGE_BYTES);
        assert!(head.len() + 4 > PREVIEW_EDGE_BYTES && tail.len() + 4 > PREVIEW_EDGE_BYTES);
    }
    // Short text: tail never overlaps the head.
    let short = "é".repeat(1500);
    assert_eq!(
        format!("{}{}", preview_head(&short), preview_tail(&short)),
        short
    );
}

#[test]
fn incremental_flush_writes_only_changed_rows() {
    let root = temp_root();
    let (_, h) = open(&root).unwrap();
    let mut db: Database = serde_json::from_value(fixture()).unwrap();
    let first = h.save(&db, false).unwrap();
    // kv rows except `schedules` (empty before and after), 3 thread rows, 5 message rows, 2 outputs.
    assert_eq!(first.rows, 5 + 3 + 5 + 2);
    assert_eq!(
        h.save(&db, false).unwrap(),
        FlushStats::default(),
        "an unchanged flush writes nothing"
    );
    // Append one message to t1: one message row plus the thread row (its summary changed).
    db.sessions[0]
        .messages
        .push(serde_json::from_value(json!({"id":"m3","role":"assistant","text":"more"})).unwrap());
    let s = h.save(&db, false).unwrap();
    assert_eq!(s.rows, 2);
    // Stream into that message in place (Arc::make_mut): one message row + summary.
    db.sessions[0].messages[2].text.push_str(" streamed");
    assert_eq!(h.save(&db, false).unwrap().rows, 2);
    // Update one thread's metadata: exactly one thread row.
    db.sessions[1].status = "done".into();
    let s = h.save(&db, false).unwrap();
    assert_eq!(s.rows, 1);
    assert!(s.bytes < 2000);
    // Deleting a thread removes its rows (and outputs) and rewrites only the order.
    db.sessions.remove(1);
    let s = h.save(&db, false).unwrap();
    assert_eq!((s.rows, s.deleted_threads), (1, 1));
    assert_eq!(
        output_rows(&root),
        0,
        "deleting a thread deletes its stored outputs"
    );
    // Truncating messages deletes the tail rows.
    db.sessions[0].messages.truncate(1);
    h.save(&db, true).unwrap();
    assert_eq!(counts(&root), (2, 1));
    drop(h);
    let (mut loaded, h) = open(&root).unwrap();
    load_all(&h, &mut loaded);
    assert_eq!(as_value(&loaded), as_value(&db));
    let _ = fs::remove_dir_all(root);
}

#[test]
fn flush_with_unloaded_threads_deletes_nothing() {
    let root = temp_root();
    let (_, h) = open(&root).unwrap();
    h.save(&serde_json::from_value(fixture()).unwrap(), true)
        .unwrap();
    drop(h);
    let (mut db, h) = open(&root).unwrap();
    assert!(db.sessions.iter().all(|s| !s.messages_loaded));
    db.sessions[1].status = "interrupted".into();
    db.sessions[0].title = "Renamed".into();
    let s = h.save(&db, true).unwrap();
    assert_eq!(s.rows, 2, "only the two thread rows");
    assert_eq!(counts(&root), (3, 5), "no message row was deleted");
    assert_eq!(output_rows(&root), 2);
    // The summary of an unloaded thread is kept from its row.
    assert_eq!(db.sessions[0].summary.as_ref().unwrap().message_count, 2);
    assert_eq!(
        db.sessions[0]
            .summary
            .as_ref()
            .unwrap()
            .last_assistant_text
            .as_deref(),
        Some("hi")
    );
    // A message pushed onto an unloaded transcript is refused loudly, never written over the rows.
    db.sessions[0]
        .messages
        .push(serde_json::from_value(json!({"id":"x","role":"user","text":"lost?"})).unwrap());
    let e = h.save(&db, true).unwrap_err();
    assert!(
        e.starts_with("storage.persist_failed") && e.contains("not loaded"),
        "{e}"
    );
    assert_eq!(counts(&root), (3, 5));
    let _ = fs::remove_dir_all(root);
}

#[test]
fn eviction_requires_clean_transcript() {
    let root = temp_root();
    let (_, h) = open(&root).unwrap();
    h.save(&serde_json::from_value(fixture()).unwrap(), true)
        .unwrap();
    drop(h);
    let (mut db, h) = open(&root).unwrap();
    load_all(&h, &mut db);
    db.sessions[0].messages[1].text.push_str(" unsaved");
    assert!(
        !h.evict_if_clean("t1", &db.sessions[0].messages),
        "an unflushed edit keeps the transcript loaded"
    );
    h.save(&db, false).unwrap();
    assert!(h.evict_if_clean("t1", &db.sessions[0].messages));
    // Evicted while a write snapshot was in flight: the stale snapshot rewrites the thread fully.
    let s = h.save(&db, false).unwrap();
    assert!(s.rows >= 2);
    assert_eq!(h.load_thread("t1").unwrap()[1].text, "hi unsaved");
    let _ = fs::remove_dir_all(root);
}

#[test]
fn purge_removes_only_selected_outputs_and_reports_expired_distinctly() {
    let root = temp_root();
    let mut fx = fixture();
    // A second thread with a large output that must survive.
    fx["sessions"][2]["messages"] = json!([{"id":"keep","role":"tool","text":big_plain_tool()}]);
    let (_, h) = open(&root).unwrap();
    h.save(&serde_json::from_value(fx).unwrap(), true).unwrap();
    drop(h);
    let (db, h) = open(&root).unwrap();
    assert_eq!(
        h.threads_with_outputs().unwrap(),
        HashSet::from(["t2".to_string(), "t3".to_string()])
    );
    let size_before = fs::metadata(root.join(DB_FILE)).unwrap().len();
    let stats = h.purge_tool_outputs(&["t2".to_string()]).unwrap();
    assert_eq!(
        (stats.threads, stats.outputs, stats.skipped_loaded),
        (1, 2, 0)
    );
    assert_eq!(
        stats.bytes,
        (big_json_tool().len() + big_plain_tool().len()) as u64
    );
    assert!(matches!(
        h.tool_output("t2", "big").unwrap(),
        ToolOutput::Expired
    ));
    assert!(matches!(
        h.tool_output("t3", "keep").unwrap(),
        ToolOutput::Text(_)
    ));
    // Previews stay, now marked unavailable.
    let t2 = h.load_thread("t2").unwrap();
    assert_eq!(t2[1].full.as_ref().map(|f| f.available), Some(false));
    assert!(t2[1].text.contains("preview_head"));
    assert_eq!(t2.len(), 3);
    // A loaded thread is never purged.
    let _ = h.load_thread("t3").unwrap();
    let stats = h.purge_tool_outputs(&["t3".to_string()]).unwrap();
    assert_eq!((stats.outputs, stats.skipped_loaded), (0, 1));
    // A corrupt stored output is an error, never "expired".
    {
        let conn = Connection::open(root.join(DB_FILE)).unwrap();
        conn.execute(
            "UPDATE tool_outputs SET body=x'00010203' WHERE message_id='keep'",
            [],
        )
        .unwrap();
    }
    h.lock().last_output = None;
    let e = h
        .tool_output("t3", "keep")
        .err()
        .expect("corrupt output must fail");
    assert!(e.starts_with("storage.tool_output_failed"), "{e}");
    drop(db);
    assert!(fs::metadata(root.join(DB_FILE)).unwrap().len() <= size_before);
    let _ = fs::remove_dir_all(root);
}

#[test]
fn duplicate_thread_ids_fail_loudly() {
    let root = temp_root();
    let (_, h) = open(&root).unwrap();
    let mut db: Database = serde_json::from_value(fixture()).unwrap();
    db.sessions.push(db.sessions[0].clone());
    let e = h.save(&db, false).unwrap_err();
    assert!(
        e.starts_with("storage.persist_failed") && e.contains("duplicate thread id t1"),
        "{e}"
    );
    let _ = fs::remove_dir_all(root);
}

#[test]
fn import_matches_legacy_json_load_and_runs_once() {
    let root = temp_root();
    let raw = serde_json::to_vec(&fixture()).unwrap();
    fs::write(root.join(LEGACY_JSON), &raw).unwrap();
    // Old load path: parse the JSON into the typed model.
    let legacy: Database = serde_json::from_slice(&raw).unwrap();
    let (mut imported, h) = open(&root).unwrap();
    assert!(imported.sessions.iter().all(|s| !s.messages_loaded));
    assert_eq!(
        imported.sessions[0]
            .summary
            .as_ref()
            .unwrap()
            .first_user_text
            .as_deref(),
        Some("hello")
    );
    load_all(&h, &mut imported);
    restore_full(&h, &mut imported);
    assert_eq!(as_value(&imported), as_value(&legacy));
    assert_eq!(counts(&root), (3, 5));
    assert_eq!(output_rows(&root), 2);
    assert_eq!(
        fs::read(root.join(LEGACY_JSON)).unwrap(),
        raw,
        "workspace.json is never modified"
    );
    assert!(!root.join(IMPORTING_FILE).exists());
    assert!(
        !root.join(UPGRADE_STATUS_FILE).exists(),
        "progress file removed after import"
    );
    drop(h);
    // A changed JSON after import is ignored: the database is the source of truth.
    fs::write(
        root.join(LEGACY_JSON),
        b"{\"accounts\":[],\"projects\":[],\"sessions\":[],\"preferences\":{}}",
    )
    .unwrap();
    let (second, _h) = open(&root).unwrap();
    assert_eq!(second.sessions.len(), 3, "second start must not re-import");
    let _ = fs::remove_dir_all(root);
}

#[test]
fn v1_database_migrates_to_v2_equal_to_old_load_path() {
    let root = temp_root();
    let fx = fixture();
    write_v1(&root, &fx);
    let legacy: Database = serde_json::from_value(fx).unwrap();
    let (mut db, h) = open(&root).unwrap();
    assert!(db.sessions.iter().all(|s| !s.messages_loaded));
    assert_eq!(
        db.sessions[1].summary.as_ref().unwrap().message_count,
        3,
        "migration wrote thread summaries"
    );
    load_all(&h, &mut db);
    assert!(
        db.sessions[1].messages[1].full.is_some(),
        "large output moved out of the message row"
    );
    restore_full(&h, &mut db);
    assert_eq!(as_value(&db), as_value(&legacy));
    assert_eq!(counts(&root), (3, 5));
    assert_eq!(output_rows(&root), 2);
    let conn = Connection::open(root.join(DB_FILE)).unwrap();
    assert_eq!(
        conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        MIGRATIONS.len() as i64
    );
    assert_eq!(
        conn.query_row("PRAGMA auto_vacuum", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        2,
        "VACUUM enabled incremental vacuum"
    );
    assert_eq!(
        conn.query_row(
            "SELECT COUNT(*) FROM messages WHERE role IS NULL",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
    assert!(!root.join(UPGRADE_STATUS_FILE).exists());
    let _ = fs::remove_dir_all(root);
}

#[test]
fn interrupted_migration_leaves_v1_intact_and_fails_named() {
    let root = temp_root();
    write_v1(&root, &fixture());
    let dump = |root: &Path| -> Vec<(String, i64, String)> {
        let conn = Connection::open(root.join(DB_FILE)).unwrap();
        let mut stmt = conn
            .prepare("SELECT session_id, ord, body FROM messages ORDER BY session_id, ord")
            .unwrap();
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .unwrap();
        rows.map(|r| r.unwrap()).collect()
    };
    let before = dump(&root);
    FAIL_MIGRATION_AT.with(|f| f.set(Some(2)));
    let e = open(&root).err().expect("migration must fail");
    FAIL_MIGRATION_AT.with(|f| f.set(None));
    assert!(
        e.starts_with("storage.migration_failed") && e.contains("schema v1"),
        "{e}"
    );
    let conn = Connection::open(root.join(DB_FILE)).unwrap();
    assert_eq!(
        conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert!(
        conn.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE name='tool_outputs'",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap()
            == 0
    );
    drop(conn);
    assert_eq!(dump(&root), before, "v1 rows untouched");
    assert!(!root.join(UPGRADE_STATUS_FILE).exists());
    // The next start migrates successfully.
    let (db, _h) = open(&root).unwrap();
    assert_eq!(db.sessions.len(), 3);
    let _ = fs::remove_dir_all(root);
}

#[test]
fn corrupt_json_import_fails_named_and_touches_nothing() {
    let root = temp_root();
    let corrupt = b"{\"accounts\":[],\"sessions\":[{\"id\":".to_vec();
    fs::write(root.join(LEGACY_JSON), &corrupt).unwrap();
    let e = open(&root).err().expect("import must fail");
    assert!(e.starts_with("storage.import_failed"), "{e}");
    assert!(e.contains(LEGACY_JSON), "{e}");
    assert_eq!(fs::read(root.join(LEGACY_JSON)).unwrap(), corrupt);
    assert!(
        !root.join(DB_FILE).exists(),
        "no database after a failed import"
    );
    assert!(!root.join(IMPORTING_FILE).exists());
    assert!(!root.join(UPGRADE_STATUS_FILE).exists());
    let _ = fs::remove_dir_all(root);
}

#[test]
fn incomplete_database_refuses_to_open() {
    let root = temp_root();
    let mut conn = Connection::open(root.join(DB_FILE)).unwrap();
    migrate(&mut conn, &Progress::none()).unwrap();
    drop(conn);
    let e = open(&root).err().unwrap();
    assert!(
        e.starts_with("storage.open_failed") && e.contains("ready"),
        "{e}"
    );
    let _ = fs::remove_dir_all(root);
}

#[test]
fn newer_schema_is_refused() {
    let root = temp_root();
    drop(open(&root).unwrap());
    let conn = Connection::open(root.join(DB_FILE)).unwrap();
    conn.pragma_update(None, "user_version", 99).unwrap();
    drop(conn);
    let e = open(&root).err().unwrap();
    assert!(e.starts_with("storage.migration_failed"), "{e}");
    let _ = fs::remove_dir_all(root);
}

#[test]
fn overview_reads_without_transcripts() {
    let root = temp_root();
    fs::write(
        root.join(LEGACY_JSON),
        serde_json::to_vec(&fixture()).unwrap(),
    )
    .unwrap();
    assert_eq!(
        read_overview(&root).unwrap().unwrap()["sessions"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    drop(open(&root).unwrap());
    let o = read_overview(&root).unwrap().unwrap();
    assert_eq!(o["sessions"], json!([{"id":"t1"},{"id":"t2"},{"id":"t3"}]));
    assert_eq!(o["accounts"][0]["id"], "acct");
    assert_eq!(
        read_value(&root).unwrap()["sessions"][0]["messages"][1]["text"],
        "hi"
    );
    let _ = fs::remove_dir_all(root);
}

#[test]
fn scan_streams_selected_threads_with_real_positions() {
    let root = temp_root();
    let (_, h) = open(&root).unwrap();
    h.save(&serde_json::from_value(fixture()).unwrap(), true)
        .unwrap();
    let mut seen = Vec::new();
    h.scan_threads(
        &HashSet::from(["t1".to_string(), "t2".to_string()]),
        &["assistant", "tool"],
        |sid, items| {
            seen.push((
                sid.to_string(),
                items
                    .iter()
                    .map(|(i, m)| (*i, m.id.clone()))
                    .collect::<Vec<_>>(),
            ));
            true
        },
    )
    .unwrap();
    assert_eq!(
        seen,
        vec![
            ("t1".to_string(), vec![(1, "m2".to_string())]),
            (
                "t2".to_string(),
                vec![
                    (0, "m1".to_string()),
                    (1, "big".to_string()),
                    (2, "plain".to_string())
                ]
            ),
        ]
    );
    let _ = fs::remove_dir_all(root);
}

/// Real-data dry run: `FREDDAI_IMPORT_DRY_RUN=<dir containing a COPY of workspace.json>`.
#[test]
#[ignore = "manual dry run against a copied workspace.json"]
fn dry_run_import_copy() {
    let Some(dir) = std::env::var_os("FREDDAI_IMPORT_DRY_RUN") else {
        return;
    };
    let root = PathBuf::from(dir);
    assert!(
        !root.to_string_lossy().contains("com.freddai.desktop"),
        "never run on the live app-data dir"
    );
    let started = Instant::now();
    let report = import_legacy(&root).unwrap();
    let import_ms = started.elapsed().as_millis();
    let started = Instant::now();
    let (db, h) = open(&root).unwrap();
    let load_ms = started.elapsed().as_millis();
    let (threads, messages) = counts(&root);
    let conn = Connection::open(root.join(DB_FILE)).unwrap();
    let q = |sql: &str| conn.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
    let preview_bytes = q("SELECT COALESCE(SUM(length(body)),0) FROM messages WHERE json_extract(body,'$.full') IS NOT NULL");
    let row_bytes = q("SELECT COALESCE(SUM(length(body)),0) FROM messages");
    let stored = q("SELECT COALESCE(SUM(length(body)),0) FROM tool_outputs");
    let original = q("SELECT COALESCE(SUM(bytes),0) FROM tool_outputs");
    // Largest thread by message-row bytes; time a lazy load of it.
    let largest: String = conn
        .query_row("SELECT session_id FROM messages GROUP BY session_id ORDER BY SUM(length(body)) DESC LIMIT 1", [], |r| r.get(0))
        .unwrap();
    let started = Instant::now();
    let msgs = h.load_thread(&largest).unwrap();
    let open_largest_ms = started.elapsed().as_millis();
    let started = Instant::now();
    let noop = h.save(&db, false).unwrap();
    let noop_ms = started.elapsed().as_millis();
    println!(
        "DRYRUN import_ms={import_ms} report={report:?} load_ms={load_ms} db_threads={threads} db_messages={messages} \
         db_file_bytes={} message_row_bytes={row_bytes} preview_row_bytes={preview_bytes} tool_output_stored_bytes={stored} \
         tool_output_original_bytes={original} largest_thread={largest} largest_messages={} open_largest_ms={open_largest_ms} \
         noop_flush_ms={noop_ms} noop={noop:?}",
        fs::metadata(root.join(DB_FILE)).unwrap().len(),
        msgs.len()
    );
}

const TEST_WAL_LIMIT: i64 = 64 * 1024;

/// Hold a connection open with autocheckpoint off and write ~4 MiB in one transaction so the
/// WAL grows far past `TEST_WAL_LIMIT`.
fn bloat_wal(path: &Path) -> Connection {
    let conn = Connection::open(path).unwrap();
    configure(&conn).unwrap();
    conn.execute_batch("PRAGMA wal_autocheckpoint=0; CREATE TABLE IF NOT EXISTS bloat(b BLOB);")
        .unwrap();
    let tx = conn.unchecked_transaction().unwrap();
    for _ in 0..64 {
        tx.execute("INSERT INTO bloat(b) VALUES (randomblob(65536))", [])
            .unwrap();
    }
    tx.commit().unwrap();
    assert!(wal_len(path) > 10 * TEST_WAL_LIMIT as u64);
    conn
}

#[test]
fn truncate_wal_shrinks_bloated_wal_to_limit() {
    WAL_LIMIT_OVERRIDE.with(|l| l.set(Some(TEST_WAL_LIMIT)));
    let root = temp_root();
    let (_db, handle) = open(&root).unwrap();
    let path = root.join(DB_FILE);
    let conn = bloat_wal(&path);
    truncate_wal(&conn, &path, "test");
    let after = wal_len(&path);
    assert!(after <= TEST_WAL_LIMIT as u64, "wal is {after} bytes");
    drop(conn);
    drop(handle);
    WAL_LIMIT_OVERRIDE.with(|l| l.set(None));
}

#[test]
fn reopening_store_with_oversized_wal_shrinks_it() {
    WAL_LIMIT_OVERRIDE.with(|l| l.set(Some(TEST_WAL_LIMIT)));
    let src = temp_root();
    let (_db, handle) = open(&src).unwrap();
    let conn = bloat_wal(&src.join(DB_FILE));
    // Snapshot db + WAL while the writer is alive, as a crash would leave them.
    let dst = temp_root();
    fs::copy(src.join(DB_FILE), dst.join(DB_FILE)).unwrap();
    fs::copy(
        format!("{}-wal", src.join(DB_FILE).display()),
        format!("{}-wal", dst.join(DB_FILE).display()),
    )
    .unwrap();
    drop(conn);
    drop(handle);
    let before = wal_len(&dst.join(DB_FILE));
    assert!(before > TEST_WAL_LIMIT as u64);
    let (_db2, _h2) = open(&dst).unwrap();
    let after = wal_len(&dst.join(DB_FILE));
    assert!(
        after <= TEST_WAL_LIMIT as u64,
        "wal went {before} -> {after}"
    );
    WAL_LIMIT_OVERRIDE.with(|l| l.set(None));
}

#[test]
fn usage_ledger_inserts_and_aggregates_across_a_day_boundary() {
    let root = temp_root();
    let (_db, h) = open(&root).unwrap();
    const DAY: u64 = 86_400_000;
    let row = |at: u64, model: &str, i: u64, o: u64, cost: Option<f64>| UsageRow {
        at_ms: at,
        session_id: "s".into(),
        provider: "claude".into(),
        model: model.into(),
        input_tokens: i,
        output_tokens: o,
        cache_read_tokens: 10,
        cache_write_tokens: 5,
        cost_usd: cost,
    };
    h.record_usage(&[
        row(10 * DAY + 1, "a", 1, 2, Some(0.5)),
        row(11 * DAY - 1, "a", 3, 4, Some(0.25)),
        row(11 * DAY, "a", 100, 200, None),
        row(11 * DAY + 5, "b", 7, 8, None),
        row(20 * DAY, "a", 999, 999, None),
    ])
    .unwrap();
    let out = h.usage_by_day(&[10 * DAY, 11 * DAY, 12 * DAY]).unwrap();
    let a0 = out.iter().find(|r| r.day == 0 && r.model == "a").unwrap();
    assert_eq!(
        (
            a0.input_tokens,
            a0.output_tokens,
            a0.cache_read_tokens,
            a0.cache_write_tokens
        ),
        (4, 6, 20, 10)
    );
    assert_eq!(a0.cost_usd, Some(0.75));
    let a1 = out.iter().find(|r| r.day == 1 && r.model == "a").unwrap();
    assert_eq!((a1.input_tokens, a1.cost_usd), (100, None));
    assert!(out.iter().any(|r| r.day == 1 && r.model == "b"));
    assert_eq!(out.len(), 3, "out-of-range row excluded");
    let _ = fs::remove_dir_all(root);
}

mod digest_tests {
    use super::super::*;

    #[test]
    fn card_with_tldr_status_and_decide() {
        let msg = "TLDR: Built the digest.\nIt works.\n\nMore detail here.\n\n---\n**STATUS: DECISION NEEDED**\n\n**ASK**\n- do it\n\n**DECIDE**\n- Ship A?\n- Ship B?\n\n**NEXT**\n- later\n";
        let d = digest_assistant_message(msg).unwrap();
        assert_eq!(d.status.as_deref(), Some("DECISION NEEDED"));
        assert_eq!(d.decide.as_deref(), Some("- Ship A?\n- Ship B?"));
        assert_eq!(d.tldr.as_deref(), Some("Built the digest.\nIt works."));
        assert_eq!(d.you_check, None);
    }

    #[test]
    fn card_with_you_check() {
        let msg = "Done.\n\n---\n**STATUS: NEEDS YOUR CHECK**\n\n**YOU CHECK** (last resort)\n- Open the app on your phone\n\n\n\nSee the badge.\n";
        let d = digest_assistant_message(msg).unwrap();
        assert_eq!(d.status.as_deref(), Some("NEEDS YOUR CHECK"));
        assert_eq!(
            d.you_check.as_deref(),
            Some("- Open the app on your phone\n\nSee the badge.")
        );
        assert_eq!(d.tldr.as_deref(), Some("Done."));
    }

    #[test]
    fn plain_message_uses_first_paragraph() {
        let d = digest_assistant_message("First line\nsecond line\n\nOther paragraph").unwrap();
        assert_eq!(d.tldr.as_deref(), Some("First line\nsecond line"));
        assert_eq!(d.status, None);
        assert_eq!(d.decide, None);
    }

    #[test]
    fn skips_heading_and_code_fence() {
        let msg = "# Title\n\n```rust\nfn main() {}\n```\n\nThe real paragraph.\n";
        let d = digest_assistant_message(msg).unwrap();
        assert_eq!(d.tldr.as_deref(), Some("The real paragraph."));
    }

    #[test]
    fn inline_decide() {
        let d = digest_assistant_message("Hi\n\nDECIDE: should I do X?\nOr Y?\n").unwrap();
        assert_eq!(d.decide.as_deref(), Some("should I do X?\nOr Y?"));
        let d = digest_assistant_message("Hi\n\n**DECIDE:** should I do X?").unwrap();
        assert_eq!(d.decide.as_deref(), Some("should I do X?"));
    }

    #[test]
    fn long_decide_is_clipped() {
        let msg = format!("**DECIDE**\n{}", "word ".repeat(400));
        let d = digest_assistant_message(&msg).unwrap();
        let decide = d.decide.unwrap();
        assert!(decide.ends_with('…'));
        assert!(decide.chars().count() <= 701);
    }

    #[test]
    fn multibyte_near_clip_boundary() {
        let msg = format!("**DECIDE**\n{}", "é🦀".repeat(500));
        let decide = digest_assistant_message(&msg).unwrap().decide.unwrap();
        assert_eq!(decide.chars().count(), 701);
        let tldr = digest_assistant_message(&"日本語🦀".repeat(300))
            .unwrap()
            .tldr
            .unwrap();
        assert_eq!(tldr.chars().count(), 501);
        let status = digest_assistant_message(&format!("STATUS: {}", "é".repeat(80)))
            .unwrap()
            .status
            .unwrap();
        assert_eq!(status.chars().count(), 40);
    }

    #[test]
    fn empty_is_none() {
        assert_eq!(digest_assistant_message(""), None);
        assert_eq!(digest_assistant_message("   \n\n"), None);
    }

    const CLOUDKIT_INTRO: &str = "CloudKit can do this without breaking the open-source rules: no server, no APNs key, no developer bill.\n\n- Push logic is built.\n- Tests run against a simulated iCloud.\n\n";

    #[test]
    fn legacy_card_blocked_with_decide_still_parses_the_same() {
        let msg = format!(
            "{CLOUDKIT_INTRO}---\n**STATUS: BLOCKED**\n\n**ASK**\n- Prototype CloudKit pushes with no hosted service → logic built and tested; real delivery waits on a one-time developer-portal setup, which this task ruled out.\n\n**PROOF**\n- `swift test` (I re-ran it): 11 passed, 0 failures, all against the simulated iCloud.\n- Not verified: real CloudKit or delivery to any real device.\n\n**DECIDE**\n- Do the portal setup on team BSH2UEDLU5, the five steps under \"What blocks it\", so I can wire it in and test delivery on your iPhone?\n"
        );
        let d = digest_assistant_message(&msg).unwrap();
        assert_eq!(d.status.as_deref(), Some("BLOCKED"));
        assert_eq!(
            d.decide.as_deref(),
            Some("- Do the portal setup on team BSH2UEDLU5, the five steps under \"What blocks it\", so I can wire it in and test delivery on your iPhone?")
        );
        assert_eq!(
            d.tldr.as_deref(),
            Some("CloudKit can do this without breaking the open-source rules: no server, no APNs key, no developer bill.")
        );
        assert_eq!(d.you_check, None);
    }

    #[test]
    fn new_done_card_uses_result_as_tldr() {
        let msg = "Long detail above the card.\n\n---\n**STATUS: DONE**\n\n**RESULT:** Master Chief can now read Scout's connections ([preview](</abs/path/p.html>)).\n\n**PROOF:** Rebuilt, asked for 3 emails in a real thread, got them.\n";
        let d = digest_assistant_message(msg).unwrap();
        assert_eq!(d.status.as_deref(), Some("DONE"));
        assert_eq!(
            d.tldr.as_deref(),
            Some("Master Chief can now read Scout's connections ([preview](</abs/path/p.html>)).")
        );
        assert_eq!(d.decide, None);
        assert_eq!(d.you_check, None);
    }

    #[test]
    fn new_card_proof_inline_is_kept() {
        let msg = "Detail.\n\n---\n**STATUS: DONE**\n\n**RESULT:** Fixed it.\n\n**PROOF:** Tested locally, 13 checks pass.\n";
        let d = digest_assistant_message(msg).unwrap();
        assert_eq!(d.proof.as_deref(), Some("Tested locally, 13 checks pass."));
        assert_eq!(d.tldr.as_deref(), Some("Fixed it."));
    }

    #[test]
    fn legacy_card_proof_block_is_kept() {
        let msg = "TLDR: Done.\n\n---\n**STATUS: DONE**\n\n**PROOF**\n- ran the suite\n- all green\n\n**NEXT**\n- later\n";
        let d = digest_assistant_message(msg).unwrap();
        assert_eq!(d.proof.as_deref(), Some("- ran the suite\n- all green"));
    }

    #[test]
    fn card_without_proof_has_none() {
        let msg = "Detail.\n\n---\n**STATUS: DONE**\n\n**RESULT:** Fixed it.\n";
        let d = digest_assistant_message(msg).unwrap();
        assert_eq!(d.proof, None);
    }

    #[test]
    fn new_decision_needed_card_has_result_and_decide() {
        let msg = "Detail.\n\n---\n**STATUS: DECISION NEEDED**\n\n**RESULT:** Both header layouts are built.\n\n**DECIDE:** Ship compact (my pick) or two-row?\n";
        let d = digest_assistant_message(msg).unwrap();
        assert_eq!(d.status.as_deref(), Some("DECISION NEEDED"));
        assert_eq!(d.tldr.as_deref(), Some("Both header layouts are built."));
        assert_eq!(
            d.decide.as_deref(),
            Some("Ship compact (my pick) or two-row?")
        );
    }

    #[test]
    fn new_blocked_card_decide_does_not_swallow_result() {
        let msg = "Detail.\n\n---\n**STATUS: BLOCKED**\n\n**DECIDE:** Will you turn on the iCloud capability in the Apple developer account, or should I drop this approach?\n\n**RESULT:** Works: the sync prototype passes in simulation. Blocked: it is not wired into the app, because that needs Apple account setup only you can do.\n";
        let d = digest_assistant_message(msg).unwrap();
        assert_eq!(d.status.as_deref(), Some("BLOCKED"));
        assert_eq!(
            d.decide.as_deref(),
            Some("Will you turn on the iCloud capability in the Apple developer account, or should I drop this approach?")
        );
        assert_eq!(
            d.tldr.as_deref(),
            Some("Works: the sync prototype passes in simulation. Blocked: it is not wired into the app, because that needs Apple account setup only you can do.")
        );
    }

    #[test]
    fn new_needs_your_check_card_sets_you_check() {
        let msg = "Detail.\n\n---\n**STATUS: NEEDS YOUR CHECK**\n\n**RESULT:** The banner is built.\n\n**YOU CHECK:** Open the app on your iPhone; a banner should appear.\n";
        let d = digest_assistant_message(msg).unwrap();
        assert_eq!(d.status.as_deref(), Some("NEEDS YOUR CHECK"));
        assert_eq!(d.tldr.as_deref(), Some("The banner is built."));
        assert_eq!(
            d.you_check.as_deref(),
            Some("Open the app on your iPhone; a banner should appear.")
        );
        assert_eq!(d.decide, None);
    }

    #[test]
    fn result_tldr_is_clipped_to_tldr_cap() {
        let msg = format!(
            "---\n**STATUS: DONE**\n\n**RESULT:** {}\n",
            "word ".repeat(400)
        );
        let tldr = digest_assistant_message(&msg).unwrap().tldr.unwrap();
        assert!(tldr.ends_with('…'));
        assert!(tldr.chars().count() <= DIGEST_TLDR_CHARS + 1);
        assert!(
            tldr.chars().count() > 400,
            "clipped at the 500 TLDR cap, not the 700 field cap"
        );
    }

    #[test]
    fn prose_results_line_is_not_a_result_field() {
        let d = digest_assistant_message("Intro paragraph.\n\nRESULTS: all good\n").unwrap();
        assert_eq!(d.tldr.as_deref(), Some("Intro paragraph."));
        let d = digest_assistant_message("Intro paragraph.\n\nResult: fine\n").unwrap();
        assert_eq!(d.tldr.as_deref(), Some("Intro paragraph."));
        // A message that is only the prose line: it stays the first paragraph, not a field.
        let d = digest_assistant_message("RESULTS: all good").unwrap();
        assert_eq!(d.tldr.as_deref(), Some("RESULTS: all good"));
    }
}

#[test]
fn digest_backfill_fills_old_rows_once() {
    let root = temp_root();
    let (_, h) = open(&root).unwrap();
    let mut v = fixture();
    v["sessions"][0]["messages"][1]["text"] = json!("TLDR: all good\n\n**STATUS: DONE**");
    h.save(&serde_json::from_value(v).unwrap(), true).unwrap();
    drop(h);
    let path = root.join("workspace.db");
    let conn = Connection::open(&path).unwrap();
    let body: String = conn
        .query_row("SELECT body FROM sessions ORDER BY id LIMIT 1", [], |r| {
            r.get(0)
        })
        .unwrap();
    let id: String = conn
        .query_row("SELECT id FROM sessions ORDER BY id LIMIT 1", [], |r| {
            r.get(0)
        })
        .unwrap();
    let mut value: Value = serde_json::from_str(&body).unwrap();
    value["summary"]
        .as_object_mut()
        .unwrap()
        .remove("last_assistant_digest");
    conn.execute(
        "UPDATE sessions SET body=?1 WHERE id=?2",
        params![value.to_string(), id],
    )
    .unwrap();
    conn.execute("DELETE FROM meta WHERE key=?1", [DIGEST_BACKFILL_KEY])
        .unwrap();
    drop(conn);
    let (db, _h) = open(&root).unwrap();
    let s = db
        .sessions
        .iter()
        .find(|s| s.id == id)
        .unwrap()
        .summary
        .clone()
        .unwrap();
    let d = s.last_assistant_digest.expect("digest backfilled");
    assert_eq!(
        (d.status.as_deref(), d.tldr.as_deref()),
        (Some("DONE"), Some("all good"))
    );
    let _ = fs::remove_dir_all(root);
}

#[test]
fn digest_backfill_skips_corrupt_row_and_retries() {
    let root = temp_root();
    let (_, h) = open(&root).unwrap();
    let mut v = fixture();
    v["sessions"][0]["messages"][1]["text"] = json!("TLDR: all good");
    h.save(&serde_json::from_value(v).unwrap(), true).unwrap();
    drop(h);
    let conn = Connection::open(root.join(DB_FILE)).unwrap();
    let ids: Vec<String> = {
        let mut st = conn.prepare("SELECT id FROM sessions ORDER BY id").unwrap();
        st.query_map([], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect()
    };
    let strip = |id: &str| {
        let body: String = conn
            .query_row("SELECT body FROM sessions WHERE id=?1", [id], |r| r.get(0))
            .unwrap();
        let mut value: Value = serde_json::from_str(&body).unwrap();
        value["summary"]
            .as_object_mut()
            .unwrap()
            .remove("last_assistant_digest");
        conn.execute(
            "UPDATE sessions SET body=?1 WHERE id=?2",
            params![value.to_string(), id],
        )
        .unwrap();
    };
    strip(&ids[0]);
    conn.execute(
        "UPDATE sessions SET body='{not json' WHERE id=?1",
        [&ids[1]],
    )
    .unwrap();
    conn.execute("DELETE FROM meta WHERE key=?1", [DIGEST_BACKFILL_KEY])
        .unwrap();
    drop(conn);
    // Corrupt row: the pass logs and skips it instead of failing the whole run, and open never fails on backfill.
    let mut conn = Connection::open(root.join(DB_FILE)).unwrap();
    backfill_digests(&mut conn, &root);
    let body: String = conn
        .query_row("SELECT body FROM sessions WHERE id=?1", [&ids[0]], |r| {
            r.get(0)
        })
        .unwrap();
    assert!(body.contains("\"tldr\":\"all good\""), "{body}");
    let marker: Option<String> = conn
        .query_row(
            "SELECT value FROM meta WHERE key=?1",
            [DIGEST_BACKFILL_KEY],
            |r| r.get(0),
        )
        .optional()
        .unwrap();
    assert_eq!(marker, None, "marker unset so the pass retries");
    let _ = fs::remove_dir_all(root);
}

#[test]
fn message_quotes_survive_save_and_reload() {
    let root = temp_root();
    let (_, h) = open(&root).unwrap();
    let mut fx = fixture();
    fx["sessions"][0]["messages"][1]["quotes"] =
        json!([{"id":"m1","author":"user","excerpt":"hello"}]);
    let db: Database = serde_json::from_value(fx).unwrap();
    h.save(&db, true).unwrap();
    drop(h);
    let (_, h) = open(&root).unwrap();
    let rows = h.load_thread("t1").unwrap();
    assert_eq!(
        rows[1].quotes,
        vec![crate::runtime::Quote {
            id: "m1".into(),
            author: "user".into(),
            excerpt: "hello".into()
        }]
    );
    assert!(rows[0].quotes.is_empty());
    let _ = fs::remove_dir_all(root);
}

#[test]
fn quotes_attached_to_an_already_persisted_message_are_rewritten_and_survive_reload() {
    let root = temp_root();
    let (_, h) = open(&root).unwrap();
    let mut db: Database = serde_json::from_value(fixture()).unwrap();
    h.save(&db, true).unwrap();
    assert!(h.load_thread("t1").unwrap()[1].quotes.is_empty());
    // Same ids, same text: only the quotes of the stored reply change.
    let quote = crate::runtime::Quote {
        id: "m1".into(),
        author: "user".into(),
        excerpt: "hello".into(),
    };
    let session = db.sessions.iter_mut().find(|s| s.id == "t1").unwrap();
    session.messages[1].quotes = vec![quote.clone()];
    h.save(&db, false).unwrap();
    drop(h);
    let (_, h) = open(&root).unwrap();
    assert_eq!(h.load_thread("t1").unwrap()[1].quotes, vec![quote]);
    let _ = fs::remove_dir_all(root);
}

#[test]
fn writer_connection_overwrites_deleted_rows_and_can_truncate_the_wal() {
    let root = temp_root();
    let (_, h) = open(&root).unwrap();
    let secure: i64 = h
        .lock()
        .conn
        .query_row("PRAGMA secure_delete", [], |r| r.get(0))
        .unwrap();
    assert_ne!(secure, 0, "deleted private-thread rows must be zeroed, not just unlinked");
    h.checkpoint_truncate("test");
    let wal = fs::metadata(root.join("workspace.db-wal")).map(|m| m.len()).unwrap_or(0);
    assert_eq!(wal, 0, "checkpoint_truncate leaves an empty WAL");
    let _ = fs::remove_dir_all(root);
}

#[test]
fn a_card_that_opens_with_the_request_digests_like_one_without() {
    let card = |request: &str| format!("Fixed the footer.\n\n---\n\n{request}**STATUS: DECISION NEEDED**\n\n**DECIDE:** Ship it?\n\n**RESULT:** The footer is fixed.");
    let with = digest_assistant_message(&card("**REQUEST:** Fix the footer.\n\n")).unwrap();
    assert!(with == digest_assistant_message(&card("")).unwrap());
    assert_eq!(with.tldr.as_deref(), Some("The footer is fixed."));
    let body = crate::notice_text::notification_body(&card("**REQUEST:** Repair it please.\n\n"), 200);
    assert!(!body.contains("Repair it"), "{body}");
}
