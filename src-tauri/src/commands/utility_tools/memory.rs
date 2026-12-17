//! Persistent markdown memory notes for the unified `memory` MCP tool.
//!
//! Files live at:
//!   * global  → `<codeg_data_dir>/memory/<slug>.md`
//!   * project → `<working_dir>/.codeg/memory/<slug>.md`
//!
//! No SQLite schema changes: plain files with strict slug validation and a
//! 128 KiB per-file ceiling.

use std::path::{Path, PathBuf};

use crate::acp::utility_tools::{
    memory_file_name, normalize_memory_name, MemoryAction, MemoryEntry, MemoryOutcome,
    MemoryRequest, MemoryScope, MemorySearchMatch, UtilityContext, MAX_MEMORY_CONTENT_BYTES,
};

pub const MAX_MEMORY_SEARCH_MATCHES: usize = 100;
const SUMMARY_MAX_CHARS: usize = 160;
const EXCERPT_MAX_CHARS: usize = 240;

pub fn global_memory_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("memory")
}

pub fn project_memory_dir(working_dir: &Path) -> PathBuf {
    working_dir.join(".codeg").join("memory")
}

fn working_dir_available(working_dir: &Path) -> bool {
    !working_dir.as_os_str().is_empty()
}

fn scope_dir(scope: MemoryScope, ctx: &UtilityContext, data_dir: &Path) -> PathBuf {
    match scope {
        MemoryScope::Global => global_memory_dir(data_dir),
        MemoryScope::Project => project_memory_dir(&ctx.working_dir),
    }
}

fn default_scope(requested: Option<MemoryScope>, ctx: &UtilityContext) -> MemoryScope {
    requested.unwrap_or_else(|| {
        if working_dir_available(&ctx.working_dir) {
            MemoryScope::Project
        } else {
            MemoryScope::Global
        }
    })
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    text.chars().take(max).collect()
}

fn normalize_request_name(req: &MemoryRequest) -> Result<String, String> {
    let raw = req
        .name
        .as_deref()
        .ok_or_else(|| format!("memory `{}` requires a non-empty `name`", req.action.as_str()))?;
    normalize_memory_name(raw)
}

/// Execute one validated memory request.
pub async fn execute_memory(
    data_dir: &Path,
    ctx: &UtilityContext,
    req: MemoryRequest,
) -> MemoryOutcome {
    match req.action {
        MemoryAction::List => memory_list(data_dir, ctx, &req).await,
        MemoryAction::Read => memory_read(data_dir, ctx, &req).await,
        MemoryAction::Write => memory_write(data_dir, ctx, &req).await,
        MemoryAction::Delete => memory_delete(data_dir, ctx, &req).await,
        MemoryAction::Search => memory_search(data_dir, ctx, &req).await,
    }
}

async fn memory_list(
    data_dir: &Path,
    ctx: &UtilityContext,
    req: &MemoryRequest,
) -> MemoryOutcome {
    let scope = default_scope(req.scope, ctx);
    if scope == MemoryScope::Project && !working_dir_available(&ctx.working_dir) {
        return MemoryOutcome::error(
            Some(MemoryAction::List),
            "project memory requires a working directory; use scope: \"global\"",
        );
    }
    let dir = scope_dir(scope, ctx, data_dir);
    let mut entries = Vec::new();
    match tokio::fs::read_dir(&dir).await {
        Ok(mut read_dir) => loop {
            match read_dir.next_entry().await {
                Ok(Some(entry)) => {
                    let path = entry.path();
                    let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
                        continue;
                    };
                    if !file_name.ends_with(".md") {
                        continue;
                    }
                    let Ok(meta) = entry.metadata().await else {
                        continue;
                    };
                    if !meta.is_file() {
                        continue;
                    }
                    let summary = match tokio::fs::read(&path).await {
                        Ok(bytes) if bytes.len() <= MAX_MEMORY_CONTENT_BYTES => {
                            let text = String::from_utf8_lossy(&bytes);
                            text.lines()
                                .map(str::trim)
                                .find(|line| !line.is_empty())
                                .map(|line| truncate_chars(line, SUMMARY_MAX_CHARS))
                        }
                        _ => None,
                    };
                    entries.push(MemoryEntry {
                        name: file_name.to_string(),
                        size: meta.len(),
                        summary,
                    });
                }
                Ok(None) => break,
                Err(err) => {
                    return MemoryOutcome::error(
                        Some(MemoryAction::List),
                        format!("could not read memory directory: {err}"),
                    )
                }
            }
        },
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => {
            return MemoryOutcome::error(
                Some(MemoryAction::List),
                format!("could not read memory directory: {err}"),
            )
        }
    }
    entries.sort_by(|a, b| a.name.cmp(&b.name));
    MemoryOutcome {
        ok: true,
        action: Some(MemoryAction::List),
        scope: Some(scope),
        entries,
        ..Default::default()
    }
}

