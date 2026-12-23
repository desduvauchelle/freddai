//! Which account a delegated task (`freddai_start_task`, held Master Chief proposals) may run on.
//!
//! One rule set shared by both callers:
//! - A local provider (`provider_capabilities::is_local_provider`) runs only when the user explicitly picked it:
//!   the `account` argument, the task's own Task routing entry, or the target project's fixed account. Never as a
//!   default (last selected, first enabled, the calling thread's agent).
//! - When the category's preferred agents are all unavailable, or the default would be a local agent, the task goes to
//!   a cloud pool (Coding route, then Everything else, then the project's fixed account). An empty pool is an error.
use crate::model_levels::{self, RouteDecision};
use crate::runtime::{Account, Database, Project};

/// One preferred agent that cannot run the task.
#[derive(Clone, Debug, PartialEq)]
pub struct Unavailable {
    pub id: String,
    /// `Some((name, provider))` for a disabled account, `None` for one that no longer exists.
    pub disabled: Option<(String, String)>,
}
impl Unavailable {
    /// `LC (copilot), which is disabled` / `acct-9, which no longer exists`.
    fn phrase(&self) -> String {
        match &self.disabled {
            Some((name, provider)) => format!("{name} ({provider}), which is disabled"),
            None => format!("{}, which no longer exists", self.id),
        }
    }
    fn state(&self) -> &'static str {
        if self.disabled.is_some() {
            "disabled"
        } else {
            "missing"
        }
    }
}
/// Why the cloud pool replaces the normal choice.
#[derive(Clone, Debug, PartialEq)]
pub enum Trigger {
    /// The category's preferred agents are all disabled/deleted.
    Unavailable,
    /// The default agent is a local provider the user did not pick for this task.
    LocalDefault { id: String, name: String },
}
#[derive(Clone, Debug, PartialEq)]
pub struct Fallback {
    pub trigger: Trigger,
    /// Cloud candidates in order (coding, other, project account), possibly empty.
    pub pool: Vec<String>,
}
#[derive(Debug)]
pub struct Plan {
    pub decision: RouteDecision,
    /// Enabled, existing preferred agents of this category, in order.
    pub route_accounts: Vec<String>,
    /// Preferred agents that are disabled or deleted.
    pub unavailable: Vec<Unavailable>,
    pub fallback: Option<Fallback>,
    category: Option<String>,
    /// The error to return when the fallback pool is empty.
    pub no_agent: Option<String>,
}
fn find<'a>(db: &'a Database, id: &str) -> Option<&'a Account> {
    db.accounts.iter().find(|a| a.id == id)
}
fn sentence_case(s: &str) -> String {
    let mut c = s.chars();
    c.next()
        .map(|f| f.to_uppercase().collect::<String>() + c.as_str())
        .unwrap_or_default()
}
/// Enabled cloud accounts of the `coding` route, the `other` route, then the project's fixed account (de-duplicated).
pub(crate) fn cloud_pool(db: &Database, project: Option<&Project>) -> Vec<String> {
    let mut pool: Vec<String> = Vec::new();
    let routes = ["coding", "other"]
        .into_iter()
        .filter_map(|k| db.preferences.task_routing.get(k))
        .flat_map(|r| r.accounts.iter().cloned());
    for id in routes.chain(project.and_then(|p| p.account.clone())) {
        let ok = find(db, &id).is_some_and(|a| {
            !a.disabled && !crate::provider_capabilities::is_local_provider(&a.provider)
        });
        if ok && !pool.contains(&id) {
            pool.push(id);
        }
    }
    pool
}
/// Decide the level and the account rules for one delegated task. `default` is the account used when neither the
/// call nor Task routing names one, with its source (`project`, `project_routing`, `caller`, ...); only a `project`
/// source counts as an explicit pick. `explicit_account` is the caller's `account` argument.
pub fn plan(
    db: &Database,
    category: Option<&str>,
    difficulty: Option<&str>,
    project: Option<&Project>,
    default: Option<(&str, &str)>,
    explicit_account: bool,
) -> Result<Plan, String> {
    let project_model = project.and_then(|p| p.model.as_deref());
    let decision = model_levels::route(
        &db.preferences.task_routing,
        category,
        difficulty,
        project_model,
    )?;
    let mut route_accounts = Vec::new();
    let mut unavailable = Vec::new();
    for id in &decision.accounts {
        match find(db, id) {
            Some(a) if !a.disabled => route_accounts.push(id.clone()),
            Some(a) => unavailable.push(Unavailable {
                id: id.clone(),
                disabled: Some((a.name.clone(), a.provider.clone())),
            }),
            None => unavailable.push(Unavailable {
                id: id.clone(),
                disabled: None,
            }),
        }
    }
    let mut plan = Plan {
        decision,
        route_accounts,
        unavailable,
        fallback: None,
        category: category.map(str::to_owned),
        no_agent: None,
    };
    // A valid preferred agent (local or not: the user listed it) or an explicit account means no fallback.
    if explicit_account || !plan.route_accounts.is_empty() {
        return Ok(plan);
    }
    let local_default = default
        .filter(|(_, source)| *source != "project")
        .and_then(|(id, _)| find(db, id))
        .filter(|a| crate::provider_capabilities::is_local_provider(&a.provider));
    let trigger = if !plan.unavailable.is_empty() {
        Trigger::Unavailable
    } else if let Some(a) = local_default {
        Trigger::LocalDefault {
            id: a.id.clone(),
            name: a.name.clone(),
        }
    } else {
        return Ok(plan);
    };
    if trigger == Trigger::Unavailable {
        // The stored level was tuned for agents that cannot run this task.
        plan.decision = model_levels::route_ignoring_fixed_level(
            &db.preferences.task_routing,
            category,
            difficulty,
            project_model,
        )?;
    }
    let pool = cloud_pool(db, project);
    if pool.is_empty() {
        let kind = category.unwrap_or("this kind of");
        plan.no_agent = Some(match &trigger {
            Trigger::Unavailable => {
                let who: Vec<String> = plan
                    .unavailable
                    .iter()
                    .map(|u| match &u.disabled {
                        Some((name, _)) => format!("{name}: disabled"),
                        None => format!("{}: no longer exists", u.id),
                    })
                    .collect();
                format!("No usable agent for {kind} tasks: the preferred agent(s) ({}) are unavailable and no cloud agent is set in Task routing for Coding or Everything else. Fix Task routing in Settings, or pass an explicit account.", who.join(", "))
            }
            Trigger::LocalDefault { name, .. } => format!("No usable agent for {kind} tasks: the default agent ({name}) is a local agent that only runs when you pick it, and no cloud agent is set in Task routing for Coding or Everything else. Fix Task routing in Settings, or pass an explicit account."),
        });
    }
    plan.fallback = Some(Fallback { trigger, pool });
    Ok(plan)
}
impl Plan {
    /// `unavailable|missing|local_default` style reason for the `task_routing.*` log events.
    pub fn reason(&self) -> &'static str {
        match &self.fallback {
            Some(Fallback {
                trigger: Trigger::LocalDefault { .. },
                ..
            }) => "local_default",
            _ if self.unavailable.iter().any(|u| u.disabled.is_some()) => "disabled",
            _ => "missing",
        }
    }
    /// The preferred agents the fallback replaced (ids), for logs.
    pub fn wanted(&self) -> Vec<String> {
        match self.fallback.as_ref().map(|f| &f.trigger) {
            Some(Trigger::LocalDefault { id, .. }) => vec![id.clone()],
            _ => self.unavailable.iter().map(|u| u.id.clone()).collect(),
        }
    }
    /// The visible note for a task that ran on `used` instead of what the user expected.
    pub fn fallback_note(&self, db: &Database, used: &str) -> Option<String> {
        let fallback = self.fallback.as_ref()?;
        let used_text =
            find(db, used).map_or(used.to_owned(), |a| format!("{} ({})", a.name, a.provider));
        let level = self
            .decision
            .level
            .as_deref()
            .map(|l| format!(" at {l}"))
            .unwrap_or_default();
        Some(match &fallback.trigger {
            Trigger::Unavailable => {
                let who: Vec<String> = self.unavailable.iter().map(Unavailable::phrase).collect();
                let kind = sentence_case(self.category.as_deref().unwrap_or("this kind of"));
                format!(
                    "{kind} tasks are set to {}, so this ran on {used_text}{level} instead. Update Task routing in Settings.",
                    who.join(" and ")
                )
            }
            Trigger::LocalDefault { name, .. } => format!(
                "The default agent for this task was {name}, a local agent that only runs when you pick it, so this ran on {used_text}{level} instead. Pick agents in Task routing in Settings."
            ),
        })
    }
    /// `disabled|missing` per unavailable agent, for logs: `id:disabled,id2:missing`.
    pub fn unavailable_summary(&self) -> String {
        self.unavailable
            .iter()
            .map(|u| format!("{}:{}", u.id, u.state()))
            .collect::<Vec<_>>()
            .join(",")
    }
}
