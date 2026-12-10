//! Local index `<root>/connectors/apple-mail-index.sqlite`: message id -> account, RFC Message-ID, thread id, last known mailbox,
//! date. Filled whenever messages are listed or fetched. It holds identifiers only, never subjects, senders or bodies.
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

type R<T> = Result<T, String>;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoxRef {
    pub name: String,
    pub container: Option<String>,
}

impl BoxRef {
    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({"name": self.name, "container": self.container})
    }
    pub fn from_json(v: &serde_json::Value) -> Option<BoxRef> {
        Some(BoxRef {
            name: v["name"].as_str()?.to_owned(),
            container: v["container"].as_str().map(str::to_owned),
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    pub id: String,
    /// RFC 5322 Message-ID without angle brackets.
    pub rfc: String,
    pub thread_id: String,
    pub mailbox: BoxRef,
    pub date_ms: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DraftEntry {
    pub id: String,
    pub rfc: String,
    pub thread_id: Option<String>,
}

pub struct Index {
    path: PathBuf,
}

fn err(what: &str, e: impl std::fmt::Display) -> String {
    format!("apple_mail: index: {what}: {e}")
}

impl Index {
    pub fn at(root: &Path) -> Index {
        Index {
            path: root.join("connectors").join("apple-mail-index.sqlite"),
        }
    }

    fn conn(&self) -> R<Connection> {
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir)
                .map_err(|e| err(&format!("cannot create {}", dir.display()), e))?;
        }
        let c = Connection::open(&self.path)
            .map_err(|e| err(&format!("cannot open {}", self.path.display()), e))?;
        c.busy_timeout(std::time::Duration::from_secs(10))
            .map_err(|e| err("busy timeout", e))?;
        c.execute_batch(
            "CREATE TABLE IF NOT EXISTS messages (
                account TEXT NOT NULL, id TEXT NOT NULL, rfc TEXT NOT NULL, thread_id TEXT NOT NULL,
                box_name TEXT NOT NULL, box_container TEXT, date_ms INTEGER NOT NULL,
                PRIMARY KEY (account, id));
             CREATE INDEX IF NOT EXISTS messages_thread ON messages (account, thread_id);
             CREATE TABLE IF NOT EXISTS drafts (
                account TEXT NOT NULL, id TEXT NOT NULL, rfc TEXT NOT NULL, thread_id TEXT,
                PRIMARY KEY (account, id));",
        )
        .map_err(|e| err("cannot create tables", e))?;
        Ok(c)
    }

    pub fn upsert(&self, account: &str, entries: &[Entry]) -> R<()> {
        if entries.is_empty() {
            return Ok(());
        }
        let mut c = self.conn()?;
        let tx = c.transaction().map_err(|e| err("begin", e))?;
        for e in entries {
            tx.execute(
                "INSERT INTO messages (account, id, rfc, thread_id, box_name, box_container, date_ms) VALUES (?1,?2,?3,?4,?5,?6,?7)
                 ON CONFLICT(account, id) DO UPDATE SET rfc=?3, thread_id=?4, box_name=?5, box_container=?6, date_ms=?7",
                params![account, e.id, e.rfc, e.thread_id, e.mailbox.name, e.mailbox.container, e.date_ms],
            )
            .map_err(|er| err("cannot write", er))?;
        }
        tx.commit().map_err(|e| err("commit", e))
    }

    fn row(r: &rusqlite::Row) -> rusqlite::Result<Entry> {
        Ok(Entry {
            id: r.get(0)?,
            rfc: r.get(1)?,
            thread_id: r.get(2)?,
            mailbox: BoxRef {
                name: r.get(3)?,
                container: r.get(4)?,
            },
            date_ms: r.get(5)?,
        })
    }

    pub fn get(&self, account: &str, id: &str) -> R<Option<Entry>> {
        self.conn()?
            .query_row(
                "SELECT id, rfc, thread_id, box_name, box_container, date_ms FROM messages WHERE account=?1 AND id=?2",
                params![account, id],
                Self::row,
            )
            .optional()
            .map_err(|e| err("cannot read", e))
    }

    /// Oldest first.
    pub fn by_thread(&self, account: &str, thread_id: &str) -> R<Vec<Entry>> {
        let c = self.conn()?;
        let mut st = c
            .prepare("SELECT id, rfc, thread_id, box_name, box_container, date_ms FROM messages WHERE account=?1 AND thread_id=?2 ORDER BY date_ms ASC, id ASC")
            .map_err(|e| err("cannot read", e))?;
        let rows = st
            .query_map(params![account, thread_id], Self::row)
            .map_err(|e| err("cannot read", e))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| err("cannot read", e))
    }

    pub fn set_box(&self, account: &str, id: &str, b: &BoxRef) -> R<()> {
        self.conn()?
            .execute(
                "UPDATE messages SET box_name=?3, box_container=?4 WHERE account=?1 AND id=?2",
                params![account, id, b.name, b.container],
            )
            .map(|_| ())
            .map_err(|e| err("cannot update", e))
    }

    pub fn put_draft(&self, account: &str, d: &DraftEntry) -> R<()> {
        self.conn()?
            .execute(
                "INSERT INTO drafts (account, id, rfc, thread_id) VALUES (?1,?2,?3,?4) ON CONFLICT(account, id) DO UPDATE SET rfc=?3, thread_id=?4",
                params![account, d.id, d.rfc, d.thread_id],
            )
            .map(|_| ())
            .map_err(|e| err("cannot write draft", e))
    }

    pub fn get_draft(&self, account: &str, id: &str) -> R<Option<DraftEntry>> {
        self.conn()?
            .query_row(
                "SELECT id, rfc, thread_id FROM drafts WHERE account=?1 AND id=?2",
                params![account, id],
                |r| {
                    Ok(DraftEntry {
                        id: r.get(0)?,
                        rfc: r.get(1)?,
                        thread_id: r.get(2)?,
                    })
                },
            )
            .optional()
            .map_err(|e| err("cannot read draft", e))
    }

    pub fn delete_draft(&self, account: &str, id: &str) -> R<()> {
        self.conn()?
            .execute(
                "DELETE FROM drafts WHERE account=?1 AND id=?2",
                params![account, id],
            )
            .map(|_| ())
            .map_err(|e| err("cannot delete draft", e))
    }

    /// Forgets everything known about one Mail account (when it is disabled).
    pub fn forget_account(&self, account: &str) -> R<()> {
        if !self.path.exists() {
            return Ok(());
        }
        let c = self.conn()?;
        c.execute("DELETE FROM messages WHERE account=?1", params![account])
            .map_err(|e| err("cannot clear", e))?;
        c.execute("DELETE FROM drafts WHERE account=?1", params![account])
            .map_err(|e| err("cannot clear", e))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp() -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "scout-applemail-index-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&d).unwrap();
        d
    }
    fn entry(id: &str, thread: &str, ms: i64) -> Entry {
        Entry {
            id: id.into(),
            rfc: format!("{id}@x"),
            thread_id: thread.into(),
            mailbox: BoxRef {
                name: "INBOX".into(),
                container: None,
            },
            date_ms: ms,
        }
    }

    #[test]
    fn upsert_get_thread_and_move() {
        let ix = Index::at(&tmp());
        ix.upsert(
            "a1",
            &[
                entry("m1", "t1", 20),
                entry("m2", "t1", 10),
                entry("m3", "t2", 5),
            ],
        )
        .unwrap();
        assert_eq!(ix.get("a1", "m1").unwrap().unwrap().rfc, "m1@x");
        assert!(ix.get("a2", "m1").unwrap().is_none(), "account scoped");
        assert_eq!(
            ix.by_thread("a1", "t1")
                .unwrap()
                .iter()
                .map(|e| e.id.as_str())
                .collect::<Vec<_>>(),
            ["m2", "m1"]
        );
        let moved = BoxRef {
            name: "All Mail".into(),
            container: Some("[Gmail]".into()),
        };
        ix.set_box("a1", "m1", &moved).unwrap();
        assert_eq!(ix.get("a1", "m1").unwrap().unwrap().mailbox, moved);
        ix.upsert("a1", &[entry("m1", "t1", 21)]).unwrap();
        assert_eq!(ix.get("a1", "m1").unwrap().unwrap().date_ms, 21);
        ix.forget_account("a1").unwrap();
        assert!(ix.get("a1", "m1").unwrap().is_none());
    }

    #[test]
    fn drafts_roundtrip() {
        let ix = Index::at(&tmp());
        let d = DraftEntry {
            id: "d1".into(),
            rfc: "d1@x".into(),
            thread_id: Some("t1".into()),
        };
        ix.put_draft("a1", &d).unwrap();
        assert_eq!(ix.get_draft("a1", "d1").unwrap(), Some(d));
        ix.delete_draft("a1", "d1").unwrap();
        assert!(ix.get_draft("a1", "d1").unwrap().is_none());
    }
}
