//! Keyless-first multi-provider web search.
//!
//! Ports OpenCode's MIT-licensed web-search providers (Exa, Firecrawl,
//! Parallel, TinyFish, Tavily) plus an optional self-hosted SearXNG provider,
//! and a small router that picks a provider per session with failover on
//! quota / rate-limit errors.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use futures::future::BoxFuture;
use rand::seq::SliceRandom;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, RETRY_AFTER, USER_AGENT};
use reqwest::Method;
use serde_json::{json, Value};
use url::Url;

use crate::acp::utility_tools::{
    WebSearchConfig, WebSearchMode, WebSearchOutcome, WebSearchProviderConfig, WebSearchResult,
    DEFAULT_SEARCH_MAX_RESULTS,
};

// The constants below are intentionally local to the HTTP layer.
pub const MCP_MAX_RESPONSE_BYTES: usize = 256 * 1024;
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(25);
pub const QUOTA_COOLDOWN: Duration = Duration::from_secs(15 * 60);
pub const DEFAULT_RETRY_AFTER: Duration = Duration::from_secs(60);

pub const EXA_ENDPOINT: &str = "https://mcp.exa.ai/mcp";
pub const FIRECRAWL_ENDPOINT: &str = "https://mcp.firecrawl.dev/v2/mcp";
pub const PARALLEL_ENDPOINT: &str = "https://search.parallel.ai/mcp";
pub const TINYFISH_ENDPOINT: &str = "https://agent.tinyfish.ai/mcp";
pub const TAVILY_ENDPOINT: &str = "https://api.tavily.com/search";

fn user_agent() -> String {
    concat!("codeg/", env!("CARGO_PKG_VERSION")).to_string()
}

/// One provider call failure, classified for the router's failover policy.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WebSearchError {
    /// Provider answered with a non-2xx HTTP status.
    Http {
        status: u16,
        retry_after: Option<String>,
        message: String,
    },
    /// MCP `isError: true` — e.g. an exhausted keyless quota.
    ToolError { message: String },
    Network(String),
    Protocol(String),
    Config(String),
}

impl WebSearchError {
    pub fn is_auth(&self) -> bool {
        matches!(self, WebSearchError::Http { status: 401 | 403, .. })
    }
}

impl fmt::Display for WebSearchError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            WebSearchError::Http { status, message, .. } => write!(f, "HTTP {status}: {message}"),
            WebSearchError::ToolError { message } => write!(f, "provider tool error: {message}"),
            WebSearchError::Network(message) => write!(f, "network error: {message}"),
            WebSearchError::Protocol(message) => write!(f, "protocol error: {message}"),
            WebSearchError::Config(message) => write!(f, "configuration error: {message}"),
        }
    }
}

#[derive(Default)]
pub struct WebSearchRouter {
    state: Mutex<RouterState>,
}

#[derive(Default)]
struct RouterState {
    /// Provider id → instant the cooldown ends.
    cooldowns: HashMap<String, Instant>,
    /// Session key → preferred provider id.
    preferred: HashMap<String, String>,
}

impl WebSearchRouter {
    pub fn new() -> Self {
        Self::default()
    }

    /// Search using the configured mode. Returns the provider used and the
    /// normalized results, or the last failure when failover is exhausted.
    pub async fn search(
        &self,
        config: &WebSearchConfig,
        query: &str,
        explicit_provider: Option<&str>,
        max_results: usize,
        session_key: &str,
    ) -> Result<(String, Vec<WebSearchResult>), WebSearchError> {
        let client = http_client()?;
        self.search_at(
            config,
            query,
            explicit_provider,
            max_results,
            session_key,
            Instant::now(),
            move |provider, cfg, q, n| {
                let client = client.clone();
                let provider = provider.to_string();
                let cfg = cfg.clone();
                let q = q.to_string();
                Box::pin(async move {
                    search_with_provider(&client, &provider, &cfg, &q, n).await
                })
            },
        )
        .await
    }

