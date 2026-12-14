//! The macOS application menu: Tauri's default one, except that ⌘W is not
//! "Close Window".
//!
//! A key equivalent reaches the menu whenever the view holding keyboard focus
//! did not claim the keystroke. The workspace claims ⌘W itself — its keydown
//! listener closes the current tab and cancels the event — but only for
//! keystrokes its own document receives. One pressed inside an iframe (an
//! inline HTML preview) goes to that frame's document, and one pressed inside
//! a built-in browser page or an HTML document view goes to another webview
//! altogether. The workspace never saw those, WebKit handed them on, and the
//! predefined item closed the whole window where a tab was meant to go.
//!
//! So ⌘W is an item of our own. Over a workspace window it leaves the decision
//! to that window ([`CLOSE_SHORTCUT_EVENT`]), naming the browser surface that
//! had keyboard focus if one did — only the native side can tell which of its
//! views that was. Over any other window (settings, a commit window, an owned
//! browser window, an inspector) it does what the predefined item did.
//!
//! "Close Window" stays in the Window menu without a shortcut. ⇧⌘W, where
//! tabbed apps usually put it, is the workspace's own "close all file tabs",
//! and a menu item there would close the window the same way whenever that
//! shortcut did not apply.
//!
//! The Window menu also opens the local workspace (`main`), which a launch
//! that brings back only remote workspaces leaves hidden. The menu bar is
//! there whatever the key window shows — a remote workspace whose server is
//! down, or one whose credentials expired.
//!
//! Windows and Linux have no application menu, so nothing there turns an
//! unclaimed Ctrl+W into closing the window.

use std::ffi::c_void;
use std::sync::Mutex;

use objc2::rc::Retained;
use objc2::MainThreadMarker;
use objc2_app_kit::{NSApplication, NSWindow};
use serde::Serialize;
use tauri::menu::{
    AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID,
};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow, Wry};
use tauri_plugin_opener::OpenerExt;

use crate::commands::workspace_windows::WorkspaceWindow;
use crate::models::system::AppLocale;

/// The File menu's "Close", bound to ⌘W.
const CLOSE_ID: &str = "app-menu:close";
/// The Window menu's "Close Window", without a shortcut.
const CLOSE_WINDOW_ID: &str = "app-menu:close-window";
/// The Window menu's "Open Local Workspace": `main`, unminimized, shown and
/// focused, as the tray's "Show Workspace" does.
const OPEN_LOCAL_WORKSPACE_ID: &str = "app-menu:open-local-workspace";
const SETTINGS_ID: &str = "app-menu:settings";
const DOCUMENTATION_ID: &str = "app-menu:documentation";
const DOCUMENTATION_URL: &str = "https://docs.codeg.app";
const APP_NAME: &str = "Codeg";

