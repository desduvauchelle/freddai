//! Central provider mappings, shared by all clients and resolved immediately before AI execution.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::HashMap, process::Command};
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq)]
pub struct Mapping {
    pub family: String,
    pub effort: String,
}
pub type Configuration = HashMap<String, HashMap<String, Mapping>>;
pub fn validate(config: &Configuration) -> Result<(), String> {
    if config.len() > 100 {
        return Err("Too many provider mappings".into());
    }
    for (provider, levels) in config {
        if provider.is_empty()
            || provider.len() > 100
            || !provider
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        {
            return Err("Invalid provider".into());
        }
        for (level, mapping) in levels {
            if (!["codex", "claude"].contains(&provider.as_str()) && mapping.effort != "default")
                || !["smart", "normal", "fast"].contains(&level.as_str())
                || mapping.family.len() > 120
                || !mapping
                    .family
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._/-".contains(&c))
                || !(["default", "low", "medium", "high", "xhigh", "max"]
                    .contains(&mapping.effort.as_str())
                    || (provider == "claude" && mapping.effort == "ultracode"))
            {
                return Err("Invalid model configuration".into());
            }
        }
    }
    Ok(())
}
pub fn mapping(config: &Configuration, provider: &str, level: &str) -> Mapping {
    config
        .get(provider)
        .and_then(|p| p.get(level))
        .cloned()
        .unwrap_or_else(|| Mapping {
            family: match (provider, level) {
                ("codex", "smart") => "astra",
                ("codex", "normal") => "sol",
                ("codex", "fast") => "luna",
                ("claude", "smart") => "fable",
                ("claude", "normal") => "opus",
                ("claude", "fast") => "sonnet",
                ("antigravity", "smart") => "gemini-4-neon",
                ("antigravity", "normal" | "fast") => "gemini-4-hydrogen",
                _ => "",
            }
            .into(),
            effort: if provider == "codex" && level != "fast" {
                "medium"
            } else {
                "default"
            }
            .into(),
        })
}
pub fn level(model: Option<&str>) -> Result<Option<&str>, String> {
    match model.filter(|s| !s.is_empty()) {
        None => Ok(Some("normal")),
        Some(id) if id.starts_with("freddai-level:") => {
            let name = id.split(':').nth(1).unwrap_or("");
            if ["smart", "normal", "fast"].contains(&name) {
                Ok(Some(name))
            } else {
                Err("Invalid model level".into())
            }
        }
        Some("freddai-custom:") => Err("Choose a specific model for Custom difficulty.".into()),
        _ => Ok(None),
    }
}
/// Per-category task routing: which agent and difficulty level `freddai_start_task` uses, set in Settings.
pub const ROUTE_KEYS: [&str; 5] = ["chief", "coding", "research", "writing", "other"];
pub const TASK_CATEGORIES: [&str; 4] = ["coding", "research", "writing", "other"];
pub const DIFFICULTIES: [&str; 3] = ["smart", "normal", "fast"];
/// One category's preference: agents in order of preference (most preferred first) and a level.
/// Reads the legacy single `account` too; always writes both `accounts` and the legacy `account`
/// (the first entry) so an older client still shows something.
#[derive(Clone, Debug, PartialEq)]
pub struct TaskRoute {
    pub accounts: Vec<String>,
    pub level: String,
}
#[derive(Deserialize)]
struct RawTaskRoute {
    #[serde(default)]
    accounts: Option<Vec<String>>,
    #[serde(default)]
    account: Option<String>,
    #[serde(default = "auto")]
    level: String,
}
impl<'de> Deserialize<'de> for TaskRoute {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let raw = RawTaskRoute::deserialize(d)?;
        Ok(Self {
            accounts: raw
                .accounts
                .unwrap_or_else(|| raw.account.into_iter().collect()),
            level: raw.level,
        })
    }
}
impl Serialize for TaskRoute {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        serde_json::json!({"accounts": self.accounts, "account": self.accounts.first(), "level": self.level}).serialize(s)
    }
}
fn auto() -> String {
    "auto".into()
}
impl Default for TaskRoute {
    fn default() -> Self {
        Self {
            accounts: vec![],
            level: auto(),
        }
    }
}
pub type TaskRouting = HashMap<String, TaskRoute>;
pub const MAX_ROUTE_ACCOUNTS: usize = 8;
/// Checks key names, levels, account lists (existing, no duplicates, at most 8) and, through `account_exists`, that every account is real.
pub fn validate_routing(
    routing: &TaskRouting,
    account_exists: &dyn Fn(&str) -> bool,
) -> Result<(), String> {
    for (key, route) in routing {
        if !ROUTE_KEYS.contains(&key.as_str()) {
            return Err(format!(
                "task_routing: unknown category '{key}'; allowed: {}",
                ROUTE_KEYS.join(", ")
            ));
        }
        if route.level != "auto" && !DIFFICULTIES.contains(&route.level.as_str()) {
            return Err(format!(
                "task_routing.{key}.level '{}' is invalid; allowed: auto, smart, normal, fast",
                route.level
            ));
        }
        if route.accounts.len() > MAX_ROUTE_ACCOUNTS {
            return Err(format!("task_routing.{key}.accounts has {} entries; at most {MAX_ROUTE_ACCOUNTS} are allowed", route.accounts.len()));
        }
        for (n, id) in route.accounts.iter().enumerate() {
            if route.accounts[..n].contains(id) {
                return Err(format!(
                    "task_routing.{key}.accounts lists '{id}' more than once"
                ));
            }
            if !account_exists(id) {
                return Err(format!(
                    "task_routing.{key}.accounts '{id}' is not an existing account"
                ));
            }
        }
    }
    Ok(())
}
/// The fixed level Master Chief and project managers must run every turn at, if one is set.
pub fn chief_level(routing: &TaskRouting) -> Option<&str> {
    routing
        .get("chief")
        .map(|r| r.level.as_str())
        .filter(|l| DIFFICULTIES.contains(l))
}
#[derive(Clone, Debug, PartialEq)]
pub struct RouteDecision {
    /// The category route's accounts in order of preference (the caller still checks they exist).
    pub accounts: Vec<String>,
    /// `freddai-level:<level>` to launch with, or None to leave the project/provider model alone.
    pub model: Option<String>,
    /// The level actually applied (`model` without its prefix).
    pub level: Option<String>,
    pub reason: String,
}
/// Decide the model for a delegated task. `project_model` is `Project.model`.
pub fn route(
    routing: &TaskRouting,
    category: Option<&str>,
    difficulty: Option<&str>,
    project_model: Option<&str>,
) -> Result<RouteDecision, String> {
    route_with(routing, category, difficulty, project_model, false)
}
/// Same as `route`, but the category's stored fixed level is ignored: it was tuned for agents that are unavailable
/// right now, so the caller's difficulty decides (like `auto`; a project's concrete model pin still wins).
pub fn route_ignoring_fixed_level(
    routing: &TaskRouting,
    category: Option<&str>,
    difficulty: Option<&str>,
    project_model: Option<&str>,
) -> Result<RouteDecision, String> {
    route_with(routing, category, difficulty, project_model, true)
}
fn route_with(
    routing: &TaskRouting,
    category: Option<&str>,
    difficulty: Option<&str>,
    project_model: Option<&str>,
    ignore_fixed: bool,
) -> Result<RouteDecision, String> {
    if let Some(c) = category.filter(|c| !TASK_CATEGORIES.contains(c)) {
        return Err(format!(
            "Invalid category '{c}'; allowed: {}",
            TASK_CATEGORIES.join(", ")
        ));
    }
    if let Some(d) = difficulty.filter(|d| !DIFFICULTIES.contains(d)) {
        return Err(format!(
            "Invalid difficulty '{d}'; allowed: {}",
            DIFFICULTIES.join(", ")
        ));
    }
    let route = category.and_then(|c| routing.get(c));
    let accounts: Vec<String> = route.map(|r| r.accounts.clone()).unwrap_or_default();
    let decide = |level: &str, reason: String| RouteDecision {
        accounts: accounts.clone(),
        model: Some(format!("freddai-level:{level}")),
        level: Some(level.into()),
        reason,
    };
    if let Some((c, r)) = category
        .zip(route)
        .filter(|(_, r)| !ignore_fixed && DIFFICULTIES.contains(&r.level.as_str()))
    {
        // A fixed level legitimately overrides the caller (Settings says so), but never silently.
        let reason = match difficulty.filter(|d| *d != r.level) {
            Some(d) => format!(
                "{c} preference: fixed {} (caller asked {d}; Task routing in Settings pins this level)",
                r.level
            ),
            None => format!("{c} preference: fixed {}", r.level),
        };
        return Ok(decide(&r.level, reason));
    }
    let unavailable = category
        .filter(|_| ignore_fixed && route.is_some())
        .map(|c| format!("{c} preference unavailable"));
    if let Some(m) = project_model.filter(|m| *m != "latest" && !m.starts_with("freddai-level:")) {
        return Ok(RouteDecision {
            accounts,
            model: None,
            level: None,
            reason: format!("project pins model {m}"),
        });
    }
    let label = unavailable.as_deref().unwrap_or("auto");
    Ok(match difficulty {
        Some(d) => decide(d, format!("{label}: caller rated {d}")),
        None => RouteDecision {
            accounts,
            model: None,
            level: None,
            reason: format!("{label}: no difficulty given"),
        },
    })
}
fn version(id: &str) -> Vec<u64> {
    id.split(|c: char| !c.is_ascii_digit())
        .filter(|s| !s.is_empty())
        .filter_map(|s| s.parse().ok())
        .collect()
}
pub fn resolve_codex<'a>(family: &str, effort: &str, rows: &'a [Value]) -> Result<&'a str, String> {
    // Exact IDs are pinned; a bare family follows the newest numeric release.
    let exact = rows
        .iter()
        .find(|r| r["model"] == family && r["hidden"] != true);
    let mut matches: Vec<_> = rows
        .iter()
        .filter(|r| r["hidden"] != true)
        .filter_map(|r| r["model"].as_str().map(|id| (id, r)))
        .filter(|(id, _)| {
            id.split(|c: char| !c.is_ascii_alphanumeric())
                .any(|w| w.eq_ignore_ascii_case(family))
        })
        .collect();
    matches.sort_by(|a, b| version(b.0).cmp(&version(a.0)));
    let (id,row) = exact.and_then(|r| r["model"].as_str().map(|id|(id,r))).or_else(||matches.first().copied()).ok_or_else(||{
        let available: Vec<&str> = rows.iter().filter(|r| r["hidden"] != true).filter_map(|r| r["model"].as_str()).collect();
        let available = if available.is_empty() { "none".to_string() } else { available.join(", ") };
        format!("No available model at this level on this account (it has: {available}). Pick another level or connection, or choose Custom.")
    })?;
    if effort != "default"
        && !row["supportedReasoningEfforts"]
            .as_array()
            .is_some_and(|es| es.iter().any(|e| e["reasoningEffort"] == effort))
    {
        return Err(format!(
            "Model '{id}' does not support '{effort}' reasoning. Update Model configuration."
        ));
    }
    Ok(id)
}
/// Attach account-specific preview matches using the same resolver as launch.
pub fn annotate_catalog(rows: &mut [Value]) {
    let families: std::collections::BTreeSet<String> = rows
        .iter()
        .filter_map(|row| row["model"].as_str())
        .flat_map(|id| {
            id.split(|c: char| !c.is_ascii_alphanumeric())
                .chain(std::iter::once(id))
        })
        .filter(|word| !word.is_empty())
        .map(str::to_owned)
        .collect();
    for family in families {
        if let Ok(id) = crate::model_levels::resolve_codex(&family, "default", rows) {
            let id = id.to_owned();
            if let Some(row) = rows
                .iter_mut()
                .find(|row| row["model"] == id && row["hidden"] != true)
            {
                if let Some(items) = row["resolvedFamilies"].as_array_mut() {
                    items.push(serde_json::json!(family));
                } else {
                    row["resolvedFamilies"] = serde_json::json!([family]);
                }
            }
        }
    }
}
pub fn resolve(
    config: &Configuration,
    provider: &str,
    model: Option<&str>,
    effort: Option<&str>,
    make_cmd: &dyn Fn() -> Result<Command, String>,
) -> Result<(Option<String>, Option<String>), String> {
    let Some(level) = level(model)? else {
        return Ok((model.map(str::to_owned), effort.map(str::to_owned)));
    };
    let mapping = mapping(config, provider, level);
    let chosen = if mapping.family.is_empty() {
        None
    } else if provider == "codex" {
        let catalog = crate::models::read(make_cmd()?)?;
        Some(
            resolve_codex(
                &mapping.family,
                &mapping.effort,
                catalog.as_array().ok_or("Invalid model catalog")?,
            )?
            .to_owned(),
        )
    } else {
        Some(mapping.family)
    };
    Ok((
        chosen,
        if mapping.effort == "default" {
            None
        } else {
            Some(mapping.effort)
        },
    ))
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn antigravity_levels_default_to_gemini_families() {
        let c = Configuration::new();
        let none = || Err::<Command, String>("no discovery".into());
        assert_eq!(
            resolve(&c, "antigravity", Some("freddai-level:smart"), None, &none)
                .unwrap()
                .0
                .as_deref(),
            Some("gemini-4-neon")
        );
        for l in ["normal", "fast"] {
            assert_eq!(
                resolve(
                    &c,
                    "antigravity",
                    Some(&format!("freddai-level:{l}")),
                    None,
                    &none
                )
                .unwrap()
                .0
                .as_deref(),
                Some("gemini-4-hydrogen")
            );
        }
    }
    #[test]
    fn ultracode_mapping_is_claude_only() {
        let levels = HashMap::from([(
            "smart".into(),
            Mapping {
                family: "opus".into(),
                effort: "ultracode".into(),
            },
        )]);
        let c = HashMap::from([("claude".into(), levels.clone())]);
        assert!(validate(&c).is_ok());
        assert_eq!(
            resolve(&c, "claude", Some("freddai-level:smart"), None, &|| Err(
                "no discovery".into()
            ))
            .unwrap(),
            (Some("opus".into()), Some("ultracode".into()))
        );
        assert!(validate(&HashMap::from([("codex".into(), levels)])).is_err());
    }
    #[test]
    fn follows_versions_and_pins_exact_ids() {
        let rows = vec![
            json!({"model":"gpt-6.9-sol"}),
            json!({"model":"gpt-6.10-sol"}),
            json!({"model":"gpt-8-sol","hidden":true}),
        ];
        assert_eq!(
            resolve_codex("sol", "default", &rows).unwrap(),
            "gpt-6.10-sol"
        );
        assert_eq!(
            resolve_codex("gpt-6.9-sol", "default", &rows).unwrap(),
            "gpt-6.9-sol"
        );
        assert!(resolve_codex("sol", "medium", &rows).is_err());
        assert!(resolve_codex("luna", "default", &rows).is_err());
    }
    #[test]
    fn missing_family_error_lists_what_is_available() {
        let rows = vec![
            json!({"model":"gpt-6-luna"}),
            json!({"model":"gpt-5.6-luna"}),
        ];
        let err = resolve_codex("astra", "default", &rows).unwrap_err();
        assert!(err.starts_with("No available model at this level"), "{err}");
        assert!(!err.contains("family") && !err.contains("astra"), "{err}");
        assert!(
            err.contains("it has: ")
                && err.contains("gpt-6-luna")
                && err.contains("gpt-5.6-luna"),
            "{err}"
        );
        assert!(resolve_codex("astra", "default", &[])
            .unwrap_err()
            .contains("it has: none"));
    }
    #[test]
    fn central_changes_apply_to_saved_and_legacy_levels() {
        let mut c = Configuration::new();
        c.insert(
            "claude".into(),
            HashMap::from([(
                "smart".into(),
                Mapping {
                    family: "opus".into(),
                    effort: "high".into(),
                },
            )]),
        );
        for selection in ["freddai-level:smart", "freddai-level:smart:fable:default"] {
            assert_eq!(
                resolve(&c, "claude", Some(selection), None, &|| Err(
                    "no discovery".into()
                ))
                .unwrap(),
                (Some("opus".into()), Some("high".into()))
            );
        }
        assert_eq!(level(None).unwrap(), Some("normal"));
        assert!(validate(&c).is_ok());
        c.get_mut("claude")
            .unwrap()
            .get_mut("smart")
            .unwrap()
            .effort = "invalid".into();
        assert!(validate(&c).is_err());
    }
    fn routing(entries: &[(&str, Option<&str>, &str)]) -> TaskRouting {
        entries
            .iter()
            .map(|(k, a, l)| {
                (
                    k.to_string(),
                    TaskRoute {
                        accounts: a.iter().map(|a| a.to_string()).collect(),
                        level: l.to_string(),
                    },
                )
            })
            .collect()
    }
    #[test]
    fn task_routing_route_fixed_level_beats_difficulty_and_pin() {
        let r = routing(&[("coding", Some("a"), "smart")]);
        let d = route(&r, Some("coding"), Some("fast"), Some("opus")).unwrap();
        assert_eq!(
            (
                d.accounts.first().map(String::as_str),
                d.model.as_deref(),
                d.level.as_deref(),
                d.reason.as_str()
            ),
            (
                Some("a"),
                Some("freddai-level:smart"),
                Some("smart"),
                "coding preference: fixed smart (caller asked fast; Task routing in Settings pins this level)"
            )
        );
        let same = route(&r, Some("coding"), Some("smart"), None).unwrap();
        assert_eq!(same.reason, "coding preference: fixed smart");
        let none = route(&r, Some("coding"), None, None).unwrap();
        assert_eq!(none.reason, "coding preference: fixed smart");
    }
    #[test]
    fn task_routing_route_ignoring_fixed_level_follows_the_caller_like_auto() {
        let r = routing(&[("research", Some("a"), "fast")]);
        let d = route_ignoring_fixed_level(&r, Some("research"), Some("smart"), None).unwrap();
        assert_eq!(
            (d.model.as_deref(), d.level.as_deref(), d.reason.as_str()),
            (
                Some("freddai-level:smart"),
                Some("smart"),
                "research preference unavailable: caller rated smart"
            )
        );
        let d = route_ignoring_fixed_level(&r, Some("research"), None, None).unwrap();
        assert_eq!(
            (d.model, d.level, d.reason.as_str()),
            (None, None, "research preference unavailable: no difficulty given")
        );
        // A concrete project pin keeps the same precedence as auto.
        let d = route_ignoring_fixed_level(&r, Some("research"), Some("smart"), Some("gpt-5")).unwrap();
        assert_eq!((d.model, d.reason.as_str()), (None, "project pins model gpt-5"));
    }
    #[test]
    fn task_routing_route_auto_prefers_concrete_project_pin_then_difficulty() {
        let r = routing(&[("coding", None, "auto")]);
        let pinned = route(&r, Some("coding"), Some("fast"), Some("gpt-5")).unwrap();
        assert_eq!(
            (pinned.model, pinned.level, pinned.reason.as_str()),
            (None, None, "project pins model gpt-5")
        );
        for project_model in [None, Some("latest"), Some("freddai-level:smart")] {
            let d = route(&r, Some("coding"), Some("fast"), project_model).unwrap();
            assert_eq!(
                (d.model.as_deref(), d.level.as_deref(), d.reason.as_str()),
                (
                    Some("freddai-level:fast"),
                    Some("fast"),
                    "auto: caller rated fast"
                )
            );
        }
    }
    #[test]
    fn task_routing_route_without_route_or_difficulty_changes_nothing() {
        let d = route(&TaskRouting::new(), None, None, None).unwrap();
        assert_eq!(
            (d.accounts, d.model, d.level),
            (Vec::<String>::new(), None, None)
        );
        let d = route(&TaskRouting::new(), Some("writing"), Some("normal"), None).unwrap();
        assert_eq!(
            (d.accounts, d.model.as_deref()),
            (Vec::<String>::new(), Some("freddai-level:normal"))
        );
        assert_eq!(
            route(
                &routing(&[("other", Some("b"), "auto")]),
                Some("other"),
                None,
                None
            )
            .unwrap()
            .accounts,
            vec!["b".to_string()]
        );
    }
    #[test]
    fn task_routing_route_rejects_invalid_values_naming_the_allowed_ones() {
        let e = route(&TaskRouting::new(), Some("chief"), None, None).unwrap_err();
        assert!(e.contains("coding, research, writing, other"), "{e}");
        let e = route(&TaskRouting::new(), None, Some("huge"), None).unwrap_err();
        assert!(e.contains("smart, normal, fast"), "{e}");
    }
    #[test]
    fn task_routing_validation_names_the_offending_key_and_rule() {
        let exists = |id: &str| id == "a";
        assert!(validate_routing(
            &routing(&[
                ("chief", None, "fast"),
                ("coding", Some("a"), "auto"),
                ("other", None, "smart")
            ]),
            &exists
        )
        .is_ok());
        assert_eq!(
            chief_level(&routing(&[("chief", None, "fast")])),
            Some("fast")
        );
        assert_eq!(chief_level(&routing(&[("chief", None, "auto")])), None);
        assert_eq!(chief_level(&TaskRouting::new()), None);
        let bad = |r: TaskRouting| validate_routing(&r, &exists).unwrap_err();
        assert!(bad(routing(&[("gaming", None, "auto")])).contains("gaming"));
        assert!(bad(routing(&[("coding", None, "huge")])).contains("task_routing.coding.level"));
        assert!(
            validate_routing(&routing(&[("chief", Some("a"), "auto")]), &exists).is_ok(),
            "chief may now list accounts"
        );
        assert!(bad(routing(&[("research", Some("zz"), "auto")])).contains("research.accounts"));
        let parsed: TaskRoute = serde_json::from_value(json!({})).unwrap();
        assert_eq!(parsed, TaskRoute::default());
    }
    #[test]
    fn task_routing_serde_reads_legacy_account_and_writes_both_keys() {
        let legacy: TaskRoute =
            serde_json::from_value(json!({"account":"a","level":"fast"})).unwrap();
        assert_eq!(
            (legacy.accounts.clone(), legacy.level.as_str()),
            (vec!["a".to_string()], "fast")
        );
        let none: TaskRoute = serde_json::from_value(json!({"account":null})).unwrap();
        assert!(none.accounts.is_empty());
        let list: TaskRoute =
            serde_json::from_value(json!({"accounts":["x","y"],"level":"smart"})).unwrap();
        assert_eq!(list.accounts, vec!["x".to_string(), "y".to_string()]);
        let both: TaskRoute =
            serde_json::from_value(json!({"account":"old","accounts":["x","y"]})).unwrap();
        assert_eq!(
            both.accounts,
            vec!["x".to_string(), "y".to_string()],
            "accounts wins"
        );
        assert_eq!(
            serde_json::to_value(&list).unwrap(),
            json!({"accounts":["x","y"],"account":"x","level":"smart"})
        );
        assert_eq!(
            serde_json::to_value(TaskRoute::default()).unwrap(),
            json!({"accounts":[],"account":null,"level":"auto"})
        );
        let routing: TaskRouting =
            serde_json::from_value(json!({"coding":{"account":"a"}})).unwrap();
        assert_eq!(routing["coding"].accounts, vec!["a".to_string()]);
    }
    #[test]
    fn task_routing_validation_rejects_duplicates_too_many_and_unknown_accounts() {
        let exists = |id: &str| id.starts_with('a');
        let with = |accounts: Vec<&str>| -> TaskRouting {
            HashMap::from([(
                "coding".to_string(),
                TaskRoute {
                    accounts: accounts.into_iter().map(Into::into).collect(),
                    level: "auto".into(),
                },
            )])
        };
        assert!(validate_routing(&with(vec!["a1", "a2"]), &exists).is_ok());
        let e = validate_routing(&with(vec!["a1", "a2", "a1"]), &exists).unwrap_err();
        assert!(
            e.contains("coding") && e.contains("'a1'") && e.contains("more than once"),
            "{e}"
        );
        let e = validate_routing(&with(vec!["a1", "zz"]), &exists).unwrap_err();
        assert!(e.contains("coding") && e.contains("'zz'"), "{e}");
        let nine: Vec<String> = (0..9).map(|n| format!("a{n}")).collect();
        let e = validate_routing(&with(nine.iter().map(String::as_str).collect()), &exists)
            .unwrap_err();
        assert!(e.contains("coding") && e.contains("at most 8"), "{e}");
        assert!(validate_routing(
            &with(nine[..8].iter().map(String::as_str).collect()),
            &exists
        )
        .is_ok());
    }
}
