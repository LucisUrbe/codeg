//! Utility-tools domain types — backing the `web_search`, `web_fetch`,
//! `send_notification` and `memory` MCP tools.
//!
//! These are opt-in agent tools that do not belong to any one feature group
//! (delegation, browser, computer…), so they live in their own `web` / `notify`
//! / `memory` groups and share one access trait:
//!   * [`WebSearchRequest`] / [`WebFetchRequest`] / [`NotifyRequest`] /
//!     [`MemoryRequest`] — validated requests the companion parsed out of the
//!     tool arguments.
//!   * [`WebSearchOutcome`] / [`WebFetchOutcome`] / [`NotifyOutcome`] /
//!     [`MemoryOutcome`] — self-describing results delivered back over the
//!     broker socket, rendered by the companion without re-querying.
//!   * [`UtilityToolsAccess`] — the listener-facing trait the production impl
//!     (in `crate::commands::utility_tools`) implements.
//!   * [`UtilityToolsRuntimeConfig`] — the hot-swappable enable flags, read
//!     at MCP injection time and again at call time.
//!   * The persisted web-search settings (router mode + per-provider config)
//!     and the sanitized view returned to the settings UI.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use tokio::sync::RwLock;

/// Cap on a notification title — character-counted.
pub const MAX_NOTIFY_TITLE_CHARS: usize = 120;

/// Cap on a notification body — character-counted. Long enough for a sentence
/// or two, short enough to read at a glance on a lock screen.
pub const MAX_NOTIFY_BODY_CHARS: usize = 2_000;

/// Cap on a memory slug, excluding the `.md` extension.
pub const MAX_MEMORY_NAME_CHARS: usize = 64;

/// Maximum size of one memory file, in bytes. Writes that would push a file
/// over this are rejected rather than truncated.
pub const MAX_MEMORY_CONTENT_BYTES: usize = 128 * 1024;

/// Default character budget for `web_fetch`.
pub const DEFAULT_FETCH_MAX_CHARS: usize = 20_000;

/// Ceiling on `web_fetch`'s character budget.
pub const MAX_FETCH_MAX_CHARS: usize = 100_000;

/// Default number of search results requested from a provider.
pub const DEFAULT_SEARCH_MAX_RESULTS: usize = 8;

/// Ceiling on `web_search`'s `max_results`.
pub const MAX_SEARCH_RESULTS: usize = 25;

/// Caller context resolved by the listener from the per-launch token.
#[derive(Debug, Clone)]
pub struct UtilityContext {
    /// The working directory the companion was launched with. Project-scoped
    /// memory files live under `<working_dir>/.codeg/memory/`.
    pub working_dir: PathBuf,
    /// Session key used for search-provider affinity (the parent ACP
    /// connection id). Distinct sessions keep their own preferred provider.
    pub session_key: String,
}

// ===========================================================================
// Web search
// ===========================================================================

/// One search result, normalized across providers.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WebSearchResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snippet: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub published: Option<String>,
}

/// Validated `web_search` arguments.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WebSearchRequest {
    pub query: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_results: Option<u32>,
}

/// Result handed back to `web_search`. `ok == false` is a soft result carrying
/// a `note` the LLM can read and act on.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WebSearchOutcome {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub results: Vec<WebSearchResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl WebSearchOutcome {
    pub fn error(
        provider: Option<String>,
        query: Option<String>,
        note: impl Into<String>,
    ) -> Self {
        Self {
            ok: false,
            provider,
            query,
            results: Vec::new(),
            note: Some(note.into()),
        }
    }

    pub fn success(
        provider: String,
        query: String,
        results: Vec<WebSearchResult>,
        note: Option<String>,
    ) -> Self {
        Self {
            ok: true,
            provider: Some(provider),
            query: Some(query),
            results,
            note,
        }
    }
}

// ===========================================================================
// Web fetch
// ===========================================================================

/// Validated `web_fetch` arguments.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WebFetchRequest {
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_chars: Option<u32>,
}

/// Result handed back to `web_fetch`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WebFetchOutcome {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub content: String,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl WebFetchOutcome {
    pub fn error(url: Option<String>, note: impl Into<String>) -> Self {
        Self {
            ok: false,
            url,
            note: Some(note.into()),
            ..Default::default()
        }
    }
}