/// Sent to a workspace window when ⌘W reached the menu while it was the key
/// window. Mirrored by `CLOSE_SHORTCUT_EVENT` in `src/lib/menu-close-shortcut.ts`.
pub const CLOSE_SHORTCUT_EVENT: &str = "app://close-shortcut";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CloseShortcutPayload {
    /// The workspace window the shortcut was pressed in. The frontend
    /// subscribes with `EventTarget::Any`, so every webview hears the event
    /// whatever it is addressed to; this is what the listener checks.
    window: String,
    /// The built-in browser surface (a browser tab's page, or a document view)
    /// that had keyboard focus, by its backend tab id.
    surface_tab_id: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
struct MenuLabels {
    about: &'static str,
    settings: &'static str,
    hide: &'static str,
    hide_others: &'static str,
    quit: &'static str,
    file: &'static str,
    close: &'static str,
    edit: &'static str,
    undo: &'static str,
    redo: &'static str,
    cut: &'static str,
    copy: &'static str,
    paste: &'static str,
    select_all: &'static str,
    view: &'static str,
    fullscreen: &'static str,
    window: &'static str,
    open_local_workspace: &'static str,
    minimize: &'static str,
    zoom: &'static str,
    close_window: &'static str,
    help: &'static str,
    documentation: &'static str,
}

fn menu_labels_for(locale: AppLocale) -> MenuLabels {
    match locale {
        AppLocale::ZhCn => MenuLabels {
            about: "关于 Codeg",
            settings: "设置…",
            hide: "隐藏 Codeg",
            hide_others: "隐藏其他",
            quit: "退出 Codeg",
            file: "文件",
            close: "关闭",
            edit: "编辑",
            undo: "撤销",
            redo: "重做",
            cut: "剪切",
            copy: "复制",
            paste: "粘贴",
            select_all: "全选",
            view: "显示",
            fullscreen: "切换全屏",
            window: "窗口",
            open_local_workspace: "打开本地工作区",
            minimize: "最小化",
            zoom: "缩放",
            close_window: "关闭窗口",
            help: "帮助",
            documentation: "Codeg 文档",
        },
        AppLocale::ZhTw => MenuLabels {
            about: "關於 Codeg",
            settings: "設定…",
            hide: "隱藏 Codeg",
            hide_others: "隱藏其他",
            quit: "結束 Codeg",
            file: "檔案",
            close: "關閉",
            edit: "編輯",
            undo: "還原",
            redo: "重做",
            cut: "剪下",
            copy: "拷貝",
            paste: "貼上",
            select_all: "全選",
            view: "顯示方式",
            fullscreen: "切換全螢幕",
            window: "視窗",
            open_local_workspace: "開啟本機工作區",
            minimize: "最小化",
            zoom: "縮放",
            close_window: "關閉視窗",
            help: "輔助說明",
            documentation: "Codeg 文件",
        },
        AppLocale::En
        | AppLocale::Ja
        | AppLocale::Ko
        | AppLocale::Es
        | AppLocale::De
        | AppLocale::Fr
        | AppLocale::Pt
        | AppLocale::Ar => MenuLabels {
            about: "About Codeg",
            settings: "Settings…",
            hide: "Hide Codeg",
            hide_others: "Hide Others",
            quit: "Quit Codeg",
            file: "File",
            close: "Close",
            edit: "Edit",
            undo: "Undo",
            redo: "Redo",
            cut: "Cut",
            copy: "Copy",
            paste: "Paste",
            select_all: "Select All",
            view: "View",
            fullscreen: "Toggle Full Screen",
            window: "Window",
            open_local_workspace: "Open Local Workspace",
            minimize: "Minimize",
            zoom: "Zoom",
            close_window: "Close Window",
            help: "Help",
            documentation: "Codeg Documentation",
        },
    }
}

struct AppliedLocale(Mutex<Option<AppLocale>>);

impl AppliedLocale {
    fn current(&self) -> Option<AppLocale> {
        *self.0.lock().unwrap()
    }

    fn apply(
        &self,
        locale: AppLocale,
        update: impl FnOnce(&MenuLabels) -> tauri::Result<()>,
    ) -> tauri::Result<()> {
        if self.current() == Some(locale) {
            return Ok(());
        }
        // A failed update may have already changed some titles. Keep the
        // cache empty until every title is synchronized.
        *self.0.lock().unwrap() = None;
        update(&menu_labels_for(locale))?;
        *self.0.lock().unwrap() = Some(locale);
        Ok(())
    }
}

struct AppMenuHandles {
    locale: AppliedLocale,
    file: Submenu<Wry>,
    edit: Submenu<Wry>,
    view: Submenu<Wry>,
    window: Submenu<Wry>,
    help: Submenu<Wry>,
    about: PredefinedMenuItem<Wry>,
    settings: MenuItem<Wry>,
    hide: PredefinedMenuItem<Wry>,
    hide_others: PredefinedMenuItem<Wry>,
    quit: PredefinedMenuItem<Wry>,
    close: MenuItem<Wry>,
    undo: PredefinedMenuItem<Wry>,
    redo: PredefinedMenuItem<Wry>,
    cut: PredefinedMenuItem<Wry>,
    copy: PredefinedMenuItem<Wry>,
    paste: PredefinedMenuItem<Wry>,
    select_all: PredefinedMenuItem<Wry>,
    fullscreen: PredefinedMenuItem<Wry>,
    open_local_workspace: MenuItem<Wry>,
    minimize: PredefinedMenuItem<Wry>,
    zoom: PredefinedMenuItem<Wry>,
    close_window: MenuItem<Wry>,
    documentation: MenuItem<Wry>,
}

impl AppMenuHandles {
    fn set_labels(&self, labels: &MenuLabels) -> tauri::Result<()> {
        self.about.set_text(labels.about)?;
        self.settings.set_text(labels.settings)?;
        self.hide.set_text(labels.hide)?;
        self.hide_others.set_text(labels.hide_others)?;
        self.quit.set_text(labels.quit)?;
        self.file.set_text(labels.file)?;
        self.close.set_text(labels.close)?;
        self.edit.set_text(labels.edit)?;
        self.undo.set_text(labels.undo)?;
        self.redo.set_text(labels.redo)?;
        self.cut.set_text(labels.cut)?;
        self.copy.set_text(labels.copy)?;
        self.paste.set_text(labels.paste)?;
        self.select_all.set_text(labels.select_all)?;
        self.view.set_text(labels.view)?;
        self.fullscreen.set_text(labels.fullscreen)?;
        self.window.set_text(labels.window)?;
        self.open_local_workspace
            .set_text(labels.open_local_workspace)?;
        self.minimize.set_text(labels.minimize)?;
        self.zoom.set_text(labels.zoom)?;
        self.close_window.set_text(labels.close_window)?;
        self.help.set_text(labels.help)?;
        self.documentation.set_text(labels.documentation)
    }
}

fn about_metadata(version: &str) -> AboutMetadata<'static> {
    AboutMetadata {
        name: Some(APP_NAME.to_string()),
        version: Some(version.to_string()),
        credits: Some(format!(
            "Private macOS build (manual updates)\nBased on upstream Codeg v{version}"
        )),
        ..Default::default()
    }
}

