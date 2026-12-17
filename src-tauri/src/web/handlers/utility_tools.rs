//! HTTP handlers for utility-tools settings and web-search provider testing —
//! the web-mode mirror of the Tauri commands in `commands::utility_tools`.
//!
//! Both transports share the same `_core` helpers so the persist + runtime
//! config re-apply behavior stays identical.

use std::sync::Arc;

use axum::{extract::Extension, Json};
use serde::Deserialize;

use crate::acp::utility_tools::{
    SaveWebSearchSettingsRequest, UtilityToolsConfig, WebSearchOutcome, WebSearchSettingsView,
};
use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::commands::utility_tools::{
    load_utility_tools_settings, load_web_search_settings_view, save_web_search_settings_core,
    set_utility_tools_settings_core, test_web_search_provider_core,
};

pub async fn get_utility_tools_settings(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<UtilityToolsConfig>, AppCommandError> {
    Ok(Json(load_utility_tools_settings(&state.db.conn).await))
}

#[derive(Deserialize)]
pub struct SaveUtilityToolsSettingsParams {
    pub settings: UtilityToolsConfig,
}

pub async fn save_utility_tools_settings(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<SaveUtilityToolsSettingsParams>,
) -> Result<Json<UtilityToolsConfig>, AppCommandError> {
    let saved = set_utility_tools_settings_core(
        &state.db.conn,
        &state.utility_tools_config,
        &state.emitter,
        params.settings,
    )
    .await?;
    Ok(Json(saved))
}

pub async fn get_web_search_settings(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<WebSearchSettingsView>, AppCommandError> {
    Ok(Json(load_web_search_settings_view(&state.db.conn).await))
}

#[derive(Deserialize)]
pub struct SaveWebSearchSettingsParams {
    pub settings: SaveWebSearchSettingsRequest,
}

pub async fn save_web_search_settings(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<SaveWebSearchSettingsParams>,
) -> Result<Json<WebSearchSettingsView>, AppCommandError> {
    let saved =
        save_web_search_settings_core(&state.db.conn, &state.emitter, params.settings).await?;
    Ok(Json(saved))
}

#[derive(Deserialize)]
pub struct TestWebSearchProviderParams {
    pub provider_id: String,
    #[serde(default)]
    pub query: Option<String>,
}

pub async fn test_web_search_provider(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<TestWebSearchProviderParams>,
) -> Result<Json<WebSearchOutcome>, AppCommandError> {
    let outcome = test_web_search_provider_core(
        &state.db.conn,
        &params.provider_id,
        params.query.as_deref(),
    )
    .await;
    Ok(Json(outcome))
}