// ===========================================================================
// Notifications
// ===========================================================================

/// Validated `send_notification` arguments.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotifyRequest {
    pub title: String,
    pub body: String,
}

/// Result handed back to `send_notification`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotifyOutcome {
    pub sent: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl NotifyOutcome {
    pub fn refused(note: impl Into<String>) -> Self {
        Self {
            sent: false,
            note: Some(note.into()),
        }
    }
}

// ===========================================================================
// Memory
// ===========================================================================

/// Which memory store a request targets.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryScope {
    Global,
    Project,
}

impl MemoryScope {
    pub fn as_str(self) -> &'static str {
        match self {
            MemoryScope::Global => "global",
            MemoryScope::Project => "project",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "global" => Some(MemoryScope::Global),
            "project" => Some(MemoryScope::Project),
            _ => None,
        }
    }
}

/// The unified `memory` tool's operations.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryAction {
    List,
    Read,
    Write,
    Delete,
    Search,
}

impl MemoryAction {
    pub fn as_str(self) -> &'static str {
        match self {
            MemoryAction::List => "list",
            MemoryAction::Read => "read",
            MemoryAction::Write => "write",
            MemoryAction::Delete => "delete",
            MemoryAction::Search => "search",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "list" => Some(MemoryAction::List),
            "read" => Some(MemoryAction::Read),
            "write" => Some(MemoryAction::Write),
            "delete" => Some(MemoryAction::Delete),
            "search" => Some(MemoryAction::Search),
            _ => None,
        }
    }
}

/// Validated `memory` arguments.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryRequest {
    pub action: MemoryAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<MemoryScope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(default)]
    pub append: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
}

/// One file in a memory listing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryEntry {
    pub name: String,
    pub size: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
}

/// One matching line from a memory search.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemorySearchMatch {
    pub scope: MemoryScope,
    pub name: String,
    /// 1-based line number.
    pub line: u32,
    pub excerpt: String,
}

/// Result handed back to the unified `memory` tool.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryOutcome {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<MemoryAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<MemoryScope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub entries: Vec<MemoryEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub matches: Vec<MemorySearchMatch>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl MemoryOutcome {
    pub fn error(action: Option<MemoryAction>, note: impl Into<String>) -> Self {
        Self {
            ok: false,
            action,
            note: Some(note.into()),
            ..Default::default()
        }
    }
}

// ===========================================================================
// Access trait + runtime config
// ===========================================================================

/// Listener-facing access for the four utility tools. The production impl
/// (`crate::commands::utility_tools::DbUtilityTools`) re-checks the feature
/// flags at call time, loads the web-search router config, and performs the
/// network / filesystem / notification work.
#[async_trait]
pub trait UtilityToolsAccess: Send + Sync {
    async fn web_search(&self, ctx: UtilityContext, req: WebSearchRequest) -> WebSearchOutcome;

    async fn web_fetch(&self, ctx: UtilityContext, req: WebFetchRequest) -> WebFetchOutcome;

    async fn send_notification(&self, ctx: UtilityContext, req: NotifyRequest) -> NotifyOutcome;

    async fn memory(&self, ctx: UtilityContext, req: MemoryRequest) -> MemoryOutcome;
}

/// The three independently-toggled utility feature flags. All default OFF: the
/// user opts in explicitly.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UtilityToolsConfig {
    pub web_enabled: bool,
    pub notify_enabled: bool,
    pub memory_enabled: bool,
}

/// Shared, hot-swappable handle to [`UtilityToolsConfig`]. Cloned into
/// `DelegationInjection` (read at injection, to build `--features`) and into
/// `AppState` (updated on save). Also re-read at call time by the production
/// access impl so turning a switch off stops an already-running session.
#[derive(Clone, Default)]
pub struct UtilityToolsRuntimeConfig {
    inner: Arc<RwLock<UtilityToolsConfig>>,
}

impl UtilityToolsRuntimeConfig {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn snapshot(&self) -> UtilityToolsConfig {
        self.inner.read().await.clone()
    }

    pub async fn set(&self, cfg: UtilityToolsConfig) {
        *self.inner.write().await = cfg;
    }

    pub async fn web_enabled(&self) -> bool {
        self.inner.read().await.web_enabled
    }