fn accelerator_for(id: &str) -> Option<&'static str> {
    // Workspace shortcuts are configurable. The native Close fallback is
    // the only custom item with a fixed accelerator.
    (id == CLOSE_ID).then_some("CmdOrCtrl+W")
}

fn custom_item(app: &AppHandle, id: &str, title: &str) -> tauri::Result<MenuItem<Wry>> {
    MenuItem::with_id(app, id, title, true, accelerator_for(id))
}

pub fn build(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let labels = menu_labels_for(AppLocale::En);
    let bundle = &app.config().bundle;
    let metadata = AboutMetadata {
        copyright: bundle.copyright.clone(),
        authors: bundle.publisher.clone().map(|p| vec![p]),
        ..about_metadata(&app.package_info().version.to_string())
    };
    let about = PredefinedMenuItem::about(app, Some(labels.about), Some(metadata))?;
    let settings = custom_item(app, SETTINGS_ID, labels.settings)?;
    let hide = PredefinedMenuItem::hide(app, Some(labels.hide))?;
    let hide_others = PredefinedMenuItem::hide_others(app, Some(labels.hide_others))?;
    let quit = PredefinedMenuItem::quit(app, Some(labels.quit))?;
    let codeg = Submenu::with_items(
        app,
        APP_NAME,
        true,
        &[
            &about,
            &PredefinedMenuItem::separator(app)?,
            &settings,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &hide,
            &hide_others,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;
    let close = custom_item(app, CLOSE_ID, labels.close)?;
    let file = Submenu::with_items(app, labels.file, true, &[&close])?;
    let undo = PredefinedMenuItem::undo(app, Some(labels.undo))?;
    let redo = PredefinedMenuItem::redo(app, Some(labels.redo))?;
    let cut = PredefinedMenuItem::cut(app, Some(labels.cut))?;
    let copy = PredefinedMenuItem::copy(app, Some(labels.copy))?;
    let paste = PredefinedMenuItem::paste(app, Some(labels.paste))?;
    let select_all = PredefinedMenuItem::select_all(app, Some(labels.select_all))?;
    let edit = Submenu::with_items(
        app,
        labels.edit,
        true,
        &[
            &undo,
            &redo,
            &PredefinedMenuItem::separator(app)?,
            &cut,
            &copy,
            &paste,
            &select_all,
        ],
    )?;
    let fullscreen = PredefinedMenuItem::fullscreen(app, Some(labels.fullscreen))?;
    let view = Submenu::with_items(app, labels.view, true, &[&fullscreen])?;
    let open_local_workspace =
        custom_item(app, OPEN_LOCAL_WORKSPACE_ID, labels.open_local_workspace)?;
    let minimize = PredefinedMenuItem::minimize(app, Some(labels.minimize))?;
    let zoom = PredefinedMenuItem::maximize(app, Some(labels.zoom))?;
    let close_window = custom_item(app, CLOSE_WINDOW_ID, labels.close_window)?;
    let window = Submenu::with_id_and_items(
        app,
        WINDOW_SUBMENU_ID,
        labels.window,
        true,
        &[
            &open_local_workspace,
            &PredefinedMenuItem::separator(app)?,
            &minimize,
            &zoom,
            &PredefinedMenuItem::separator(app)?,
            &close_window,
        ],
    )?;
    let documentation = custom_item(app, DOCUMENTATION_ID, labels.documentation)?;
    let help =
        Submenu::with_id_and_items(app, HELP_SUBMENU_ID, labels.help, true, &[&documentation])?;
    let menu = Menu::with_items(app, &[&codeg, &file, &edit, &view, &window, &help])?;
    app.manage(AppMenuHandles {
        locale: AppliedLocale(Mutex::new(Some(AppLocale::En))),
        file,
        edit,
        view,
        window,
        help,
        about,
        settings,
        hide,
        hide_others,
        quit,
        close,
        undo,
        redo,
        cut,
        copy,
        paste,
        select_all,
        fullscreen,
        open_local_workspace,
        minimize,
        zoom,
        close_window,
        documentation,
    });
    Ok(menu)
}

pub fn apply_locale(app: &AppHandle, locale: AppLocale) -> tauri::Result<()> {
    let handle = app.clone();
    let (tx, rx) = std::sync::mpsc::channel();
    // Tauri runs the callback inline when already on the main thread.
    app.run_on_main_thread(move || {
        let menu = handle.state::<AppMenuHandles>();
        let _ = tx.send(menu.locale.apply(locale, |labels| menu.set_labels(labels)));
    })?;
    rx.recv()
        .map_err(|_| tauri::Error::FailedToReceiveMessage)?
}

/// Act on one of this menu's items; `false` for any other id. Menu events
/// are delivered on the main thread.
pub fn handle_event(app: &AppHandle, id: &str) -> bool {
    match id {
        OPEN_LOCAL_WORKSPACE_ID => crate::commands::windows::show_main_window(app),
        CLOSE_ID => close_shortcut(app),
        CLOSE_WINDOW_ID => {
            if let Some(window) = key_window() {
                window.performClose(None);
            }
        }
        SETTINGS_ID => open_settings(app),
        DOCUMENTATION_ID => {
            if let Err(err) = app.opener().open_url(DOCUMENTATION_URL, None::<&str>) {
                tracing::warn!("[menu] Could not open Codeg documentation: {err}");
            }
        }
        _ => return false,
    }
    true
}

fn key_window() -> Option<Retained<NSWindow>> {
    NSApplication::sharedApplication(MainThreadMarker::new()?).keyWindow()
}

fn workspace_for_key_window(app: &AppHandle, key: &NSWindow) -> Option<WebviewWindow> {
    let key_ptr = key as *const NSWindow as *mut c_void;
    app.webview_windows().into_values().find(|window| {
        is_workspace_window(window.label()) && window.ns_window().is_ok_and(|ptr| ptr == key_ptr)
    })
}

fn settings_workspace(key_label: Option<&str>) -> WorkspaceWindow {
    key_label
        .and_then(WorkspaceWindow::from_label)
        .unwrap_or(WorkspaceWindow::Local)
}

fn open_settings(app: &AppHandle) {
    let workspace = key_window().and_then(|key| workspace_for_key_window(app, &key));
    let owner = settings_workspace(workspace.as_ref().map(WebviewWindow::label));
    let (locale, remote_connection_id) = match owner {
        WorkspaceWindow::Local => (app.state::<AppMenuHandles>().locale.current(), None),
        WorkspaceWindow::Remote { connection_id } => (None, Some(connection_id)),
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(err) = crate::commands::windows::open_settings_window_for(
            app,
            owner.label(),
            locale,
            remote_connection_id,
            None,
            None,
        )
        .await
        {
            tracing::warn!("[menu] Could not open Settings: {err}");
        }
    });
}

fn close_shortcut(app: &AppHandle) {
    let Some(key) = key_window() else {
        return;
    };
    let Some(window) = workspace_for_key_window(app, &key) else {
        // Not a workspace: what the predefined "Close Window" did. Also the
        // path for windows tauri does not know about, such as an inspector.
        key.performClose(None);
        return;
    };
    let payload = CloseShortcutPayload {
        window: window.label().to_string(),
        surface_tab_id: focused_surface(&key),
    };
    if let Err(err) = window.emit_to(window.label(), CLOSE_SHORTCUT_EVENT, payload) {
        tracing::warn!("[menu] ⌘W could not reach {}: {err}", window.label());
    }
}

/// `main`, and the `remote-workspace-*` windows that load the same workspace.
fn is_workspace_window(label: &str) -> bool {
    label == "main" || label.starts_with("remote-workspace-")
}

#[cfg(feature = "browser-child")]
fn focused_surface(window: &NSWindow) -> Option<String> {
    crate::browser::surface_child::tab_with_keyboard_focus(window)
}

#[cfg(not(feature = "browser-child"))]
fn focused_surface(_window: &NSWindow) -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    const CUSTOM_IDS: [&str; 5] = [
        CLOSE_ID,
        CLOSE_WINDOW_ID,
        OPEN_LOCAL_WORKSPACE_ID,
        SETTINGS_ID,
        DOCUMENTATION_ID,
    ];

    fn labels_in_menu_order(locale: AppLocale) -> String {
        let labels = menu_labels_for(locale);
        [
            labels.about,
            labels.settings,
            labels.hide,
            labels.hide_others,
            labels.quit,
            labels.file,
            labels.close,
            labels.edit,
            labels.undo,
            labels.redo,
            labels.cut,
            labels.copy,
            labels.paste,
            labels.select_all,
            labels.view,
            labels.fullscreen,
            labels.window,
            labels.open_local_workspace,
            labels.minimize,
            labels.zoom,
            labels.close_window,
            labels.help,
            labels.documentation,
        ]
        .join("|")
    }

    #[test]
    fn m01_english_menu_labels() {
        assert_eq!(
            labels_in_menu_order(AppLocale::En),
            concat!(
                "About Codeg|Settings…|Hide Codeg|Hide Others|Quit Codeg|",
                "File|Close|Edit|Undo|Redo|Cut|Copy|Paste|Select All|View|Toggle Full Screen|",
                "Window|Open Local Workspace|Minimize|Zoom|Close Window|Help|Codeg Documentation",
            )
        );
    }

    #[test]
    fn m02_simplified_chinese_menu_labels() {
        assert_eq!(
            labels_in_menu_order(AppLocale::ZhCn),
            concat!(
                "关于 Codeg|设置…|隐藏 Codeg|隐藏其他|退出 Codeg|",
                "文件|关闭|编辑|撤销|重做|剪切|复制|粘贴|全选|显示|切换全屏|",
                "窗口|打开本地工作区|最小化|缩放|关闭窗口|帮助|Codeg 文档",
            )
        );
    }

    #[test]
    fn m03_traditional_chinese_menu_labels() {
        assert_eq!(
            labels_in_menu_order(AppLocale::ZhTw),
            concat!(
                "關於 Codeg|設定…|隱藏 Codeg|隱藏其他|結束 Codeg|",
                "檔案|關閉|編輯|還原|重做|剪下|拷貝|貼上|全選|顯示方式|切換全螢幕|",
                "視窗|開啟本機工作區|最小化|縮放|關閉視窗|輔助說明|Codeg 文件",
            )
        );
    }

    #[test]
    fn m04_other_locales_use_the_complete_english_menu() {
        let english = menu_labels_for(AppLocale::En);
        for locale in [
            AppLocale::Ja,
            AppLocale::Ko,
            AppLocale::Es,
            AppLocale::De,
            AppLocale::Fr,
            AppLocale::Pt,
            AppLocale::Ar,
        ] {
            assert_eq!(menu_labels_for(locale), english, "{locale:?}");
        }
    }

    #[test]
    fn m05_workspace_classification_and_settings_owner() {
        assert!(is_workspace_window("main"));
        assert!(is_workspace_window("remote-workspace-3"));
        for label in ["settings", "remote-settings-3", "commit-1", "pet"] {
            assert!(!is_workspace_window(label));
            assert_eq!(settings_workspace(Some(label)), WorkspaceWindow::Local);
        }
        assert_eq!(settings_workspace(Some("main")), WorkspaceWindow::Local);
        assert_eq!(settings_workspace(None), WorkspaceWindow::Local);
        assert_eq!(
            settings_workspace(Some("remote-workspace-invalid")),
            WorkspaceWindow::Local
        );
        assert_eq!(
            settings_workspace(Some("remote-workspace-3")),
            WorkspaceWindow::Remote { connection_id: 3 }
        );
    }

    #[test]
    fn m06_custom_and_system_menu_ids_are_unique_and_stable() {
        assert_eq!(
            CUSTOM_IDS,
            [
                "app-menu:close",
                "app-menu:close-window",
                "app-menu:open-local-workspace",
                "app-menu:settings",
                "app-menu:documentation",
            ]
        );
        assert_eq!(WINDOW_SUBMENU_ID, "__tauri_window_menu__");
        assert_eq!(HELP_SUBMENU_ID, "__tauri_help_menu__");
        let ids: HashSet<_> = CUSTOM_IDS
            .into_iter()
            .chain([WINDOW_SUBMENU_ID, HELP_SUBMENU_ID])
            .collect();
        assert_eq!(ids.len(), CUSTOM_IDS.len() + 2);
        assert_eq!(CLOSE_SHORTCUT_EVENT, "app://close-shortcut");
    }

    #[test]
    fn m07_only_close_owns_a_custom_accelerator() {
        let accelerators: Vec<_> = CUSTOM_IDS
            .into_iter()
            .filter_map(|id| accelerator_for(id).map(|accelerator| (id, accelerator)))
            .collect();
        assert_eq!(accelerators, [(CLOSE_ID, "CmdOrCtrl+W")]);
    }

    #[test]
    fn m08_successful_locale_updates_are_deduplicated() {
        let state = AppliedLocale(Mutex::new(Some(AppLocale::En)));
        state
            .apply(AppLocale::En, |_| panic!("English is already applied"))
            .unwrap();
        state
            .apply(AppLocale::ZhCn, |labels| {
                assert_eq!(labels.settings, "设置…");
                assert_eq!(
                    *state.0.try_lock().expect("locale lock must be released"),
                    None
                );
                Ok(())
            })
            .unwrap();
        state
            .apply(AppLocale::ZhCn, |_| panic!("Chinese is already applied"))
            .unwrap();
        state
            .apply(AppLocale::En, |labels| {
                assert_eq!(labels.settings, "Settings…");
                Ok(())
            })
            .unwrap();
        assert_eq!(state.current(), Some(AppLocale::En));
    }

    #[test]
    fn m09_failed_locale_update_can_be_retried_or_restored() {
        let state = AppliedLocale(Mutex::new(Some(AppLocale::En)));
        let fail = |_: &MenuLabels| Err(tauri::Error::FailedToReceiveMessage);
        assert!(state.apply(AppLocale::ZhTw, fail).is_err());
        assert_eq!(state.current(), None);
        state
            .apply(AppLocale::ZhTw, |labels| {
                assert_eq!(labels.settings, "設定…");
                Ok(())
            })
            .unwrap();
        assert_eq!(state.current(), Some(AppLocale::ZhTw));

        assert!(state
            .apply(AppLocale::En, |_| Err(tauri::Error::FailedToReceiveMessage))
            .is_err());
        let mut restored = false;
        state
            .apply(AppLocale::ZhTw, |_| {
                restored = true;
                Ok(())
            })
            .unwrap();
        assert!(restored);
    }

    #[test]
    fn m10_app_menu_receives_locale_without_a_tray_or_after_a_tray_error() {
        for tray_result in [Ok(()), Err(tauri::Error::FailedToReceiveMessage)] {
            let tray_failed = tray_result.is_err();
            let state = AppliedLocale(Mutex::new(Some(AppLocale::En)));
            let result = crate::commands::windows::refresh_native_menu_locale(
                "main",
                || tray_result,
                || {
                    state.apply(AppLocale::ZhCn, |labels| {
                        assert_eq!(labels.file, "文件");
                        Ok(())
                    })
                },
            );
            assert_eq!(result.is_err(), tray_failed);
            assert_eq!(state.current(), Some(AppLocale::ZhCn));
        }
    }

    #[test]
    fn m11_about_reports_the_upstream_version_and_private_update_policy() {
        let version = env!("CARGO_PKG_VERSION");
        let metadata = about_metadata(version);
        assert_eq!(metadata.name.as_deref(), Some("Codeg"));
        assert_eq!(metadata.version.as_deref(), Some(version));
        assert_eq!(metadata.short_version, None);
        assert_eq!(
            metadata.credits.unwrap(),
            format!("Private macOS build (manual updates)\nBased on upstream Codeg v{version}")
        );
        assert!(crate::update::MANUAL_ONLY_DESKTOP);
    }
}