    /// Core router with an injectable clock and provider executor, so the
    /// failover policy can be unit-tested without network access.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn search_at<F>(
        &self,
        config: &WebSearchConfig,
        query: &str,
        explicit_provider: Option<&str>,
        max_results: usize,
        session_key: &str,
        now: Instant,
        execute: F,
    ) -> Result<(String, Vec<WebSearchResult>), WebSearchError>
    where
        F: Fn(
            &str,
            &WebSearchProviderConfig,
            &str,
            usize,
        ) -> BoxFuture<'static, Result<Vec<WebSearchResult>, WebSearchError>>,
    {
        let config = config.clone().normalized();
        let max_results = max_results.clamp(1, crate::acp::utility_tools::MAX_SEARCH_RESULTS);
        let query = query.trim();
        if query.is_empty() {
            return Err(WebSearchError::Config("search query must not be empty".into()));
        }

        if let Some(requested) = explicit_provider {
            let provider = requested.trim().to_ascii_lowercase();
            let cfg = usable_provider_config(&config, &provider).ok_or_else(|| {
                if crate::acp::utility_tools::web_search_provider_name(&provider).is_none() {
                    WebSearchError::Config(format!("unknown web search provider '{provider}'"))
                } else {
                    WebSearchError::Config(format!(
                        "web search provider '{provider}' is disabled or not configured"
                    ))
                }
            })?;
            let mut results = execute(&provider, &cfg, query, max_results).await?;
            results.truncate(max_results);
            return Ok((provider, results));
        }

        match config.mode {
            WebSearchMode::Off => Err(WebSearchError::Config(
                "Web search is turned off in codeg's settings.".into(),
            )),
            WebSearchMode::Default => {
                let provider = config.default_provider.trim().to_ascii_lowercase();
                let cfg = usable_provider_config(&config, &provider).ok_or_else(|| {
                    WebSearchError::Config(format!(
                        "default web search provider '{provider}' is disabled or not configured"
                    ))
                })?;
                let mut results = execute(&provider, &cfg, query, max_results).await?;
                results.truncate(max_results);
                Ok((provider, results))
            }
            WebSearchMode::Any => {
                let usable: Vec<String> = crate::acp::utility_tools::WEB_SEARCH_PROVIDER_IDS
                    .iter()
                    .filter(|id| usable_provider_config(&config, id).is_some())
                    .map(|id| id.to_string())
                    .collect();
                if usable.is_empty() {
                    return Err(WebSearchError::Config(
                        "no web search providers are enabled. Enable one in Settings → Web search."
                            .into(),
                    ));
                }
                let mut attempted: HashSet<String> = HashSet::new();
                let mut last_error: Option<WebSearchError> = None;
                loop {
                    let Some(provider) =
                        self.pick_provider(&usable, session_key, &attempted, now)
                    else {
                        return Err(last_error.unwrap_or_else(|| {
                            WebSearchError::Config(
                                "no web search provider is available right now (all are cooling \
                                 down after rate limits or quota errors); try again later."
                                    .into(),
                            )
                        }));
                    };
                    let cfg = config
                        .providers
                        .get(&provider)
                        .cloned()
                        .unwrap_or_default();
                    attempted.insert(provider.clone());
                    match execute(&provider, &cfg, query, max_results).await {
                        Ok(mut results) => {
                            results.truncate(max_results);
                            return Ok((provider, results));
                        }
                        Err(err) => {
                            // 401/403 (and any other non-failover error) is
                            // surfaced directly — never silently swallowed.
                            let Some(cooldown) = cooldown_for_error(&err, Utc::now()) else {
                                return Err(err);
                            };
                            self.set_cooldown(&provider, now + cooldown);
                            last_error = Some(err);
                        }
                    }
                }
            }
        }
    }

    fn pick_provider(
        &self,
        usable: &[String],
        session_key: &str,
        attempted: &HashSet<String>,
        now: Instant,
    ) -> Option<String> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.cooldowns.retain(|_, until| *until > now);
        let preferred = state.preferred.get(session_key).cloned();
        let candidate = preferred
            .filter(|id| {
                usable.contains(id)
                    && !state.cooldowns.contains_key(id)
                    && !attempted.contains(id)
            })
            .or_else(|| {
                let available: Vec<&String> = usable
                    .iter()
                    .filter(|id| {
                        !state.cooldowns.contains_key(*id) && !attempted.contains(*id)
                    })
                    .collect();
                available
                    .choose(&mut rand::thread_rng())
                    .map(|id| (*id).clone())
            });
        if let Some(id) = &candidate {
            state.preferred.insert(session_key.to_string(), id.clone());
        }
        candidate
    }

    fn set_cooldown(&self, provider: &str, until: Instant) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.cooldowns.insert(provider.to_string(), until);
    }

    #[cfg(test)]
    pub(crate) fn cooldown_until(&self, provider: &str) -> Option<Instant> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .cooldowns
            .get(provider)
            .copied()
    }

    #[cfg(test)]
    pub(crate) fn set_preferred(&self, session_key: &str, provider: &str) {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .preferred
            .insert(session_key.to_string(), provider.to_string());
    }
}

/// Whether `provider` is enabled and usable (SearXNG additionally needs a
/// base URL).
fn usable_provider_config(
    config: &WebSearchConfig,
    provider: &str,
) -> Option<WebSearchProviderConfig> {
    let cfg = config.providers.get(provider)?;
    if !cfg.enabled {
        return None;
    }
    if provider == "searxng"
        && cfg
            .base_url
            .as_deref()
            .map(str::trim)
            .filter(|b| !b.is_empty())
            .is_none()
    {
        return None;
    }
    Some(cfg.clone())
}

/// Cooldown policy for a failed provider call. `None` means surface the error
/// rather than failing over (auth errors, network/parse/config errors).
pub fn cooldown_for_error(err: &WebSearchError, now: DateTime<Utc>) -> Option<Duration> {
    match err {
        WebSearchError::ToolError { .. } => Some(QUOTA_COOLDOWN),
        WebSearchError::Http {
            status,
            retry_after,
            ..
        } => match *status {
            401 | 403 => None,
            429 => Some(parse_retry_after(retry_after.as_deref(), now).unwrap_or(DEFAULT_RETRY_AFTER)),
            402 | 432 => Some(QUOTA_COOLDOWN),
            _ => None,
        },
        _ => None,
    }
}

/// Parse a `Retry-After` header: seconds (possibly fractional) or an HTTP-date
/// (RFC 2822 / IMF-fixdate). Invalid or negative values return `None`.
pub fn parse_retry_after(value: Option<&str>, now: DateTime<Utc>) -> Option<Duration> {
    let raw = value?.trim();
    if raw.is_empty() {
        return None;
    }
    if let Ok(seconds) = raw.parse::<f64>() {
        if seconds.is_finite() && (0.0..=365.0 * 24.0 * 3600.0).contains(&seconds) {
            return Some(Duration::from_secs_f64(seconds));
        }
        return None;
    }
    if let Ok(date) = DateTime::parse_from_rfc2822(raw) {
        let delta = date.with_timezone(&Utc) - now;
        if delta <= chrono::Duration::zero() {
            return Some(Duration::ZERO);
        }
        return delta.to_std().ok();
    }
    None
}

/// Human-readable failure text for an outcome note.
pub fn describe_error(provider: &str, err: &WebSearchError) -> String {
    match err {
        WebSearchError::Http {
            status: status @ (401 | 403),
            ..
        } => format!(
            "Web search provider '{provider}' rejected authentication (HTTP {status}). Check the \
             API key in Settings → Web search."
        ),
        _ => format!("Web search provider '{provider}' failed: {err}"),
    }
}

// ===========================================================================
// HTTP + Streamable-HTTP MCP helper
// ===========================================================================

fn http_client() -> Result<reqwest::Client, WebSearchError> {
    // Built per call: reqwest samples the proxy environment at build time, and
    // codeg rewrites that environment when the user changes proxy settings.
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::limited(5))
        .user_agent(user_agent())
        .build()
        .map_err(|e| WebSearchError::Network(format!("could not initialize HTTP client: {e}")))
}

