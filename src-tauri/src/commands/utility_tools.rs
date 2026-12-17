//! Utility agent tools: `web_search`, `web_fetch`, `send_notification` and
//! the unified `memory` tool.
//!
//! Mirrors `crate::commands::chat_authoring`:
//!   * [`DbUtilityTools`] is the production [`UtilityToolsAccess`] impl the
//!     delegation listener calls. It re-checks the feature flags at call time,
//!     loads the web-search router config from `app_metadata`, and performs the
//!     network / filesystem / notification work.
//!   * The `utility_tools.*` settings knobs (**default false**) are read at MCP
//!     injection time via [`UtilityToolsRuntimeConfig`] and again at call time.

use std::sync::Arc;

use async_trait::async_trait;
use sea_orm::DatabaseConnection;
use url::Url;

use crate::acp::utility_tools::{
    is_known_web_search_provider, truncate_chars, NotifyOutcome, NotifyRequest,
    SaveWebSearchSettingsRequest, UtilityContext, UtilityToolsAccess, UtilityToolsConfig,
    UtilityToolsRuntimeConfig, WebFetchOutcome, WebFetchRequest, WebSearchConfig,
    WebSearchOutcome, WebSearchSettingsView, MAX_NOTIFY_BODY_CHARS, MAX_NOTIFY_TITLE_CHARS,
};
use crate::app_error::AppCommandError;
use crate::db::service::app_metadata_service;
use crate::db::AppDatabase;
use crate::web::event_bridge::{
    emit_event, EventEmitter, UTILITY_NOTIFICATION_EVENT, UTILITY_TOOLS_SETTINGS_CHANGED_EVENT,
    UtilityNotificationEvent, WEB_SEARCH_SETTINGS_CHANGED_EVENT,
};

pub mod memory;
pub mod web_fetch;
pub mod web_search;

pub const KEY_UTILITY_TOOLS_WEB_ENABLED: &str = "utility_tools.web_enabled";
pub const KEY_UTILITY_TOOLS_NOTIFY_ENABLED: &str = "utility_tools.notify_enabled";
pub const KEY_UTILITY_TOOLS_MEMORY_ENABLED: &str = "utility_tools.memory_enabled";
pub const KEY_UTILITY_TOOLS_WEB_SEARCH_CONFIG: &str = "utility_tools.web_search_config";

/// `get_utility_tools_settings` / `save_utility_tools_settings` payload.
pub type UtilityToolsSettings = UtilityToolsConfig;

async fn load_flag(conn: &DatabaseConnection, key: &str) -> bool {
    match app_metadata_service::get_value(conn, key).await {
        Ok(Some(raw)) => raw.trim().parse::<bool>().unwrap_or(false),
        _ => false,
    }
}

/// Read the persisted keys, defaulting missing/malformed values to off.
pub async fn load_utility_tools_settings(conn: &DatabaseConnection) -> UtilityToolsSettings {
    UtilityToolsSettings {
        web_enabled: load_flag(conn, KEY_UTILITY_TOOLS_WEB_ENABLED).await,
        notify_enabled: load_flag(conn, KEY_UTILITY_TOOLS_NOTIFY_ENABLED).await,
        memory_enabled: load_flag(conn, KEY_UTILITY_TOOLS_MEMORY_ENABLED).await,
    }
}

/// Pull settings from the DB and push them onto the shared runtime handle.
pub async fn apply_persisted_utility_tools_config(
    conn: &DatabaseConnection,
    config: &UtilityToolsRuntimeConfig,
) {
    let settings = load_utility_tools_settings(conn).await;
    config.set(settings).await;
}

static UTILITY_WRITE_LOCK: std::sync::LazyLock<tokio::sync::Mutex<()>> =
    std::sync::LazyLock::new(|| tokio::sync::Mutex::new(()));

/// Which of the three independent switches to move.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UtilityToolsFlag {
    Web,
    Notify,
    Memory,
}

