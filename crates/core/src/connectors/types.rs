//! Provider-neutral types for service connectors (Gmail, Calendar, Slack, ...). JSON is camelCase.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Errors are plain text naming the provider, HTTP status and a body excerpt.
pub type Result<T> = std::result::Result<T, String>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ServiceStatus {
    Active,
    Initiated,
    Failed,
    Expired,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolkitInfo {
    /// Provider slug, e.g. `gmail`.
    pub slug: String,
    pub label: String,
    /// `email`, `calendar`, `chat`, `files`, `notes`, `issues`, `code`.
    pub kinds: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectedService {
    pub id: String,
    pub provider: String,
    pub toolkit: String,
    pub label: String,
    /// Email or handle of the connected account, when the provider reports one.
    pub account: Option<String>,
    pub status: ServiceStatus,
    /// RFC3339.
    pub connected_at: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectLink {
    pub url: String,
    pub connection_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorsStatus {
    pub provider: String,
    pub configured: bool,
    /// None when not configured.
    pub verified: Option<bool>,
    pub error: Option<String>,
    pub toolkits: Vec<ToolkitInfo>,
    pub services: Vec<ConnectedService>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum McpTransport {
    Stdio {
        command: String,
        args: Vec<String>,
        env: Vec<(String, String)>,
    },
    Http {
        url: String,
        headers: BTreeMap<String, String>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerSpec {
    pub name: String,
    pub transport: McpTransport,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ToolAccess {
    ReadOnly,
    Full,
}

pub trait ServiceConnector: Send + Sync {
    fn id(&self) -> &'static str;
    /// A credential is stored.
    fn configured(&self) -> bool;
    /// `None` clears the credential.
    fn set_credential(&self, value: Option<&str>) -> Result<()>;
    /// Cheap authenticated API ping; the error text says what failed.
    fn verify(&self) -> Result<()>;
    fn toolkits(&self) -> Vec<ToolkitInfo>;
    fn list(&self) -> Result<Vec<ConnectedService>>;
    fn connect(&self, toolkit: &str) -> Result<ConnectLink>;
    fn disconnect(&self, id: &str) -> Result<()>;
    /// `None` when not configured.
    fn mcp_server(&self, access: ToolAccess) -> Result<Option<McpServerSpec>>;
    /// Name-based write detection, for providers that cannot filter server-side.
    fn is_write_tool(&self, tool_name: &str) -> bool;
    /// True when `mcp_server(ReadOnly)` is filtered by the provider itself. When false, restricted
    /// runs refuse to attach the server rather than rely on tool names.
    fn enforces_read_only(&self) -> bool {
        false
    }
    /// Stored secret values, so transcripts can redact them.
    fn secrets(&self) -> Result<Vec<String>> {
        Ok(Vec::new())
    }
    /// Run one provider tool (e.g. `GMAIL_CREATE_EMAIL_DRAFT`) as the host, not as an agent.
    /// `connected_account_id` picks the account; `None` uses the first active account of `toolkit`.
    /// Returns the tool's `data`; a provider-reported failure is an `Err` naming provider, HTTP
    /// status and the provider error. Nothing is retried.
    fn execute_tool(
        &self,
        toolkit: &str,
        slug: &str,
        connected_account_id: Option<&str>,
        arguments: serde_json::Value,
    ) -> Result<serde_json::Value> {
        let _ = (toolkit, slug, connected_account_id, arguments);
        Err(format!("{} cannot execute tools", self.id()))
    }
    /// Uploads a local file so it can be passed as a file argument (`{name, mimetype, s3key}`) to
    /// `tool` of `toolkit`. Returns `(s3key, mimetype)`. Loud on every failure; nothing is skipped.
    fn upload_file(
        &self,
        toolkit: &str,
        tool: &str,
        path: &std::path::Path,
    ) -> Result<(String, String)> {
        let _ = (toolkit, tool, path);
        Err(format!("{} cannot upload files", self.id()))
    }
}