struct HttpResponse {
    headers: reqwest::header::HeaderMap,
    body: String,
}

async fn send_request(
    client: &reqwest::Client,
    method: Method,
    url: &str,
    body: Option<&Value>,
    headers: &[(String, String)],
    accept: &str,
) -> Result<HttpResponse, WebSearchError> {
    let mut request = client
        .request(method, url)
        .header(ACCEPT, accept)
        .header(USER_AGENT, user_agent());
    if body.is_some() {
        request = request.header(CONTENT_TYPE, "application/json");
    }
    for (key, value) in headers {
        request = request.header(key.as_str(), value.as_str());
    }
    if let Some(body) = body {
        request = request.json(body);
    }
    let response = request
        .send()
        .await
        .map_err(|e| WebSearchError::Network(format!("request failed: {e}")))?;
    let status = response.status().as_u16();
    let response_headers = response.headers().clone();
    let retry_after = response_headers
        .get(RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let bytes = read_bounded_body(response).await?;
    let body = String::from_utf8_lossy(&bytes).into_owned();
    if !(200..300).contains(&status) {
        let snippet: String = body.trim().chars().take(300).collect();
        let message = if snippet.is_empty() {
            format!("HTTP {status}")
        } else {
            format!("HTTP {status}: {snippet}")
        };
        return Err(WebSearchError::Http {
            status,
            retry_after,
            message,
        });
    }
    Ok(HttpResponse {
        headers: response_headers,
        body,
    })
}

async fn read_bounded_body(mut response: reqwest::Response) -> Result<Vec<u8>, WebSearchError> {
    if let Some(len) = response.content_length() {
        if len > MCP_MAX_RESPONSE_BYTES as u64 {
            return Err(WebSearchError::Protocol(format!(
                "response exceeded {MCP_MAX_RESPONSE_BYTES} bytes"
            )));
        }
    }
    let mut out = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| WebSearchError::Network(format!("failed reading response body: {e}")))?
    {
        if out.len() + chunk.len() > MCP_MAX_RESPONSE_BYTES {
            return Err(WebSearchError::Protocol(format!(
                "response exceeded {MCP_MAX_RESPONSE_BYTES} bytes"
            )));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

/// What one parsed JSON-RPC response message contained.
#[derive(Debug, Clone, PartialEq)]
pub enum ParsedRpc {
    Result(Value),
    Error(String),
}

/// Parse one JSON-RPC response message: must have an `id` and no `method`.
pub fn parse_rpc_message(payload: &str) -> Option<ParsedRpc> {
    let trimmed = payload.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    let value: Value = serde_json::from_str(trimmed).ok()?;
    let object = value.as_object()?;
    if !object.contains_key("id") || object.contains_key("method") {
        return None;
    }
    if let Some(error) = object.get("error") {
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("MCP request failed")
            .to_string();
        return Some(ParsedRpc::Error(message));
    }
    object.get("result").cloned().map(ParsedRpc::Result)
}

/// Split a Server-Sent-Events body into the `data:` payload of each event.
fn sse_event_payloads(body: &str) -> Vec<String> {
    let mut events = Vec::new();
    let mut current = String::new();
    for line in body.lines() {
        let line = line.trim_end_matches('\r');
        if line.is_empty() {
            if !current.is_empty() {
                events.push(std::mem::take(&mut current));
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("data:") {
            let data = rest.strip_prefix(' ').unwrap_or(rest);
            if !current.is_empty() {
                current.push('\n');
            }
            current.push_str(data);
        }
    }
    if !current.is_empty() {
        events.push(current);
    }
    events
}

/// Extract the JSON-RPC result from a Streamable-HTTP MCP response body, which
/// may be a direct JSON document or an SSE stream.
pub fn extract_rpc_result(body: &str) -> Result<Option<Value>, String> {
    if let Some(parsed) = parse_rpc_message(body) {
        return match parsed {
            ParsedRpc::Result(value) => Ok(Some(value)),
            ParsedRpc::Error(message) => Err(message),
        };
    }
    for payload in sse_event_payloads(body) {
        if let Some(parsed) = parse_rpc_message(&payload) {
            return match parsed {
                ParsedRpc::Result(value) => Ok(Some(value)),
                ParsedRpc::Error(message) => Err(message),
            };
        }
    }
    Ok(None)
}

/// Interpret an MCP `tools/call` response body: extract the result, turning
/// `isError: true` into [`WebSearchError::ToolError`].
pub fn parse_mcp_tool_response(body: &str, tool: &str) -> Result<Value, WebSearchError> {
    let result = extract_rpc_result(body)
        .map_err(WebSearchError::Protocol)?
        .ok_or_else(|| {
            WebSearchError::Protocol(format!("{tool}: response contained no JSON-RPC result"))
        })?;
    if result.get("isError").and_then(Value::as_bool) == Some(true) {
        let message = result
            .get("content")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| item.get("text").and_then(Value::as_str))
                    .filter(|text| !text.trim().is_empty())
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .filter(|text| !text.is_empty())
            .unwrap_or_else(|| format!("{tool} returned an error"));
        return Err(WebSearchError::ToolError { message });
    }
    Ok(result)
}

async fn call_mcp_tool(
    client: &reqwest::Client,
    url: &str,
    tool: &str,
    arguments: Value,
    headers: &[(String, String)],
) -> Result<Value, WebSearchError> {
    let payload = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": { "name": tool, "arguments": arguments },
    });
    let response = send_request(
        client,
        Method::POST,
        url,
        Some(&payload),
        headers,
        "application/json, text/event-stream",
    )
    .await?;
    parse_mcp_tool_response(&response.body, tool)
}

fn first_text_content(result: &Value) -> Option<String> {
    result
        .get("content")
        .and_then(Value::as_array)?
        .iter()
        .find_map(|item| {
            item.get("text")
                .and_then(Value::as_str)
                .filter(|text| !text.trim().is_empty())
                .map(str::to_string)
        })
}

fn nonempty_key(cfg: &WebSearchProviderConfig) -> Option<&str> {
    cfg.api_key
        .as_deref()
        .map(str::trim)
        .filter(|key| !key.is_empty())
}

fn bearer(key: &str) -> (String, String) {
    (AUTHORIZATION.as_str().to_string(), format!("Bearer {key}"))
}

// ===========================================================================
// Provider implementations + pure response parsers
// ===========================================================================

async fn search_with_provider(
    client: &reqwest::Client,
    provider: &str,
    cfg: &WebSearchProviderConfig,
    query: &str,
    max_results: usize,
) -> Result<Vec<WebSearchResult>, WebSearchError> {
    match provider {
        "exa" => search_exa(client, cfg, query, max_results).await,
        "firecrawl" => search_firecrawl(client, cfg, query, max_results).await,
        "parallel" => search_parallel(client, cfg, query).await,
        "tinyfish" => search_tinyfish(client, cfg, query).await,
        "tavily" => search_tavily(client, cfg, query, max_results).await,
        "searxng" => search_searxng(client, cfg, query).await,
        other => Err(WebSearchError::Config(format!(
            "unknown web search provider '{other}'"
        ))),
    }
}

async fn search_exa(
    client: &reqwest::Client,
    cfg: &WebSearchProviderConfig,
    query: &str,
    max_results: usize,
) -> Result<Vec<WebSearchResult>, WebSearchError> {
    let mut url = Url::parse(EXA_ENDPOINT)
        .map_err(|e| WebSearchError::Config(format!("invalid Exa endpoint: {e}")))?;
    if let Some(key) = nonempty_key(cfg) {
        url.query_pairs_mut().append_pair("exaApiKey", key);
    }
    let result = call_mcp_tool(
        client,
        url.as_str(),
        "web_search_exa",
        json!({ "query": query, "numResults": max_results }),
        &[],
    )
    .await?;
    let text = first_text_content(&result).unwrap_or_default();
    Ok(parse_exa_results(&text))
}

pub fn parse_exa_results(text: &str) -> Vec<WebSearchResult> {
    let mut results = Vec::new();
    for block in text.split("\n\n---\n\n") {
        let mut url = None;
        let mut title = None;
        let mut published = None;
        let mut content_lines: Vec<&str> = Vec::new();
        let mut in_content = false;
        for line in block.lines() {
            if in_content {
                content_lines.push(line);
                continue;
            }
            if let Some(rest) = line.strip_prefix("URL:") {
                url = Some(rest.trim().to_string());
            } else if let Some(rest) = line.strip_prefix("Title:") {
                let value = rest.trim();
                if value != "N/A" && !value.is_empty() {
                    title = Some(value.to_string());
                }
            } else if let Some(rest) = line.strip_prefix("Published:") {
                let value = rest.trim();
                if value != "N/A" && !value.is_empty() {
                    published = Some(value.to_string());
                }
            } else if let Some(rest) = line.strip_prefix("Highlights:") {
                in_content = true;
                let first = rest.trim();
                if !first.is_empty() {
                    content_lines.push(first);
                }
            } else if let Some(rest) = line.strip_prefix("Text:") {
                in_content = true;
                let first = rest.trim();
                if !first.is_empty() {
                    content_lines.push(first);
                }
            }
        }
        let Some(url) = url.filter(|u| !u.is_empty()) else {
            continue;
        };
        let snippet = content_lines
            .join("\n")
            .trim()
            .trim_end_matches("---")
            .trim()
            .to_string();
        results.push(WebSearchResult {
            title,
            url,
            snippet: (!snippet.is_empty()).then_some(snippet),
            published,
        });
    }
    results
}

async fn search_firecrawl(
    client: &reqwest::Client,
    cfg: &WebSearchProviderConfig,
    query: &str,
    max_results: usize,
) -> Result<Vec<WebSearchResult>, WebSearchError> {
    let mut headers = Vec::new();
    if let Some(key) = nonempty_key(cfg) {
        headers.push(bearer(key));
    }
    let result = call_mcp_tool(
        client,
        FIRECRAWL_ENDPOINT,
        "firecrawl_search",
        json!({ "query": query, "limit": max_results }),
        &headers,
    )
    .await?;
    let text = first_text_content(&result).unwrap_or_default();
    Ok(parse_firecrawl_results(&text))
}

pub fn parse_firecrawl_results(text: &str) -> Vec<WebSearchResult> {
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return Vec::new();
    };
    let Some(items) = value
        .pointer("/data/web")
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let url = item.get("url").and_then(Value::as_str)?;
            if url.trim().is_empty() {
                return None;
            }
            Some(WebSearchResult {
                title: item
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                url: url.to_string(),
                snippet: item
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                published: None,
            })
        })
        .collect()
}