/// Move exactly one switch, re-read and broadcast the whole record. Uses the
/// same serialization lock as the whole-record write so racing flips commute.
pub async fn set_utility_tools_flag_core(
    conn: &DatabaseConnection,
    config: &UtilityToolsRuntimeConfig,
    emitter: &EventEmitter,
    flag: UtilityToolsFlag,
    enabled: bool,
) -> Result<UtilityToolsSettings, AppCommandError> {
    let key = match flag {
        UtilityToolsFlag::Web => KEY_UTILITY_TOOLS_WEB_ENABLED,
        UtilityToolsFlag::Notify => KEY_UTILITY_TOOLS_NOTIFY_ENABLED,
        UtilityToolsFlag::Memory => KEY_UTILITY_TOOLS_MEMORY_ENABLED,
    };
    let _guard = UTILITY_WRITE_LOCK.lock().await;
    app_metadata_service::upsert_value(conn, key, &enabled.to_string())
        .await
        .map_err(AppCommandError::from)?;
    let settings = load_utility_tools_settings(conn).await;
    config.set(settings.clone()).await;
    emit_event(emitter, UTILITY_TOOLS_SETTINGS_CHANGED_EVENT, &settings);
    Ok(settings)
}

/// Persist + apply + broadcast the whole three-flag record.
pub async fn set_utility_tools_settings_core(
    conn: &DatabaseConnection,
    config: &UtilityToolsRuntimeConfig,
    emitter: &EventEmitter,
    desired: UtilityToolsSettings,
) -> Result<UtilityToolsSettings, AppCommandError> {
    let _guard = UTILITY_WRITE_LOCK.lock().await;
    app_metadata_service::upsert_value(
        conn,
        KEY_UTILITY_TOOLS_WEB_ENABLED,
        &desired.web_enabled.to_string(),
    )
    .await
    .map_err(AppCommandError::from)?;
    app_metadata_service::upsert_value(
        conn,
        KEY_UTILITY_TOOLS_NOTIFY_ENABLED,
        &desired.notify_enabled.to_string(),
    )
    .await
    .map_err(AppCommandError::from)?;
    app_metadata_service::upsert_value(
        conn,
        KEY_UTILITY_TOOLS_MEMORY_ENABLED,
        &desired.memory_enabled.to_string(),
    )
    .await
    .map_err(AppCommandError::from)?;
    config.set(desired.clone()).await;
    emit_event(emitter, UTILITY_TOOLS_SETTINGS_CHANGED_EVENT, &desired);
    Ok(desired)
}

// ===========================================================================
// Web search settings persistence
// ===========================================================================

/// Load the persisted web-search router/provider config, merging defaults for
/// missing entries. Malformed JSON falls back to defaults rather than failing.
pub async fn load_web_search_config(conn: &DatabaseConnection) -> WebSearchConfig {
    match app_metadata_service::get_value(conn, KEY_UTILITY_TOOLS_WEB_SEARCH_CONFIG).await {
        Ok(Some(raw)) => serde_json::from_str::<WebSearchConfig>(&raw)
            .map(WebSearchConfig::normalized)
            .unwrap_or_default(),
        _ => WebSearchConfig::default(),
    }
}

pub async fn load_web_search_settings_view(
    conn: &DatabaseConnection,
) -> WebSearchSettingsView {
    load_web_search_config(conn).await.sanitized()
}

