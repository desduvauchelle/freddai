// Paired devices can request only bundled catalog entries, never the general skills RPC.
use freddai_core::{runtime::Database, skills};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::Path;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Query {
    List { project: String },
    Install { project: String, source: String },
}

#[derive(Deserialize)]
struct Entry {
    source: String,
    name: Option<String>,
}

impl Entry {
    fn matches(&self, skill: &Value) -> bool {
        let folder = self.source.rsplit('/').next().unwrap();
        let name = self.name.as_deref().unwrap_or(folder);
        ["name", "folder"].iter().any(|key| {
            skill[*key]
                .as_str()
                .is_some_and(|s| s.eq_ignore_ascii_case(folder) || s.eq_ignore_ascii_case(name))
        })
    }
}

pub(super) fn run(root: &Path, db: &Database, input: &Value) -> Result<Value, String> {
    dispatch(db, input, |action, project| {
        let (claude_homes, codex_homes) = skills::account_homes(root, &json!(db.accounts));
        skills::handle(
            root,
            skills::Request {
                project,
                claude_homes,
                codex_homes,
                action,
            },
        )
    })
}

fn dispatch(
    db: &Database,
    input: &Value,
    call: impl Fn(skills::Action, Option<String>) -> Result<Value, String>,
) -> Result<Value, String> {
    let query: Query =
        serde_json::from_value(input.clone()).map_err(|e| format!("skill_catalog: {e}"))?;
    let entries: Vec<Entry> = serde_json::from_str(include_str!(
        "../../../../packages/app/src/skills/catalog.json"
    ))
    .map_err(|e| format!("skill_catalog manifest: {e}"))?;
    let (project, install) = match query {
        Query::List { project } => (project, None),
        Query::Install { project, source } => (
            project,
            Some(
                entries
                    .iter()
                    .find(|e| e.source == source)
                    .ok_or("Unknown skill catalog source")?,
            ),
        ),
    };
    let path = if project.is_empty() {
        None
    } else {
        Some(
            db.projects
                .iter()
                .find(|p| {
                    p.id == project
                        && !p.is_chief()
                        && !p.is_scout_workspace()
                        && !p.path.is_empty()
                })
                .ok_or("Skill project unavailable")?
                .path
                .clone(),
        )
    };
    let scope = if path.is_some() { "project" } else { "global" };
    let list = call(skills::Action::List, path.clone())?;
    let skills = list["skills"].as_array().ok_or("Missing skills list")?;
    let mut installed = Vec::new();
    for entry in &entries {
        if skills
            .iter()
            .any(|s| s["scope"] == scope && entry.matches(s))
        {
            installed.push(&entry.source);
        }
    }
    let Some(entry) = install else {
        return Ok(json!(installed));
    };
    if installed.contains(&&entry.source) {
        return Err(format!("skill_exists: {}", entry.source));
    }
    let result = call(
        skills::Action::Install {
            source: entry.source.clone(),
            scope: scope.into(),
            skill: Some(
                entry
                    .source
                    .splitn(3, '/')
                    .nth(2)
                    .ok_or("Invalid skill catalog path")?
                    .into(),
            ),
            replace: false,
        },
        path,
    )?;
    if !entry.matches(&result) || result["scope"] != scope {
        return Err("Unexpected skill install result. Check Skills on your Mac.".into());
    }
    installed.push(&entry.source);
    Ok(json!(installed))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_untrusted_inputs_before_any_access() {
        crate::companion_operations::validate("skill_catalog").unwrap();
        for input in [
            json!({"action":"install","project":"","source":"evil/repo"}),
            json!({"action":"list","project":"/tmp"}),
            json!({"action":"install","project":"","source":"anthropics/skills/skills/pdf","replace":true}),
            json!({"action":"install","source":"anthropics/skills/skills/pdf"}),
            json!({"action":"list","project":"","codexHomes":["/tmp"]}),
            json!({"action":"remove","project":""}),
        ] {
            assert!(dispatch(&Database::default(), &input, |_, _| panic!(
                "unexpected request"
            ))
            .is_err());
        }
    }

    #[test]
    fn limits_results_and_routes_only_explicit_project_installs() {
        let mut db = Database::default();
        db.projects.push(serde_json::from_value(json!({"id":"p","name":"P","path":"/fixture","color":"#000000","policy":"fixed","account":null,"last":null})).unwrap());
        let source = "vercel-labs/agent-skills/skills/react-best-practices";
        let call = |action, project: Option<String>| match action {
            skills::Action::List => Ok(
                json!({"skills":[{"name":"vercel-react-best-practices","scope":"global"},{"name":"private","scope":"global"}]}),
            ),
            skills::Action::Install {
                source: src,
                scope,
                skill,
                replace,
            } => {
                assert_eq!(project.as_deref(), Some("/fixture"));
                assert_eq!(scope, "project");
                assert_eq!(src, source);
                assert_eq!(skill.as_deref(), Some("skills/react-best-practices"));
                assert!(!replace);
                Ok(json!({"folder":"react-best-practices","scope":"project"}))
            }
            _ => panic!(),
        };
        assert_eq!(
            dispatch(&db, &json!({"action":"list","project":""}), call).unwrap(),
            json!([source])
        );
        assert!(dispatch(
            &db,
            &json!({"action":"install","project":"","source":source}),
            call
        )
        .unwrap_err()
        .contains("skill_exists"));
        assert_eq!(
            dispatch(
                &db,
                &json!({"action":"install","project":"p","source":source}),
                call
            )
            .unwrap(),
            json!([source])
        );
    }
}