async fn search_parallel(
    client: &reqwest::Client,
    cfg: &WebSearchProviderConfig,
    query: &str,
) -> Result<Vec<WebSearchResult>, WebSearchError> {
    let mut headers = Vec::new();
    if let Some(key) = nonempty_key(cfg) {
        headers.push(bearer(key));
    }
    let result = call_mcp_tool(
        client,
        PARALLEL_ENDPOINT,
        "web_search",
        json!({ "objective": query, "search_queries": [query] }),
        &headers,
    )
    .await?;
    Ok(parse_parallel_results(&result))
}

pub fn parse_parallel_results(result: &Value) -> Vec<WebSearchResult> {
    let Some(items) = result
        .pointer("/structuredContent/results")
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let url = item.get("url").and_then(Value::as_str)?;
            if url.trim().is_empty() {
                return None;
            }
            let snippets: Vec<&str> = item
                .get("excerpts")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                        .collect()
                })
                .unwrap_or_default();
            Some(WebSearchResult {
                title: item
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                url: url.to_string(),
                snippet: (!snippets.is_empty()).then(|| snippets.join("\n\n")),
                published: item
                    .get("publish_date")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
            })
        })
        .collect()
}

async fn search_tinyfish(
    client: &reqwest::Client,
    cfg: &WebSearchProviderConfig,
    query: &str,
) -> Result<Vec<WebSearchResult>, WebSearchError> {
    let mut headers = Vec::new();
    let session = if let Some(key) = nonempty_key(cfg) {
        headers.push(("X-API-Key".to_string(), key.to_string()));
        Some(initialize_mcp_session(client, TINYFISH_ENDPOINT, &headers).await?)
    } else {
        headers.push((
            "X-TinyFish-Access-Mode".to_string(),
            "keyless".to_string(),
        ));
        None
    };
    if let Some(session) = session {
        headers.push(("Mcp-Session-Id".to_string(), session));
    }
    let result = call_mcp_tool(
        client,
        TINYFISH_ENDPOINT,
        "search",
        json!({ "query": query }),
        &headers,
    )
    .await?;
    let text = first_text_content(&result).unwrap_or_default();
    Ok(parse_tinyfish_results(&text))
}