/// Merge a save request onto the stored config (preserving API keys for
/// `None`, clearing for `Some("")`, replacing for non-empty), persist it, and
/// broadcast the sanitized view.
pub async fn save_web_search_settings_core(
    conn: &DatabaseConnection,
    emitter: &EventEmitter,
    request: SaveWebSearchSettingsRequest,
) -> Result<WebSearchSettingsView, AppCommandError> {
    let _guard = UTILITY_WRITE_LOCK.lock().await;
    let current = load_web_search_config(conn).await;
    let next = current.merged_with(&request);
    if !is_known_web_search_provider(&next.default_provider) {
        return Err(AppCommandError::configuration_invalid(format!(
            "unknown web search provider '{}'",
            next.default_provider
        )));
    }
    if let Some(cfg) = next.providers.get("searxng") {
        if let Some(base_url) = cfg
            .base_url
            .as_deref()
            .map(str::trim)
            .filter(|b| !b.is_empty())
        {
            let parsed = Url::parse(base_url).map_err(|e| {
                AppCommandError::configuration_invalid("Invalid SearXNG base URL")
                    .with_detail(e.to_string())
            })?;
            if !matches!(parsed.scheme(), "http" | "https") {
                return Err(AppCommandError::configuration_invalid(
                    "SearXNG base URL must be http:// or https://",
                ));
            }
        }
    }
    let raw = serde_json::to_string(&next).map_err(|e| {
        AppCommandError::configuration_invalid(format!(
            "could not encode web search settings: {e}"
        ))
    })?;
    app_metadata_service::upsert_value(conn, KEY_UTILITY_TOOLS_WEB_SEARCH_CONFIG, &raw)
        .await
        .map_err(AppCommandError::from)?;
    let view = next.sanitized();
    emit_event(emitter, WEB_SEARCH_SETTINGS_CHANGED_EVENT, &view);
    Ok(view)
}

/// Run one provider directly with its saved settings (the settings UI's
/// "Test" action). Does not touch the router's cooldowns or affinity.
pub async fn test_web_search_provider_core(
    conn: &DatabaseConnection,
    provider_id: &str,
    query: Option<&str>,
) -> WebSearchOutcome {
    let config = load_web_search_config(conn).await;
    let query = query.unwrap_or("web search test");
    web_search::test_provider(&config, provider_id, query).await
}

// ===========================================================================
// Production access impl
// ===========================================================================

/// Production [`UtilityToolsAccess`]. Holds the DB (for the web-search config),
/// the codeg data dir (for global memory), the runtime flags it re-checks at
/// call time, the emitter, and the router's cooldown/affinity state.
pub struct DbUtilityTools {
    pub db: Arc<AppDatabase>,
    pub data_dir: std::path::PathBuf,
    pub config: UtilityToolsRuntimeConfig,
    pub emitter: EventEmitter,
    router: web_search::WebSearchRouter,
    #[cfg(feature = "tauri-runtime")]
    app: Option<tauri::AppHandle>,
}

impl DbUtilityTools {
    pub fn new(
        db: Arc<AppDatabase>,
        data_dir: std::path::PathBuf,
        config: UtilityToolsRuntimeConfig,
        emitter: EventEmitter,
    ) -> Self {
        Self {
            db,
            data_dir,
            config,
            emitter,
            router: web_search::WebSearchRouter::new(),
            #[cfg(feature = "tauri-runtime")]
            app: None,
        }
    }

    /// Attach the desktop `AppHandle` so `send_notification` can post a system
    /// notification through `commands::notification`.
    #[cfg(feature = "tauri-runtime")]
    pub fn with_app(mut self, app: tauri::AppHandle) -> Self {
        self.app = Some(app);
        self
    }
}

#[async_trait]
impl UtilityToolsAccess for DbUtilityTools {
    async fn web_search(
        &self,
        ctx: UtilityContext,
        req: crate::acp::utility_tools::WebSearchRequest,
    ) -> WebSearchOutcome {
        if !self.config.web_enabled().await {
            return WebSearchOutcome::error(
                req.provider.clone(),
                Some(req.query.clone()),
                "Web search is turned off in codeg's settings (Settings → Web search). \
                 Ask the user to enable it.",
            );
        }
        let config = load_web_search_config(&self.db.conn).await;
        web_search::search_outcome(
            &self.router,
            &config,
            &req.query,
            req.provider.as_deref(),
            req.max_results,
            &ctx.session_key,
        )
        .await
    }

    async fn web_fetch(&self, _ctx: UtilityContext, req: WebFetchRequest) -> WebFetchOutcome {
        if !self.config.web_enabled().await {
            return WebFetchOutcome::error(
                Some(req.url),
                "Web tools are turned off in codeg's settings (Settings → Web search). \
                 Ask the user to enable them.",
            );
        }
        let max_chars = web_fetch::effective_max_chars(req.max_chars);
        web_fetch::fetch_page(&req.url, max_chars).await
    }