    pub async fn notify_enabled(&self) -> bool {
        self.inner.read().await.notify_enabled
    }

    pub async fn memory_enabled(&self) -> bool {
        self.inner.read().await.memory_enabled
    }
}

// ===========================================================================
// Web search persisted settings + sanitized view
// ===========================================================================

/// Known provider ids, in the order the settings UI shows them.
pub const WEB_SEARCH_PROVIDER_IDS: [&str; 6] = [
    "exa",
    "firecrawl",
    "parallel",
    "tinyfish",
    "tavily",
    "searxng",
];

pub fn web_search_provider_name(id: &str) -> Option<&'static str> {
    match id {
        "exa" => Some("Exa"),
        "firecrawl" => Some("Firecrawl"),
        "parallel" => Some("Parallel"),
        "tinyfish" => Some("TinyFish"),
        "tavily" => Some("Tavily"),
        "searxng" => Some("SearXNG"),
        _ => None,
    }
}

pub fn is_known_web_search_provider(id: &str) -> bool {
    web_search_provider_name(id).is_some()
}

/// Provider selection mode.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WebSearchMode {
    /// Use the configured `default_provider` only.
    Default,
    /// Pick a provider per session with failover on quota/rate-limit errors.
    #[default]
    Any,
    /// Web search is disabled.
    Off,
}

fn default_web_search_provider() -> String {
    "exa".to_string()
}

/// One provider's persisted settings.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WebSearchProviderConfig {
    #[serde(default)]
    pub enabled: bool,
    /// Optional API key. Never returned to the frontend raw.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    /// Self-hosted base URL (SearXNG, or an override).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
}

impl WebSearchProviderConfig {
    pub fn enabled_keyless() -> Self {
        Self {
            enabled: true,
            api_key: None,
            base_url: None,
        }
    }
}

/// Persisted web-search router settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WebSearchConfig {
    #[serde(default)]
    pub mode: WebSearchMode,
    #[serde(default = "default_web_search_provider")]
    pub default_provider: String,
    #[serde(default)]
    pub providers: BTreeMap<String, WebSearchProviderConfig>,
}

impl Default for WebSearchConfig {
    fn default() -> Self {
        let mut providers = BTreeMap::new();
        for id in WEB_SEARCH_PROVIDER_IDS {
            let cfg = if id == "searxng" {
                WebSearchProviderConfig::default()
            } else {
                WebSearchProviderConfig::enabled_keyless()
            };
            providers.insert(id.to_string(), cfg);
        }
        Self {
            mode: WebSearchMode::Any,
            default_provider: default_web_search_provider(),
            providers,
        }
    }
}

impl WebSearchConfig {
    /// Fill in any missing known providers with their defaults, preserving the
    /// stored values for those present. Also repairs an empty default provider.
    pub fn normalized(mut self) -> Self {
        let defaults = WebSearchConfig::default();
        for (id, cfg) in defaults.providers {
            self.providers.entry(id).or_insert(cfg);
        }
        if self.default_provider.trim().is_empty() {
            self.default_provider = default_web_search_provider();
        }
        self
    }
}

/// Sanitized provider entry returned by `get_web_search_settings` /
/// `save_web_search_settings` — `has_api_key` instead of the raw secret.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WebSearchProviderView {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub has_api_key: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    /// Whether the provider works without an API key.
    pub keyless: bool,
    /// Whether a self-hosted base URL is required for this provider.
    pub requires_base_url: bool,
}

/// Sanitized web-search settings returned to the settings UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WebSearchSettingsView {
    pub mode: WebSearchMode,
    pub default_provider: String,
    pub providers: BTreeMap<String, WebSearchProviderView>,
}

/// Provider settings as sent by the settings UI on save.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WebSearchProviderInput {
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// `None` preserves the stored key, `Some("")` clears it, `Some(non-empty)`
    /// replaces it.
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub base_url: Option<String>,
}

fn default_true() -> bool {
    true
}

/// `save_web_search_settings` payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SaveWebSearchSettingsRequest {
    #[serde(default)]
    pub mode: WebSearchMode,
    #[serde(default = "default_web_search_provider")]
    pub default_provider: String,
    #[serde(default)]
    pub providers: BTreeMap<String, WebSearchProviderInput>,
}