async fn initialize_mcp_session(
    client: &reqwest::Client,
    url: &str,
    headers: &[(String, String)],
) -> Result<String, WebSearchError> {
    let init = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-06-18",
            "capabilities": {},
            "clientInfo": { "name": "codeg", "version": env!("CARGO_PKG_VERSION") },
        },
    });
    let response = send_request(
        client,
        Method::POST,
        url,
        Some(&init),
        headers,
        "application/json, text/event-stream",
    )
    .await?;
    let session = response
        .headers
        .get("mcp-session-id")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .ok_or_else(|| {
            WebSearchError::Protocol(
                "TinyFish MCP initialize did not return an Mcp-Session-Id header".into(),
            )
        })?;
    let mut notify_headers = headers.to_vec();
    notify_headers.push(("Mcp-Session-Id".to_string(), session.clone()));
    let notification = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
    let _ = send_request(
        client,
        Method::POST,
        url,
        Some(&notification),
        &notify_headers,
        "application/json, text/event-stream",
    )
    .await?;
    Ok(session)
}

pub fn parse_tinyfish_results(text: &str) -> Vec<WebSearchResult> {
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return Vec::new();
    };
    let Some(items) = value.get("results").and_then(Value::as_array) else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let url = item.get("url").and_then(Value::as_str)?;
            if url.trim().is_empty() {
                return None;
            }
            Some(WebSearchResult {
                title: item
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                url: url.to_string(),
                snippet: item
                    .get("snippet")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                published: None,
            })
        })
        .collect()
}

async fn search_tavily(
    client: &reqwest::Client,
    cfg: &WebSearchProviderConfig,
    query: &str,
    max_results: usize,
) -> Result<Vec<WebSearchResult>, WebSearchError> {
    // Honest client identity: codeg/<version>. Deliberately no spoofed
    // `X-Client-Name` header.
    let mut headers = Vec::new();
    if let Some(key) = nonempty_key(cfg) {
        headers.push(bearer(key));
    } else {
        headers.push((
            "X-Tavily-Access-Mode".to_string(),
            "keyless".to_string(),
        ));
    }
    let body = json!({
        "query": query,
        "search_depth": "basic",
        "chunks_per_source": 3,
        "max_results": max_results,
    });
    let response = send_request(
        client,
        Method::POST,
        TAVILY_ENDPOINT,
        Some(&body),
        &headers,
        "application/json",
    )
    .await?;
    let value: Value = serde_json::from_str(&response.body)
        .map_err(|e| WebSearchError::Protocol(format!("Tavily returned invalid JSON: {e}")))?;
    Ok(parse_tavily_results(&value))
}

pub fn parse_tavily_results(value: &Value) -> Vec<WebSearchResult> {
    let Some(items) = value.get("results").and_then(Value::as_array) else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let url = item.get("url").and_then(Value::as_str)?;
            if url.trim().is_empty() {
                return None;
            }
            Some(WebSearchResult {
                title: item
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                url: url.to_string(),
                snippet: item
                    .get("content")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                published: None,
            })
        })
        .collect()
}

async fn search_searxng(
    client: &reqwest::Client,
    cfg: &WebSearchProviderConfig,
    query: &str,
) -> Result<Vec<WebSearchResult>, WebSearchError> {
    let base = cfg
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            WebSearchError::Config("SearXNG base URL is not configured".to_string())
        })?;
    let parsed = Url::parse(base)
        .map_err(|e| WebSearchError::Config(format!("invalid SearXNG base URL: {e}")))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(WebSearchError::Config(
            "SearXNG base URL must be http:// or https://".to_string(),
        ));
    }
    let mut url = Url::parse(&format!("{}/search", base.trim_end_matches('/')))
        .map_err(|e| WebSearchError::Config(format!("invalid SearXNG search URL: {e}")))?;
    url.query_pairs_mut()
        .append_pair("q", query)
        .append_pair("format", "json");
    let response = send_request(
        client,
        Method::GET,
        url.as_str(),
        None,
        &[],
        "application/json",
    )
    .await?;
    let value: Value = serde_json::from_str(&response.body)
        .map_err(|e| WebSearchError::Protocol(format!("SearXNG returned invalid JSON: {e}")))?;
    Ok(parse_searxng_results(&value))
}

pub fn parse_searxng_results(value: &Value) -> Vec<WebSearchResult> {
    let Some(items) = value.get("results").and_then(Value::as_array) else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let url = item.get("url").and_then(Value::as_str)?;
            if url.trim().is_empty() {
                return None;
            }
            Some(WebSearchResult {
                title: item
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                url: url.to_string(),
                snippet: item
                    .get("content")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                published: item
                    .get("publishedDate")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
            })
        })
        .collect()
}

// ===========================================================================
// Outcomes used by the settings "test provider" command
// ===========================================================================