    async fn send_notification(&self, _ctx: UtilityContext, req: NotifyRequest) -> NotifyOutcome {
        if !self.config.notify_enabled().await {
            return NotifyOutcome::refused(
                "Sending notifications is turned off in codeg's settings \
                 (Settings → Utility tools). Ask the user to enable it.",
            );
        }
        let title = req.title.trim();
        let body = req.body.trim();
        if title.is_empty() || body.is_empty() {
            return NotifyOutcome::refused(
                "send_notification requires a non-empty title and body.",
            );
        }
        let title = truncate_chars(title, MAX_NOTIFY_TITLE_CHARS);
        let body = truncate_chars(body, MAX_NOTIFY_BODY_CHARS);

        #[cfg(feature = "tauri-runtime")]
        if let Some(app) = &self.app {
            if let Err(err) = crate::commands::notification::post_system_notification(
                app,
                title.clone(),
                body.clone(),
                None,
            )
            .await
            {
                return NotifyOutcome::refused(format!(
                    "could not post the system notification: {err}"
                ));
            }
        }

        // Broadcast for web clients (and server mode, where there is no OS
        // notification backend).
        emit_event(
            &self.emitter,
            UTILITY_NOTIFICATION_EVENT,
            UtilityNotificationEvent {
                title: title.clone(),
                body: body.clone(),
            },
        );
        NotifyOutcome {
            sent: true,
            note: None,
        }
    }

    async fn memory(
        &self,
        ctx: UtilityContext,
        req: crate::acp::utility_tools::MemoryRequest,
    ) -> crate::acp::utility_tools::MemoryOutcome {
        if !self.config.memory_enabled().await {
            return crate::acp::utility_tools::MemoryOutcome::error(
                Some(req.action),
                "The memory tool is turned off in codeg's settings \
                 (Settings → Utility tools). Ask the user to enable it.",
            );
        }
        memory::execute_memory(&self.data_dir, &ctx, req).await
    }
}