impl WebSearchConfig {
    /// Build the sanitized view (no API keys).
    pub fn sanitized(&self) -> WebSearchSettingsView {
        let mut providers = BTreeMap::new();
        for id in WEB_SEARCH_PROVIDER_IDS {
            let cfg = self.providers.get(id).cloned().unwrap_or_default();
            providers.insert(
                id.to_string(),
                WebSearchProviderView {
                    id: id.to_string(),
                    name: web_search_provider_name(id).unwrap_or(id).to_string(),
                    enabled: cfg.enabled,
                    has_api_key: cfg
                        .api_key
                        .as_deref()
                        .map(|k| !k.trim().is_empty())
                        .unwrap_or(false),
                    base_url: cfg
                        .base_url
                        .as_deref()
                        .map(str::trim)
                        .filter(|b| !b.is_empty())
                        .map(str::to_string),
                    keyless: id != "searxng",
                    requires_base_url: id == "searxng",
                },
            );
        }
        WebSearchSettingsView {
            mode: self.mode,
            default_provider: self.default_provider.clone(),
            providers,
        }
    }

    /// Merge a save request onto `self`: API keys are preserved for `None`,
    /// cleared for `Some("")`, replaced for `Some(non-empty)`.
    pub fn merged_with(&self, request: &SaveWebSearchSettingsRequest) -> Self {
        let mut next = self.clone().normalized();
        next.mode = request.mode;
        next.default_provider = if request.default_provider.trim().is_empty() {
            default_web_search_provider()
        } else {
            request.default_provider.trim().to_string()
        };
        for id in WEB_SEARCH_PROVIDER_IDS {
            let Some(input) = request.providers.get(id) else {
                continue;
            };
            let entry = next.providers.entry(id.to_string()).or_default();
            entry.enabled = input.enabled;
            entry.base_url = input
                .base_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            match input.api_key.as_deref() {
                None => {}
                Some(raw) if raw.trim().is_empty() => entry.api_key = None,
                Some(raw) => entry.api_key = Some(raw.trim().to_string()),
            }
        }
        next
    }
}

// ===========================================================================
// Shared validation helpers (used by both the companion and the backend)
// ===========================================================================

/// Normalize and strictly validate a memory name. Returns the slug without the
/// `.md` extension. Rejects path separators, `..`, hidden names, characters
/// outside `[a-zA-Z0-9._-]`, empty names and names over 64 characters.
pub fn normalize_memory_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("memory `name` must not be empty".to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    let stem = if lower.ends_with(".md") {
        &trimmed[..trimmed.len() - 3]
    } else {
        trimmed
    };
    if stem.is_empty() {
        return Err("memory `name` must not be empty".to_string());
    }
    if stem.starts_with('.') {
        return Err("memory `name` must not start with '.'".to_string());
    }
    if stem.contains("..") {
        return Err("memory `name` must not contain '..'".to_string());
    }
    if stem.contains('/') || stem.contains('\\') {
        return Err("memory `name` must not contain path separators".to_string());
    }
    if stem.chars().count() > MAX_MEMORY_NAME_CHARS {
        return Err(format!(
            "memory `name` must be at most {MAX_MEMORY_NAME_CHARS} characters"
        ));
    }
    for ch in stem.chars() {
        if !(ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-')) {
            return Err(format!(
                "memory `name` contains an invalid character {ch:?} \
                 (allowed: letters, digits, '.', '_', '-')"
            ));
        }
    }
    Ok(stem.to_string())
}

/// The on-disk filename for a validated memory slug.
pub fn memory_file_name(slug: &str) -> String {
    format!("{slug}.md")
}

/// Validate that `raw` looks like an absolute `http://` or `https://` URL with
/// a non-empty authority. Backend additionally parses with `url::Url` and
/// enforces SSRF protections.
pub fn validate_http_url_syntax(raw: &str) -> Result<(), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("`url` must not be empty".to_string());
    }
    let Some((scheme, rest)) = trimmed.split_once("://") else {
        return Err("`url` must be an absolute http:// or https:// URL".to_string());
    };
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return Err(format!(
            "unsupported URL scheme '{scheme}': only http and https are allowed"
        ));
    }
    if rest.trim().is_empty() {
        return Err("`url` has no host".to_string());
    }
    Ok(())
}