/// Run one provider directly with its saved settings, for the settings UI's
/// "test" button. Does not touch the router's cooldowns or session affinity.
pub async fn test_provider(
    config: &WebSearchConfig,
    provider_id: &str,
    query: &str,
) -> WebSearchOutcome {
    let provider = provider_id.trim().to_ascii_lowercase();
    let query = query.trim();
    let query = if query.is_empty() { "web search test" } else { query };
    let Some(cfg) = config.providers.get(&provider) else {
        let note = if crate::acp::utility_tools::web_search_provider_name(&provider).is_some() {
            format!("web search provider '{provider}' is not configured")
        } else {
            format!("unknown web search provider '{provider}'")
        };
        return WebSearchOutcome::error(Some(provider), Some(query.to_string()), note);
    };
    let client = match http_client() {
        Ok(client) => client,
        Err(err) => {
            return WebSearchOutcome::error(
                Some(provider.clone()),
                Some(query.to_string()),
                err.to_string(),
            )
        }
    };
    match search_with_provider(&client, &provider, cfg, query, DEFAULT_SEARCH_MAX_RESULTS).await {
        Ok(results) => WebSearchOutcome::success(provider, query.to_string(), results, None),
        Err(err) => WebSearchOutcome::error(
            Some(provider.clone()),
            Some(query.to_string()),
            describe_error(&provider, &err),
        ),
    }
}