// ===========================================================================
// Tauri commands
// ===========================================================================

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn get_utility_tools_settings(
    #[cfg(feature = "tauri-runtime")] db: tauri::State<'_, crate::db::AppDatabase>,
) -> Result<UtilityToolsSettings, AppCommandError> {
    #[cfg(feature = "tauri-runtime")]
    {
        Ok(load_utility_tools_settings(&db.conn).await)
    }
    #[cfg(not(feature = "tauri-runtime"))]
    {
        Err(AppCommandError::configuration_invalid("tauri-only command"))
    }
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn save_utility_tools_settings(
    #[cfg(feature = "tauri-runtime")] app: tauri::AppHandle,
    #[cfg(feature = "tauri-runtime")] db: tauri::State<'_, crate::db::AppDatabase>,
    #[cfg(feature = "tauri-runtime")] config: tauri::State<'_, UtilityToolsRuntimeConfig>,
    settings: UtilityToolsSettings,
) -> Result<UtilityToolsSettings, AppCommandError> {
    #[cfg(feature = "tauri-runtime")]
    {
        let emitter = EventEmitter::from_app(&app);
        set_utility_tools_settings_core(&db.conn, &config, &emitter, settings).await
    }
    #[cfg(not(feature = "tauri-runtime"))]
    {
        let _ = settings;
        Err(AppCommandError::configuration_invalid("tauri-only command"))
    }
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn get_web_search_settings(
    #[cfg(feature = "tauri-runtime")] db: tauri::State<'_, crate::db::AppDatabase>,
) -> Result<WebSearchSettingsView, AppCommandError> {
    #[cfg(feature = "tauri-runtime")]
    {
        Ok(load_web_search_settings_view(&db.conn).await)
    }
    #[cfg(not(feature = "tauri-runtime"))]
    {
        Err(AppCommandError::configuration_invalid("tauri-only command"))
    }
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn save_web_search_settings(
    #[cfg(feature = "tauri-runtime")] app: tauri::AppHandle,
    #[cfg(feature = "tauri-runtime")] db: tauri::State<'_, crate::db::AppDatabase>,
    settings: SaveWebSearchSettingsRequest,
) -> Result<WebSearchSettingsView, AppCommandError> {
    #[cfg(feature = "tauri-runtime")]
    {
        let emitter = EventEmitter::from_app(&app);
        save_web_search_settings_core(&db.conn, &emitter, settings).await
    }
    #[cfg(not(feature = "tauri-runtime"))]
    {
        let _ = settings;
        Err(AppCommandError::configuration_invalid("tauri-only command"))
    }
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn test_web_search_provider(
    #[cfg(feature = "tauri-runtime")] db: tauri::State<'_, crate::db::AppDatabase>,
    provider_id: String,
    query: Option<String>,
) -> Result<WebSearchOutcome, AppCommandError> {
    #[cfg(feature = "tauri-runtime")]
    {
        Ok(test_web_search_provider_core(&db.conn, &provider_id, query.as_deref()).await)
    }
    #[cfg(not(feature = "tauri-runtime"))]
    {
        let _ = (provider_id, query);
        Err(AppCommandError::configuration_invalid("tauri-only command"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::utility_tools::{
        MemoryAction, MemoryRequest, MemoryScope, SaveWebSearchSettingsRequest, WebSearchMode,
        WebSearchProviderInput,
    };
    use crate::db::test_helpers::fresh_in_memory_db;
    use std::collections::BTreeMap;
    use tempfile::tempdir;

    #[tokio::test]
    async fn settings_round_trip_and_flags_move_independently() {
        let db = fresh_in_memory_db().await;
        let config = UtilityToolsRuntimeConfig::new();
        assert_eq!(
            load_utility_tools_settings(&db.conn).await,
            UtilityToolsSettings::default()
        );
        assert!(!config.web_enabled().await);

        let saved = set_utility_tools_settings_core(
            &db.conn,
            &config,
            &EventEmitter::Noop,
            UtilityToolsSettings {
                web_enabled: true,
                notify_enabled: true,
                memory_enabled: false,
            },
        )
        .await
        .unwrap();
        assert!(saved.web_enabled && saved.notify_enabled && !saved.memory_enabled);
        assert!(config.web_enabled().await && config.notify_enabled().await);
        assert!(!config.memory_enabled().await);

        let after = set_utility_tools_flag_core(
            &db.conn,
            &config,
            &EventEmitter::Noop,
            UtilityToolsFlag::Memory,
            true,
        )
        .await
        .unwrap();
        assert!(after.web_enabled && after.notify_enabled && after.memory_enabled);
        assert_eq!(
            load_utility_tools_settings(&db.conn).await,
            UtilityToolsSettings {
                web_enabled: true,
                notify_enabled: true,
                memory_enabled: true,
            }
        );
        assert!(config.memory_enabled().await);
    }

    #[tokio::test]
    async fn concurrent_utility_flag_flips_both_survive() {
        let db = fresh_in_memory_db().await;
        let config = UtilityToolsRuntimeConfig::new();
        let (a, b) = tokio::join!(
            set_utility_tools_flag_core(
                &db.conn,
                &config,
                &EventEmitter::Noop,
                UtilityToolsFlag::Web,
                true
            ),
            set_utility_tools_flag_core(
                &db.conn,
                &config,
                &EventEmitter::Noop,
                UtilityToolsFlag::Notify,
                true
            ),
        );
        a.unwrap();
        b.unwrap();
        let loaded = load_utility_tools_settings(&db.conn).await;
        assert!(loaded.web_enabled && loaded.notify_enabled);
        let live = config.snapshot().await;
        assert!(live.web_enabled && live.notify_enabled);
    }

    #[tokio::test]
    async fn web_search_settings_mask_preserve_and_clear_api_keys() {
        let db = fresh_in_memory_db().await;
        let initial = load_web_search_settings_view(&db.conn).await;
        assert_eq!(initial.mode, WebSearchMode::Any);
        assert_eq!(initial.default_provider, "exa");
        for id in ["exa", "firecrawl", "parallel", "tinyfish", "tavily"] {
            assert!(initial.providers[id].enabled, "{id}");
            assert!(!initial.providers[id].has_api_key, "{id}");
            assert!(initial.providers[id].keyless, "{id}");
        }
        assert!(!initial.providers["searxng"].enabled);
        assert!(initial.providers["searxng"].requires_base_url);

        let mut providers = BTreeMap::new();
        providers.insert(
            "exa".to_string(),
            WebSearchProviderInput {
                enabled: true,
                api_key: Some("secret-key".into()),
                base_url: None,
            },
        );
        providers.insert(
            "searxng".to_string(),
            WebSearchProviderInput {
                enabled: true,
                api_key: None,
                base_url: Some("https://search.example.com".into()),
            },
        );
        let view = save_web_search_settings_core(
            &db.conn,
            &EventEmitter::Noop,
            SaveWebSearchSettingsRequest {
                mode: WebSearchMode::Default,
                default_provider: "tavily".into(),
                providers,
            },
        )
        .await
        .unwrap();
        assert_eq!(view.mode, WebSearchMode::Default);
        assert_eq!(view.default_provider, "tavily");
        assert!(view.providers["exa"].has_api_key);
        assert!(view.providers["searxng"].enabled);
        assert_eq!(
            view.providers["searxng"].base_url.as_deref(),
            Some("https://search.example.com")
        );
        let serialized = serde_json::to_string(&view).unwrap();
        assert!(!serialized.contains("secret-key"), "{serialized}");
        let raw = load_web_search_config(&db.conn).await;
        assert_eq!(
            raw.providers["exa"].api_key.as_deref(),
            Some("secret-key")
        );

        // None preserves, "" clears, non-empty replaces.
        async fn save_exa_key(
            conn: &DatabaseConnection,
            api_key: Option<&str>,
        ) -> WebSearchSettingsView {
            let mut providers = BTreeMap::new();
            providers.insert(
                "exa".to_string(),
                WebSearchProviderInput {
                    enabled: true,
                    api_key: api_key.map(str::to_string),
                    base_url: None,
                },
            );
            save_web_search_settings_core(
                conn,
                &EventEmitter::Noop,
                SaveWebSearchSettingsRequest {
                    mode: WebSearchMode::Default,
                    default_provider: "tavily".into(),
                    providers,
                },
            )
            .await
            .unwrap()
        }
        let preserved = save_exa_key(&db.conn, None).await;
        assert!(preserved.providers["exa"].has_api_key);
        assert_eq!(
            load_web_search_config(&db.conn)
                .await
                .providers["exa"]
                .api_key
                .as_deref(),
            Some("secret-key")
        );

        let cleared = save_exa_key(&db.conn, Some("")).await;
        assert!(!cleared.providers["exa"].has_api_key);
        assert!(load_web_search_config(&db.conn)
            .await
            .providers["exa"]
            .api_key
            .is_none());

        let replaced = save_exa_key(&db.conn, Some("new-key")).await;
        assert!(replaced.providers["exa"].has_api_key);
        assert_eq!(
            load_web_search_config(&db.conn)
                .await
                .providers["exa"]
                .api_key
                .as_deref(),
            Some("new-key")
        );
    }

    #[tokio::test]
    async fn unknown_default_provider_and_bad_searxng_url_are_rejected() {
        let db = fresh_in_memory_db().await;
        let mut providers = BTreeMap::new();
        providers.insert(
            "searxng".to_string(),
            WebSearchProviderInput {
                enabled: true,
                api_key: None,
                base_url: Some("ftp://bad".into()),
            },
        );
        let err = save_web_search_settings_core(
            &db.conn,
            &EventEmitter::Noop,
            SaveWebSearchSettingsRequest {
                mode: WebSearchMode::Default,
                default_provider: "exa".into(),
                providers,
            },
        )
        .await
        .unwrap_err();
        assert!(format!("{err:?}").contains("SearXNG") || err.to_string().contains("SearXNG"));

        let err = save_web_search_settings_core(
            &db.conn,
            &EventEmitter::Noop,
            SaveWebSearchSettingsRequest {
                mode: WebSearchMode::Default,
                default_provider: "not-a-provider".into(),
                providers: BTreeMap::new(),
            },
        )
        .await
        .unwrap_err();
        assert!(format!("{err:?}").contains("unknown web search provider"));
    }

    fn ctx_at(dir: &std::path::Path) -> UtilityContext {
        UtilityContext {
            working_dir: dir.to_path_buf(),
            session_key: "session-1".into(),
        }
    }

    fn memory_request(action: MemoryAction) -> MemoryRequest {
        MemoryRequest {
            action,
            scope: None,
            name: None,
            content: None,
            append: false,
            query: None,
        }
    }

    #[tokio::test]
    async fn db_utility_tools_rechecks_flags_and_runs_memory_notify_web_guards() {
        let db = Arc::new(fresh_in_memory_db().await);
        let data = tempdir().unwrap();
        let project = tempdir().unwrap();
        let config = UtilityToolsRuntimeConfig::new();
        let access = DbUtilityTools::new(
            db.clone(),
            data.path().to_path_buf(),
            config.clone(),
            EventEmitter::Noop,
        );
        let ctx = ctx_at(project.path());

        // All flags default off: every call refuses softly without side effects.
        let mut write = memory_request(MemoryAction::Write);
        write.name = Some("notes".into());
        write.content = Some("hello".into());
        assert!(!access.memory(ctx.clone(), write.clone()).await.ok);
        assert!(!access
            .send_notification(
                ctx.clone(),
                NotifyRequest {
                    title: "Title".into(),
                    body: "Body".into(),
                }
            )
            .await
            .sent);
        let fetch = access
            .web_fetch(
                ctx.clone(),
                WebFetchRequest {
                    url: "http://127.0.0.1/".into(),
                    max_chars: None,
                },
            )
            .await;
        assert!(!fetch.ok);
        assert!(fetch.note.unwrap().contains("turned off"));

        // Flip all three on at call time (no reconstruction).
        config
            .set(UtilityToolsConfig {
                web_enabled: true,
                notify_enabled: true,
                memory_enabled: true,
            })
            .await;
        let written = access.memory(ctx.clone(), write).await;
        assert!(written.ok, "{:?}", written.note);
        assert_eq!(written.scope, Some(MemoryScope::Project));

        let sent = access
            .send_notification(
                ctx.clone(),
                NotifyRequest {
                    title: " Title ".into(),
                    body: " Body ".into(),
                },
            )
            .await;
        assert!(sent.sent);

        // web_fetch still rejects SSRF targets (and never touches the network).
        let fetch = access
            .web_fetch(
                ctx.clone(),
                WebFetchRequest {
                    url: "http://127.0.0.1/".into(),
                    max_chars: None,
                },
            )
            .await;
        assert!(!fetch.ok);
        let note = fetch.note.unwrap();
        assert!(note.contains("private") || note.contains("loopback"), "{note}");

        // web_search respects the router's "off" mode without network I/O.
        let mut providers = BTreeMap::new();
        providers.insert(
            "exa".to_string(),
            WebSearchProviderInput {
                enabled: true,
                api_key: None,
                base_url: None,
            },
        );
        save_web_search_settings_core(
            &db.conn,
            &EventEmitter::Noop,
            SaveWebSearchSettingsRequest {
                mode: WebSearchMode::Off,
                default_provider: "exa".into(),
                providers,
            },
        )
        .await
        .unwrap();
        let outcome = access
            .web_search(
                ctx,
                crate::acp::utility_tools::WebSearchRequest {
                    query: "rust".into(),
                    provider: None,
                    max_results: None,
                },
            )
            .await;
        assert!(!outcome.ok);
        assert!(outcome.note.unwrap().contains("turned off"));
    }

    #[tokio::test]
    async fn test_provider_core_reports_unknown_provider_as_soft_error() {
        let db = fresh_in_memory_db().await;
        let outcome = test_web_search_provider_core(&db.conn, "bogus", Some("q")).await;
        assert!(!outcome.ok);
        assert!(outcome.note.unwrap().contains("unknown"));
    }
}