/// Truncate to at most `cap` characters (codepoint-safe, not byte-counted).
pub fn truncate_chars(s: &str, cap: usize) -> String {
    if s.chars().count() <= cap {
        return s.to_string();
    }
    s.chars().take(cap).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_web_search_config_enables_five_keyless_providers() {
        let cfg = WebSearchConfig::default();
        assert_eq!(cfg.mode, WebSearchMode::Any);
        assert_eq!(cfg.default_provider, "exa");
        for id in ["exa", "firecrawl", "parallel", "tinyfish", "tavily"] {
            assert!(cfg.providers[id].enabled, "{id}");
            assert!(cfg.providers[id].api_key.is_none());
        }
        assert!(!cfg.providers["searxng"].enabled);
        assert!(cfg.providers["searxng"].base_url.is_none());
    }

    #[test]
    fn sanitized_view_hides_keys_and_merges_preserve_them() {
        let mut cfg = WebSearchConfig::default();
        cfg.providers.get_mut("exa").unwrap().api_key = Some("secret".into());
        let view = cfg.sanitized();
        assert!(view.providers["exa"].has_api_key);
        assert!(!serde_json::to_string(&view).unwrap().contains("secret"));

        let mut req = SaveWebSearchSettingsRequest {
            mode: WebSearchMode::Default,
            default_provider: "tavily".into(),
            providers: BTreeMap::new(),
        };
        req.providers.insert(
            "exa".into(),
            WebSearchProviderInput {
                enabled: true,
                api_key: None,
                base_url: None,
            },
        );
        let merged = cfg.merged_with(&req);
        assert_eq!(merged.providers["exa"].api_key.as_deref(), Some("secret"));
        assert_eq!(merged.mode, WebSearchMode::Default);
        assert_eq!(merged.default_provider, "tavily");

        req.providers.get_mut("exa").unwrap().api_key = Some(String::new());
        let cleared = merged.merged_with(&req);
        assert!(cleared.providers["exa"].api_key.is_none());

        req.providers.get_mut("exa").unwrap().api_key = Some("new".into());
        let replaced = cleared.merged_with(&req);
        assert_eq!(replaced.providers["exa"].api_key.as_deref(), Some("new"));
    }

    #[test]
    fn memory_name_validation_rejects_traversal_and_weird_input() {
        assert_eq!(normalize_memory_name("notes").unwrap(), "notes");
        assert_eq!(normalize_memory_name("Notes-1_v2.md").unwrap(), "Notes-1_v2");
        assert_eq!(normalize_memory_name("  a.b  ").unwrap(), "a.b");
        for bad in [
            "",
            "   ",
            ".hidden",
            "../escape",
            "a/b",
            "a\\b",
            "a..b",
            "..",
            ".md",
            "has space",
            "bad!",
        ] {
            assert!(normalize_memory_name(bad).is_err(), "{bad:?} should fail");
        }
        assert!(normalize_memory_name(&"a".repeat(MAX_MEMORY_NAME_CHARS + 1)).is_err());
        assert!(normalize_memory_name(&"a".repeat(MAX_MEMORY_NAME_CHARS)).is_ok());
    }

    #[test]
    fn http_syntax_check_rejects_non_http_schemes() {
        assert!(validate_http_url_syntax("https://example.com/a").is_ok());
        assert!(validate_http_url_syntax("http://example.com").is_ok());
        for bad in [
            "",
            "ftp://example.com",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "https://",
            "example.com",
        ] {
            assert!(validate_http_url_syntax(bad).is_err(), "{bad:?}");
        }
    }

    #[tokio::test]
    async fn runtime_config_round_trips_each_flag_independently() {
        let cfg = UtilityToolsRuntimeConfig::new();
        assert!(!cfg.web_enabled().await);
        assert!(!cfg.notify_enabled().await);
        assert!(!cfg.memory_enabled().await);
        cfg.set(UtilityToolsConfig {
            web_enabled: true,
            notify_enabled: false,
            memory_enabled: true,
        })
        .await;
        assert!(cfg.web_enabled().await);
        assert!(!cfg.notify_enabled().await);
        assert!(cfg.memory_enabled().await);
    }
}