/// Run a query through the router and wrap the result in a [`WebSearchOutcome`].
pub async fn search_outcome(
    router: &WebSearchRouter,
    config: &WebSearchConfig,
    query: &str,
    explicit_provider: Option<&str>,
    max_results: Option<u32>,
    session_key: &str,
) -> WebSearchOutcome {
    let query = query.trim();
    let count = max_results
        .map(|n| n as usize)
        .unwrap_or(DEFAULT_SEARCH_MAX_RESULTS);
    match router
        .search(config, query, explicit_provider, count, session_key)
        .await
    {
        Ok((provider, results)) => {
            let note = if results.is_empty() {
                Some("No results found.".to_string())
            } else {
                None
            };
            WebSearchOutcome::success(provider, query.to_string(), results, note)
        }
        Err(err) => {
            let note = match explicit_provider {
                Some(provider) => describe_error(provider, &err),
                None => format!("Web search failed: {err}"),
            };
            WebSearchOutcome::error(explicit_provider.map(str::to_string), Some(query.to_string()), note)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::utility_tools::{WebSearchProviderInput, SaveWebSearchSettingsRequest};
    use chrono::TimeZone;
    use std::collections::BTreeMap;
    use std::sync::Arc;

    #[test]
    fn parse_exa_results_reads_separated_blocks() {
        let text = "URL: https://a.example/one\nTitle: First\nPublished: 2026-01-02\nHighlights:\nfirst highlight\n\nmore\n\n---\n\nURL: https://b.example/two\nTitle: N/A\nPublished: N/A\nText: second body";
        let results = parse_exa_results(text);
        assert_eq!(results.len(), 2);
        assert_eq!(results[0].url, "https://a.example/one");
        assert_eq!(results[0].title.as_deref(), Some("First"));
        assert_eq!(results[0].published.as_deref(), Some("2026-01-02"));
        assert_eq!(
            results[0].snippet.as_deref(),
            Some("first highlight\n\nmore")
        );
        assert_eq!(results[1].url, "https://b.example/two");
        assert!(results[1].title.is_none());
        assert!(results[1].published.is_none());
        assert_eq!(results[1].snippet.as_deref(), Some("second body"));
    }

    #[test]
    fn parse_firecrawl_results_reads_web_items() {
        let text = r#"{"data":{"web":[{"url":"https://a.test","title":"A","description":"desc"},{"url":"https://b.test","title":null,"description":null}]}}"#;
        let results = parse_firecrawl_results(text);
        assert_eq!(results.len(), 2);
        assert_eq!(results[0].title.as_deref(), Some("A"));
        assert_eq!(results[0].snippet.as_deref(), Some("desc"));
        assert_eq!(results[1].url, "https://b.test");
        assert!(results[1].title.is_none());
        assert!(parse_firecrawl_results("not json").is_empty());
    }

    #[test]
    fn parse_parallel_results_reads_structured_content() {
        let value = json!({
            "structuredContent": {
                "results": [{
                    "url": "https://a.test",
                    "title": "A",
                    "publish_date": "2026-02-03",
                    "excerpts": ["one", "two"]
                }]
            }
        });
        let results = parse_parallel_results(&value);
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].title.as_deref(), Some("A"));
        assert_eq!(results[0].published.as_deref(), Some("2026-02-03"));
        assert_eq!(results[0].snippet.as_deref(), Some("one\n\ntwo"));
        assert!(parse_parallel_results(&json!({})).is_empty());
    }

    #[test]
    fn parse_tinyfish_and_tavily_and_searxng_results() {
        let tiny = parse_tinyfish_results(
            r#"{"results":[{"url":"https://t.test","title":"T","snippet":"snip"}]}"#,
        );
        assert_eq!(tiny.len(), 1);
        assert_eq!(tiny[0].snippet.as_deref(), Some("snip"));

        let tavily = parse_tavily_results(&json!({
            "results": [{ "title": "Tav", "url": "https://tav.test", "content": "body" }]
        }));
        assert_eq!(tavily.len(), 1);
        assert_eq!(tavily[0].title.as_deref(), Some("Tav"));
        assert_eq!(tavily[0].snippet.as_deref(), Some("body"));

        let searx = parse_searxng_results(&json!({
            "results": [{
                "title": "S", "url": "https://s.test", "content": "c",
                "publishedDate": "2026-01-01"
            }]
        }));
        assert_eq!(searx.len(), 1);
        assert_eq!(searx[0].published.as_deref(), Some("2026-01-01"));
    }

    #[test]
    fn extract_rpc_result_handles_direct_json_and_sse() {
        let direct = r#"{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"hi"}]}}"#;
        let value = extract_rpc_result(direct).unwrap().unwrap();
        assert_eq!(value["content"][0]["text"], "hi");

        // SSE with a notification/request ahead of the response and no final
        // event delimiter.
        let sse = concat!(
            "event: message\n",
            "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{}}\n",
            "\n",
            "event: message\n",
            "data: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ok\":true}}\n",
        );
        let value = extract_rpc_result(sse).unwrap().unwrap();
        assert_eq!(value["ok"], true);

        // A JSON-RPC error object is surfaced.
        let err = r#"{"jsonrpc":"2.0","id":1,"error":{"code":-1,"message":"bad"}}"#;
        assert_eq!(extract_rpc_result(err), Err("bad".to_string()));
    }

    #[test]
    fn mcp_is_error_becomes_tool_error() {
        let body = r#"{"jsonrpc":"2.0","id":1,"result":{"isError":true,"content":[{"type":"text","text":"quota exhausted"}]}}"#;
        match parse_mcp_tool_response(body, "web_search_exa").unwrap_err() {
            WebSearchError::ToolError { message } => assert_eq!(message, "quota exhausted"),
            other => panic!("expected ToolError, got {other:?}"),
        }
        let ok_body = r#"{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"ok"}]}}"#;
        assert!(parse_mcp_tool_response(ok_body, "x").is_ok());
    }

    #[test]
    fn retry_after_accepts_seconds_and_http_date() {
        let now = Utc.with_ymd_and_hms(2026, 1, 1, 12, 0, 0).unwrap();
        assert_eq!(
            parse_retry_after(Some("120"), now),
            Some(Duration::from_secs(120))
        );
        assert_eq!(
            parse_retry_after(Some("1.5"), now),
            Some(Duration::from_millis(1500))
        );
        assert_eq!(
            parse_retry_after(Some("Thu, 01 Jan 2026 12:02:05 GMT"), now),
            Some(Duration::from_secs(125))
        );
        assert_eq!(
            parse_retry_after(Some("Thu, 01 Jan 2026 11:00:00 GMT"), now),
            Some(Duration::ZERO)
        );
        assert_eq!(parse_retry_after(None, now), None);
        assert_eq!(parse_retry_after(Some("nonsense"), now), None);
        assert_eq!(parse_retry_after(Some("-5"), now), None);
    }

    #[test]
    fn cooldown_policy_matches_provider_failure_kind() {
        let now = Utc::now();
        let http = |status| WebSearchError::Http {
            status,
            retry_after: Some("120".into()),
            message: "x".into(),
        };
        assert_eq!(
            cooldown_for_error(&http(429), now),
            Some(Duration::from_secs(120))
        );
        assert_eq!(
            cooldown_for_error(
                &WebSearchError::Http {
                    status: 429,
                    retry_after: None,
                    message: "x".into()
                },
                now
            ),
            Some(DEFAULT_RETRY_AFTER)
        );
        assert_eq!(cooldown_for_error(&http(402), now), Some(QUOTA_COOLDOWN));
        assert_eq!(cooldown_for_error(&http(432), now), Some(QUOTA_COOLDOWN));
        assert_eq!(
            cooldown_for_error(
                &WebSearchError::ToolError {
                    message: "quota".into()
                },
                now
            ),
            Some(QUOTA_COOLDOWN)
        );
        assert_eq!(cooldown_for_error(&http(401), now), None);
        assert_eq!(cooldown_for_error(&http(403), now), None);
        assert_eq!(cooldown_for_error(&http(500), now), None);
        assert_eq!(
            cooldown_for_error(&WebSearchError::Network("nope".into()), now),
            None
        );
    }

    fn two_provider_config(mode: WebSearchMode, default_provider: &str) -> WebSearchConfig {
        let mut providers = BTreeMap::new();
        for id in crate::acp::utility_tools::WEB_SEARCH_PROVIDER_IDS {
            providers.insert(
                id.to_string(),
                WebSearchProviderConfig {
                    enabled: id == "exa" || id == "tavily",
                    api_key: None,
                    base_url: None,
                },
            );
        }
        let mut config = WebSearchConfig {
            mode,
            default_provider: default_provider.to_string(),
            providers,
        };
        // Exercise the same merge path the settings UI uses.
        let request = SaveWebSearchSettingsRequest {
            mode,
            default_provider: default_provider.to_string(),
            providers: BTreeMap::from([
                (
                    "exa".into(),
                    WebSearchProviderInput {
                        enabled: true,
                        ..Default::default()
                    },
                ),
                (
                    "tavily".into(),
                    WebSearchProviderInput {
                        enabled: true,
                        ..Default::default()
                    },
                ),
            ]),
        };
        config = config.merged_with(&request);
        config
    }

    fn fake_executor(
        calls: Arc<Mutex<Vec<String>>>,
        outcomes: HashMap<String, Result<Vec<WebSearchResult>, WebSearchError>>,
    ) -> impl Fn(
        &str,
        &WebSearchProviderConfig,
        &str,
        usize,
    ) -> BoxFuture<'static, Result<Vec<WebSearchResult>, WebSearchError>>
           + Send
           + Sync {
        move |provider: &str, _cfg: &WebSearchProviderConfig, _q: &str, _n: usize| {
            let provider = provider.to_string();
            let calls = calls.clone();
            let outcome = outcomes.get(&provider).cloned();
            Box::pin(async move {
                calls.lock().unwrap().push(provider);
                outcome.unwrap_or_else(|| Ok(Vec::new()))
            })
        }
    }

    fn ok_results() -> Vec<WebSearchResult> {
        vec![WebSearchResult {
            title: Some("T".into()),
            url: "https://ok.test".into(),
            snippet: None,
            published: None,
        }]
    }

    #[tokio::test]
    async fn any_mode_fails_over_on_429_and_sets_retry_after_cooldown() {
        let router = WebSearchRouter::new();
        let config = two_provider_config(WebSearchMode::Any, "exa");
        router.set_preferred("s1", "exa");
        let calls = Arc::new(Mutex::new(Vec::new()));
        let mut outcomes = HashMap::new();
        outcomes.insert(
            "exa".to_string(),
            Err(WebSearchError::Http {
                status: 429,
                retry_after: Some("120".into()),
                message: "rate limited".into(),
            }),
        );
        outcomes.insert("tavily".to_string(), Ok(ok_results()));
        let execute = fake_executor(calls.clone(), outcomes);
        let now = Instant::now();
        let (provider, results) = router
            .search_at(&config, "q", None, 8, "s1", now, execute)
            .await
            .unwrap();
        assert_eq!(provider, "tavily");
        assert_eq!(results.len(), 1);
        assert_eq!(*calls.lock().unwrap(), vec!["exa", "tavily"]);
        let until = router.cooldown_until("exa").expect("exa cooled down");
        assert_eq!(until, now + Duration::from_secs(120));
    }

    #[tokio::test]
    async fn any_mode_fails_over_on_402_432_and_tool_error_with_quota_cooldown() {
        for err in [
            WebSearchError::Http {
                status: 402,
                retry_after: None,
                message: "payment".into(),
            },
            WebSearchError::Http {
                status: 432,
                retry_after: None,
                message: "quota".into(),
            },
            WebSearchError::ToolError {
                message: "exhausted".into(),
            },
        ] {
            let router = WebSearchRouter::new();
            let config = two_provider_config(WebSearchMode::Any, "exa");
            router.set_preferred("s", "exa");
            let calls = Arc::new(Mutex::new(Vec::new()));
            let mut outcomes = HashMap::new();
            outcomes.insert("exa".to_string(), Err(err));
            outcomes.insert("tavily".to_string(), Ok(ok_results()));
            let execute = fake_executor(calls, outcomes);
            let now = Instant::now();
            let (provider, _) = router
                .search_at(&config, "q", None, 8, "s", now, execute)
                .await
                .unwrap();
            assert_eq!(provider, "tavily");
            assert_eq!(
                router.cooldown_until("exa"),
                Some(now + Duration::from_secs(15 * 60))
            );
        }
    }

    #[tokio::test]
    async fn auth_errors_do_not_fail_over_or_cool_down() {
        for status in [401u16, 403] {
            let router = WebSearchRouter::new();
            let config = two_provider_config(WebSearchMode::Any, "exa");
            router.set_preferred("s", "exa");
            let calls = Arc::new(Mutex::new(Vec::new()));
            let mut outcomes = HashMap::new();
            outcomes.insert(
                "exa".to_string(),
                Err(WebSearchError::Http {
                    status,
                    retry_after: None,
                    message: "unauthorized".into(),
                }),
            );
            outcomes.insert("tavily".to_string(), Ok(ok_results()));
            let execute = fake_executor(calls.clone(), outcomes);
            let err = router
                .search_at(&config, "q", None, 8, "s", Instant::now(), execute)
                .await
                .unwrap_err();
            assert!(matches!(err, WebSearchError::Http { status: s, .. } if s == status));
            assert_eq!(*calls.lock().unwrap(), vec!["exa"]);
            assert!(router.cooldown_until("exa").is_none());
        }
    }

    #[tokio::test]
    async fn default_mode_uses_default_provider_without_failover() {
        let router = WebSearchRouter::new();
        let config = two_provider_config(WebSearchMode::Default, "exa");
        let calls = Arc::new(Mutex::new(Vec::new()));
        let mut outcomes = HashMap::new();
        outcomes.insert(
            "exa".to_string(),
            Err(WebSearchError::Http {
                status: 429,
                retry_after: None,
                message: "rate".into(),
            }),
        );
        outcomes.insert("tavily".to_string(), Ok(ok_results()));
        let execute = fake_executor(calls.clone(), outcomes);
        let err = router
            .search_at(&config, "q", None, 8, "s", Instant::now(), execute)
            .await
            .unwrap_err();
        assert!(matches!(err, WebSearchError::Http { status: 429, .. }));
        assert_eq!(*calls.lock().unwrap(), vec!["exa"]);
    }

    #[tokio::test]
    async fn off_mode_and_explicit_provider_validation() {
        let router = WebSearchRouter::new();
        let config = two_provider_config(WebSearchMode::Off, "exa");
        let calls = Arc::new(Mutex::new(Vec::new()));
        let execute = fake_executor(calls.clone(), HashMap::new());
        let err = router
            .search_at(&config, "q", None, 8, "s", Instant::now(), execute)
            .await
            .unwrap_err();
        assert!(matches!(err, WebSearchError::Config(_)));

        let config = two_provider_config(WebSearchMode::Any, "exa");
        let calls = Arc::new(Mutex::new(Vec::new()));
        let execute = fake_executor(calls.clone(), HashMap::new());
        let err = router
            .search_at(&config, "q", Some("nope"), 8, "s", Instant::now(), execute)
            .await
            .unwrap_err();
        assert!(matches!(err, WebSearchError::Config(_)));
        assert!(calls.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn any_mode_all_cooling_down_returns_error() {
        let router = WebSearchRouter::new();
        let config = two_provider_config(WebSearchMode::Any, "exa");
        let calls = Arc::new(Mutex::new(Vec::new()));
        let mut outcomes = HashMap::new();
        for id in ["exa", "tavily"] {
            outcomes.insert(
                id.to_string(),
                Err(WebSearchError::Http {
                    status: 402,
                    retry_after: None,
                    message: "quota".into(),
                }),
            );
        }
        let execute = fake_executor(calls.clone(), outcomes);
        let now = Instant::now();
        let err = router
            .search_at(&config, "q", None, 8, "s", now, &execute)
            .await
            .unwrap_err();
        assert!(matches!(err, WebSearchError::Http { status: 402, .. }));
        assert_eq!(calls.lock().unwrap().len(), 2);

        // Still cooling: no provider is attempted.
        calls.lock().unwrap().clear();
        let err = router
            .search_at(
                &config,
                "q",
                None,
                8,
                "s",
                now + Duration::from_secs(60),
                &execute,
            )
            .await
            .unwrap_err();
        assert!(matches!(err, WebSearchError::Config(_)));
        assert!(calls.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn explicit_provider_bypasses_mode_routing() {
        let router = WebSearchRouter::new();
        let config = two_provider_config(WebSearchMode::Default, "exa");
        let calls = Arc::new(Mutex::new(Vec::new()));
        let execute = fake_executor(calls.clone(), HashMap::new());
        let (provider, _) = router
            .search_at(
                &config,
                "q",
                Some("tavily"),
                8,
                "s",
                Instant::now(),
                execute,
            )
            .await
            .unwrap();
        assert_eq!(provider, "tavily");
    }
}