async fn memory_read(
    data_dir: &Path,
    ctx: &UtilityContext,
    req: &MemoryRequest,
) -> MemoryOutcome {
    let scope = default_scope(req.scope, ctx);
    if scope == MemoryScope::Project && !working_dir_available(&ctx.working_dir) {
        return MemoryOutcome::error(
            Some(MemoryAction::Read),
            "project memory requires a working directory; use scope: \"global\"",
        );
    }
    let slug = match normalize_request_name(req) {
        Ok(slug) => slug,
        Err(note) => return MemoryOutcome::error(Some(MemoryAction::Read), note),
    };
    let file_name = memory_file_name(&slug);
    let path = scope_dir(scope, ctx, data_dir).join(&file_name);
    match tokio::fs::metadata(&path).await {
        Ok(meta) => {
            if !meta.is_file() {
                return MemoryOutcome::error(
                    Some(MemoryAction::Read),
                    format!("`{file_name}` is not a file"),
                );
            }
            if meta.len() > MAX_MEMORY_CONTENT_BYTES as u64 {
                return MemoryOutcome::error(
                    Some(MemoryAction::Read),
                    format!(
                        "`{file_name}` is {} bytes, over the {} KiB memory limit",
                        meta.len(),
                        MAX_MEMORY_CONTENT_BYTES / 1024
                    ),
                );
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return MemoryOutcome::error(
                Some(MemoryAction::Read),
                format!("Memory `{file_name}` does not exist in {} scope.", scope.as_str()),
            )
        }
        Err(err) => {
            return MemoryOutcome::error(
                Some(MemoryAction::Read),
                format!("could not read `{file_name}`: {err}"),
            )
        }
    }
    match tokio::fs::read(&path).await {
        Ok(bytes) => MemoryOutcome {
            ok: true,
            action: Some(MemoryAction::Read),
            scope: Some(scope),
            name: Some(file_name),
            content: Some(String::from_utf8_lossy(&bytes).into_owned()),
            ..Default::default()
        },
        Err(err) => MemoryOutcome::error(
            Some(MemoryAction::Read),
            format!("could not read `{file_name}`: {err}"),
        ),
    }
}

async fn memory_write(
    data_dir: &Path,
    ctx: &UtilityContext,
    req: &MemoryRequest,
) -> MemoryOutcome {
    let scope = default_scope(req.scope, ctx);
    if scope == MemoryScope::Project && !working_dir_available(&ctx.working_dir) {
        return MemoryOutcome::error(
            Some(MemoryAction::Write),
            "project memory requires a working directory; use scope: \"global\"",
        );
    }
    let slug = match normalize_request_name(req) {
        Ok(slug) => slug,
        Err(note) => return MemoryOutcome::error(Some(MemoryAction::Write), note),
    };
    let Some(content) = req.content.as_deref() else {
        return MemoryOutcome::error(
            Some(MemoryAction::Write),
            "memory `write` requires `content`",
        );
    };
    if content.len() > MAX_MEMORY_CONTENT_BYTES {
        return MemoryOutcome::error(
            Some(MemoryAction::Write),
            format!(
                "memory `content` exceeds the {} KiB limit",
                MAX_MEMORY_CONTENT_BYTES / 1024
            ),
        );
    }
    let file_name = memory_file_name(&slug);
    let dir = scope_dir(scope, ctx, data_dir);
    let path = dir.join(&file_name);
    let final_content = if req.append {
        match tokio::fs::read(&path).await {
            Ok(existing) => {
                if existing.len() > MAX_MEMORY_CONTENT_BYTES {
                    return MemoryOutcome::error(
                        Some(MemoryAction::Write),
                        format!(
                            "`{file_name}` is already over the {} KiB memory limit",
                            MAX_MEMORY_CONTENT_BYTES / 1024
                        ),
                    );
                }
                let mut combined = existing;
                combined.extend_from_slice(content.as_bytes());
                combined
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => content.as_bytes().to_vec(),
            Err(err) => {
                return MemoryOutcome::error(
                    Some(MemoryAction::Write),
                    format!("could not read existing `{file_name}`: {err}"),
                )
            }
        }
    } else {
        content.as_bytes().to_vec()
    };
    if final_content.len() > MAX_MEMORY_CONTENT_BYTES {
        return MemoryOutcome::error(
            Some(MemoryAction::Write),
            format!(
                "writing `{file_name}` would exceed the {} KiB memory limit",
                MAX_MEMORY_CONTENT_BYTES / 1024
            ),
        );
    }
    if let Err(err) = tokio::fs::create_dir_all(&dir).await {
        return MemoryOutcome::error(
            Some(MemoryAction::Write),
            format!("could not create memory directory: {err}"),
        );
    }
    if let Err(err) = tokio::fs::write(&path, &final_content).await {
        return MemoryOutcome::error(
            Some(MemoryAction::Write),
            format!("could not write `{file_name}`: {err}"),
        );
    }
    let note = if req.append {
        format!(
            "Appended to memory `{file_name}` ({} bytes).",
            final_content.len()
        )
    } else {
        format!("Wrote memory `{file_name}` ({} bytes).", final_content.len())
    };
    MemoryOutcome {
        ok: true,
        action: Some(MemoryAction::Write),
        scope: Some(scope),
        name: Some(file_name),
        note: Some(note),
        ..Default::default()
    }
}

async fn memory_delete(
    data_dir: &Path,
    ctx: &UtilityContext,
    req: &MemoryRequest,
) -> MemoryOutcome {
    let scope = default_scope(req.scope, ctx);
    if scope == MemoryScope::Project && !working_dir_available(&ctx.working_dir) {
        return MemoryOutcome::error(
            Some(MemoryAction::Delete),
            "project memory requires a working directory; use scope: \"global\"",
        );
    }
    let slug = match normalize_request_name(req) {
        Ok(slug) => slug,
        Err(note) => return MemoryOutcome::error(Some(MemoryAction::Delete), note),
    };
    let file_name = memory_file_name(&slug);
    let path = scope_dir(scope, ctx, data_dir).join(&file_name);
    match tokio::fs::metadata(&path).await {
        Ok(meta) if meta.is_file() => match tokio::fs::remove_file(&path).await {
            Ok(()) => MemoryOutcome {
                ok: true,
                action: Some(MemoryAction::Delete),
                scope: Some(scope),
                name: Some(file_name),
                deleted: Some(true),
                ..Default::default()
            },
            Err(err) => MemoryOutcome::error(
                Some(MemoryAction::Delete),
                format!("could not delete `{file_name}`: {err}"),
            ),
        },
        Ok(_) => MemoryOutcome::error(
            Some(MemoryAction::Delete),
            format!("`{file_name}` is not a file"),
        ),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => MemoryOutcome {
            ok: true,
            action: Some(MemoryAction::Delete),
            scope: Some(scope),
            name: Some(file_name),
            deleted: Some(false),
            ..Default::default()
        },
        Err(err) => MemoryOutcome::error(
            Some(MemoryAction::Delete),
            format!("could not delete `{file_name}`: {err}"),
        ),
    }
}

async fn memory_search(
    data_dir: &Path,
    ctx: &UtilityContext,
    req: &MemoryRequest,
) -> MemoryOutcome {
    let Some(query) = req
        .query
        .as_deref()
        .map(str::trim)
        .filter(|q| !q.is_empty())
    else {
        return MemoryOutcome::error(
            Some(MemoryAction::Search),
            "memory `search` requires a non-empty `query`",
        );
    };
    let query_lower = query.to_lowercase();
    let scopes: Vec<MemoryScope> = match req.scope {
        Some(scope) => vec![scope],
        None => {
            if working_dir_available(&ctx.working_dir) {
                vec![MemoryScope::Global, MemoryScope::Project]
            } else {
                vec![MemoryScope::Global]
            }
        }
    };
    let mut matches = Vec::new();
    let mut truncated = false;
    'scopes: for scope in scopes {
        let dir = scope_dir(scope, ctx, data_dir);
        let mut read_dir = match tokio::fs::read_dir(&dir).await {
            Ok(rd) => rd,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(err) => {
                return MemoryOutcome::error(
                    Some(MemoryAction::Search),
                    format!("could not read memory directory: {err}"),
                )
            }
        };
        let mut files: Vec<(String, PathBuf)> = Vec::new();
        while let Ok(Some(entry)) = read_dir.next_entry().await {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if !name.ends_with(".md") {
                continue;
            }
            if entry.metadata().await.map(|m| m.is_file()).unwrap_or(false) {
                files.push((name.to_string(), path));
            }
        }
        files.sort_by(|a, b| a.0.cmp(&b.0));
        for (name, path) in files {
            let Ok(meta) = tokio::fs::metadata(&path).await else {
                continue;
            };
            if meta.len() > MAX_MEMORY_CONTENT_BYTES as u64 {
                continue;
            }
            let Ok(bytes) = tokio::fs::read(&path).await else {
                continue;
            };
            let text = String::from_utf8_lossy(&bytes);
            for (idx, line) in text.lines().enumerate() {
                if line.to_lowercase().contains(&query_lower) {
                    if matches.len() >= MAX_MEMORY_SEARCH_MATCHES {
                        truncated = true;
                        break 'scopes;
                    }
                    matches.push(MemorySearchMatch {
                        scope,
                        name: name.clone(),
                        line: (idx + 1) as u32,
                        excerpt: truncate_chars(line.trim(), EXCERPT_MAX_CHARS),
                    });
                }
            }
        }
    }
    let note = truncated.then(|| {
        format!("Search stopped after {MAX_MEMORY_SEARCH_MATCHES} matches.")
    });
    MemoryOutcome {
        ok: true,
        action: Some(MemoryAction::Search),
        scope: req.scope,
        matches,
        note,
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::utility_tools::UtilityContext;
    use tempfile::tempdir;

    fn ctx_at(dir: &Path) -> UtilityContext {
        UtilityContext {
            working_dir: dir.to_path_buf(),
            session_key: "s".into(),
        }
    }

    fn request(action: MemoryAction) -> MemoryRequest {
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
    async fn memory_crud_and_search_on_temp_dirs() {
        let data = tempdir().unwrap();
        let project = tempdir().unwrap();
        let ctx = ctx_at(project.path());

        // Write defaults to project scope and creates `.codeg/memory`.
        let mut write = request(MemoryAction::Write);
        write.name = Some("notes".into());
        write.content = Some("First line\nTODO: buy milk\n".into());
        let out = execute_memory(data.path(), &ctx, write).await;
        assert!(out.ok, "{:?}", out.note);
        assert_eq!(out.scope, Some(MemoryScope::Project));
        let expected_file = project
            .path()
            .join(".codeg")
            .join("memory")
            .join("notes.md");
        assert_eq!(
            std::fs::read_to_string(&expected_file).unwrap(),
            "First line\nTODO: buy milk\n"
        );

        // Global scope lands under data_dir/memory.
        let mut global_write = request(MemoryAction::Write);
        global_write.scope = Some(MemoryScope::Global);
        global_write.name = Some("global-notes.md".into());
        global_write.content = Some("global milk mention".into());
        let out = execute_memory(data.path(), &ctx, global_write).await;
        assert!(out.ok, "{:?}", out.note);
        assert!(data.path().join("memory").join("global-notes.md").exists());

        // Append preserves existing content.
        let mut append = request(MemoryAction::Write);
        append.name = Some("notes".into());
        append.content = Some("more".into());
        append.append = true;
        let out = execute_memory(data.path(), &ctx, append).await;
        assert!(out.ok);
        assert_eq!(
            std::fs::read_to_string(&expected_file).unwrap(),
            "First line\nTODO: buy milk\nmore"
        );

        // List returns filename, size, first non-empty line summary.
        let mut list = request(MemoryAction::List);
        list.name = None;
        let out = execute_memory(data.path(), &ctx, list).await;
        assert!(out.ok);
        assert_eq!(out.entries.len(), 1);
        assert_eq!(out.entries[0].name, "notes.md");
        assert_eq!(out.entries[0].summary.as_deref(), Some("First line"));
        assert!(out.entries[0].size > 0);

        // Read returns content.
        let mut read = request(MemoryAction::Read);
        read.name = Some("notes".into());
        let out = execute_memory(data.path(), &ctx, read).await;
        assert!(out.ok);
        assert_eq!(out.name.as_deref(), Some("notes.md"));
        assert_eq!(
            out.content.as_deref(),
            Some("First line\nTODO: buy milk\nmore")
        );

        // Search with omitted scope searches both stores, case-insensitively.
        let mut search = request(MemoryAction::Search);
        search.query = Some("MILK".into());
        let out = execute_memory(data.path(), &ctx, search).await;
        assert!(out.ok);
        assert_eq!(out.matches.len(), 2, "{:?}", out.matches);
        assert!(out
            .matches
            .iter()
            .any(|m| m.scope == MemoryScope::Project && m.line == 2));
        assert!(out
            .matches
            .iter()
            .any(|m| m.scope == MemoryScope::Global && m.name == "global-notes.md"));

        // Search with explicit scope narrows to it.
        let mut scoped = request(MemoryAction::Search);
        scoped.scope = Some(MemoryScope::Global);
        scoped.query = Some("milk".into());
        let out = execute_memory(data.path(), &ctx, scoped).await;
        assert_eq!(out.matches.len(), 1);
        assert_eq!(out.matches[0].scope, MemoryScope::Global);

        // Delete removes, second delete reports not found (still ok).
        let mut delete = request(MemoryAction::Delete);
        delete.name = Some("notes".into());
        let out = execute_memory(data.path(), &ctx, delete.clone()).await;
        assert!(out.ok);
        assert_eq!(out.deleted, Some(true));
        assert!(!expected_file.exists());
        let out = execute_memory(data.path(), &ctx, delete).await;
        assert!(out.ok);
        assert_eq!(out.deleted, Some(false));
    }

    #[tokio::test]
    async fn traversal_and_bad_names_are_rejected() {
        let data = tempdir().unwrap();
        let project = tempdir().unwrap();
        let ctx = ctx_at(project.path());
        for bad in ["../secret", "a/b", ".hidden", "..", "bad name", ""] {
            let mut write = request(MemoryAction::Write);
            write.name = Some(bad.into());
            write.content = Some("x".into());
            let out = execute_memory(data.path(), &ctx, write).await;
            assert!(!out.ok, "{bad:?} must be rejected");
            assert_eq!(out.action, Some(MemoryAction::Write));
        }
        assert!(!project.path().join(".codeg").exists());
    }

    #[tokio::test]
    async fn size_limit_is_enforced_on_write_and_append() {
        let data = tempdir().unwrap();
        let project = tempdir().unwrap();
        let ctx = ctx_at(project.path());
        let mut write = request(MemoryAction::Write);
        write.name = Some("big".into());
        write.content = Some("x".repeat(MAX_MEMORY_CONTENT_BYTES + 1));
        let out = execute_memory(data.path(), &ctx, write).await;
        assert!(!out.ok);
        assert!(out.note.unwrap().contains("limit"));

        // At the limit: ok. Append beyond: rejected.
        let mut write = request(MemoryAction::Write);
        write.name = Some("full".into());
        write.content = Some("a".repeat(MAX_MEMORY_CONTENT_BYTES));
        assert!(execute_memory(data.path(), &ctx, write).await.ok);
        let mut append = request(MemoryAction::Write);
        append.name = Some("full".into());
        append.content = Some("b".into());
        append.append = true;
        let out = execute_memory(data.path(), &ctx, append).await;
        assert!(!out.ok);
        assert!(out.note.unwrap().contains("limit"));
    }

    #[tokio::test]
    async fn missing_working_dir_falls_back_to_global_scope() {
        let data = tempdir().unwrap();
        let ctx = UtilityContext {
            working_dir: PathBuf::new(),
            session_key: "s".into(),
        };
        let mut write = request(MemoryAction::Write);
        write.name = Some("fallback".into());
        write.content = Some("hello".into());
        let out = execute_memory(data.path(), &ctx, write).await;
        assert!(out.ok, "{:?}", out.note);
        assert_eq!(out.scope, Some(MemoryScope::Global));
        assert!(data.path().join("memory").join("fallback.md").exists());
    }

    #[tokio::test]
    async fn read_missing_file_is_soft_error() {
        let data = tempdir().unwrap();
        let project = tempdir().unwrap();
        let ctx = ctx_at(project.path());
        let mut read = request(MemoryAction::Read);
        read.name = Some("missing".into());
        let out = execute_memory(data.path(), &ctx, read).await;
        assert!(!out.ok);
        assert!(out.note.unwrap().contains("does not exist"));
    }
}
