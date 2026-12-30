mod protocol;
mod server;
mod win32;

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use tokio::sync::mpsc::unbounded_channel;
use tokio::sync::Notify;

use crate::protocol::{ClientMessage, FrontendLayer, FrontendSnapshot, TargetInfo, ViewportInfo};
use crate::server::{run_ws_server, ServerEvent};
use crate::win32::{
    configure_click_through, find_target_placement, hide_overlay, refresh_owner_viewport,
    show_over_target, sync_auto_start, PhysicalRect, TargetPlacement,
};

const DEFAULT_PORT: u16 = 17320;
const CONFIG_FILE_NAME: &str = "overlaydisplay.json";

fn default_port() -> u16 {
    DEFAULT_PORT
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct AppConfig {
    #[serde(default = "default_port")]
    port: u16,
    #[serde(default)]
    auto_start: bool,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            port: DEFAULT_PORT,
            auto_start: false,
        }
    }
}

fn config_file_path() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()?
        .parent()
        .map(|dir| dir.join(CONFIG_FILE_NAME))
}

fn load_or_create_config() -> AppConfig {
    let Some(path) = config_file_path() else {
        return AppConfig::default();
    };
    if let Ok(content) = fs::read_to_string(&path) {
        if let Ok(mut cfg) = serde_json::from_str::<AppConfig>(&content) {
            if cfg.port < 1024 {
                cfg.port = DEFAULT_PORT;
            }
            return cfg;
        }
        return AppConfig::default();
    }

    let default_cfg = AppConfig::default();
    if let Ok(json) = serde_json::to_string_pretty(&default_cfg) {
        let _ = fs::write(&path, format!("{json}\n"));
    }
    default_cfg
}

fn resolve_port(config_port: u16) -> u16 {
    let args: Vec<String> = std::env::args().collect();
    for i in 0..args.len() {
        if args[i] == "--port" {
            if let Some(p) = args.get(i + 1).and_then(|s| s.parse::<u16>().ok()) {
                return p;
            }
        } else if let Some(rest) = args[i].strip_prefix("--port=") {
            if let Ok(p) = rest.parse::<u16>() {
                return p;
            }
        }
    }
    if let Ok(val) = std::env::var("OVERLAYDISPLAY_PORT") {
        if let Ok(p) = val.parse::<u16>() {
            return p;
        }
    }
    config_port
}

fn window_label(conn_id: u64) -> String {
    format!("overlay-{conn_id}")
}

fn parse_conn_id(label: &str) -> Option<u64> {
    label.strip_prefix("overlay-")?.parse::<u64>().ok()
}

#[derive(Clone, Debug)]
struct StoredLayer {
    layer_id: String,
    visible: bool,
    target: Option<TargetInfo>,
    css: String,
    nodes: Vec<Value>,
}

#[derive(Default)]
struct ConnState {
    layers: BTreeMap<String, StoredLayer>,
    frontend_ready: bool,
    last_snapshot: Option<FrontendSnapshot>,
    current_owner: Option<isize>,
    current_rect: Option<PhysicalRect>,
    currently_visible: bool,
    active_target: Option<TargetInfo>,
}

#[derive(Default)]
struct SharedState {
    conns: BTreeMap<u64, ConnState>,
}

#[tauri::command]
fn overlay_ready(
    label: String,
    state: tauri::State<'_, Arc<Mutex<SharedState>>>,
) -> Option<FrontendSnapshot> {
    let conn_id = parse_conn_id(&label)?;
    let mut guard = state.lock().ok()?;
    let conn = guard.conns.get_mut(&conn_id)?;
    conn.frontend_ready = true;
    conn.last_snapshot.clone()
}

fn build_snapshot(layers: &BTreeMap<String, StoredLayer>) -> (FrontendSnapshot, Option<TargetInfo>) {
    let mut out = Vec::new();
    let mut target: Option<TargetInfo> = None;

    for layer in layers.values() {
        if !layer.visible || layer.nodes.is_empty() {
            continue;
        }
        if target.is_none() {
            target = layer.target.clone();
        }
        out.push(FrontendLayer {
            layer_id: layer.layer_id.clone(),
            css: layer.css.clone(),
            nodes: layer.nodes.clone(),
            viewport: layer.target.as_ref().and_then(|t| t.viewport.clone()),
        });
    }

    (FrontendSnapshot { layers: out }, target)
}

fn ensure_overlay_window(app: &AppHandle, label: &str) -> Option<tauri::WebviewWindow> {
    if let Some(existing) = app.get_webview_window(label) {
        return Some(existing);
    }
    let window = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title("OverlayDisplay")
        .inner_size(1.0, 1.0)
        .decorations(false)
        .focused(false)
        .focusable(false)
        .resizable(false)
        .shadow(false)
        .skip_taskbar(true)
        .transparent(true)
        .visible(false)
        .build()
        .ok()?;
    let _ = configure_click_through(&window);
    Some(window)
}

fn apply_placement_on_main_thread(
    app: &AppHandle,
    shared: &Arc<Mutex<SharedState>>,
    conn_id: u64,
    placement: Option<TargetPlacement>,
) {
    let app_handle = app.clone();
    let shared_clone = shared.clone();
    let label = window_label(conn_id);
    let _ = app.run_on_main_thread(move || {
        let Ok(mut guard) = shared_clone.lock() else {
            return;
        };
        let Some(conn) = guard.conns.get_mut(&conn_id) else {
            if let Some(win) = app_handle.get_webview_window(&label) {
                let _ = win.destroy();
            }
            return;
        };

        if let Some(place) = placement {
            let Some(window) = ensure_overlay_window(&app_handle, &label) else {
                return;
            };
            let _ = show_over_target(
                &window,
                place,
                &mut conn.current_owner,
                &mut conn.current_rect,
                &mut conn.currently_visible,
            );
        } else if let Some(window) = app_handle.get_webview_window(&label) {
            let _ = hide_overlay(
                &window,
                &mut conn.current_owner,
                &mut conn.current_rect,
                &mut conn.currently_visible,
            );
        } else {
            conn.current_owner = None;
            conn.current_rect = None;
            conn.currently_visible = false;
        }
    });
}

fn sync_connection(
    app: &AppHandle,
    shared: &Arc<Mutex<SharedState>>,
    conn_id: u64,
    force_find_window: bool,
) -> bool {
    let (snapshot, target, prev_owner, frontend_ready, snapshot_changed, other_owners) = {
        let mut guard = match shared.lock() {
            Ok(g) => g,
            Err(_) => return false,
        };
        let other_owners: Vec<isize> = guard
            .conns
            .iter()
            .filter(|(&cid, c)| cid != conn_id && c.currently_visible)
            .filter_map(|(_, c)| c.current_owner)
            .collect();

        let Some(conn) = guard.conns.get_mut(&conn_id) else {
            return false;
        };
        let (snapshot, target) = build_snapshot(&conn.layers);
        let changed = conn.last_snapshot.as_ref() != Some(&snapshot);
        if changed {
            conn.last_snapshot = Some(snapshot.clone());
        }
        conn.active_target = target.clone();
        (
            snapshot,
            target,
            conn.current_owner,
            conn.frontend_ready,
            changed,
            other_owners,
        )
    };

    let label = window_label(conn_id);
    if frontend_ready && snapshot_changed {
        let _ = app.emit(&format!("overlay:state:{label}"), &snapshot);
    }

    let has_visible = !snapshot.layers.is_empty();
    let placement = if has_visible {
        if let Some(ref tgt) = target {
            if !force_find_window {
                prev_owner
                    .filter(|o| !other_owners.contains(o))
                    .and_then(|owner| {
                        refresh_owner_viewport(owner, tgt.viewport.as_ref()).map(|vp| {
                            TargetPlacement {
                                owner_hwnd: owner,
                                viewport: vp,
                            }
                        })
                    })
                    .or_else(|| find_target_placement(tgt, &other_owners))
            } else {
                find_target_placement(tgt, &other_owners)
            }
        } else {
            None
        }
    } else {
        None
    };

    apply_placement_on_main_thread(app, shared, conn_id, placement);
    has_visible
}

fn destroy_connection_window(app: &AppHandle, conn_id: u64) {
    let app_handle = app.clone();
    let label = window_label(conn_id);
    let _ = app.run_on_main_thread(move || {
        if let Some(win) = app_handle.get_webview_window(&label) {
            let mut owner = None;
            let mut rect = None;
            let mut vis = true;
            let _ = hide_overlay(&win, &mut owner, &mut rect, &mut vis);
            let _ = win.destroy();
        }
    });
}

// Lightweight geometry poll: only touches the main thread when a tracked browser moves/resizes/minimizes.
fn track_visible_windows(app: &AppHandle, shared: &Arc<Mutex<SharedState>>) -> bool {
    struct TrackItem {
        conn_id: u64,
        owner: Option<isize>,
        prev_rect: Option<PhysicalRect>,
        was_visible: bool,
        target: Option<TargetInfo>,
        viewport: Option<ViewportInfo>,
    }

    let items: Vec<TrackItem> = {
        let Ok(guard) = shared.lock() else {
            return false;
        };
        guard
            .conns
            .iter()
            .filter_map(|(&conn_id, conn)| {
                let has_visible = conn
                    .last_snapshot
                    .as_ref()
                    .map(|s| !s.layers.is_empty())
                    .unwrap_or(false);
                if !has_visible {
                    return None;
                }
                Some(TrackItem {
                    conn_id,
                    owner: conn.current_owner,
                    prev_rect: conn.current_rect,
                    was_visible: conn.currently_visible,
                    viewport: conn.active_target.as_ref().and_then(|t| t.viewport.clone()),
                    target: conn.active_target.clone(),
                })
            })
            .collect()
    };

    if items.is_empty() {
        return false;
    }

    let mut claimed_owners: Vec<isize> = Vec::with_capacity(items.len());
    for item in items {
        let next = if let Some(owner) = item.owner {
            if !claimed_owners.contains(&owner) {
                refresh_owner_viewport(owner, item.viewport.as_ref()).map(|vp| TargetPlacement {
                    owner_hwnd: owner,
                    viewport: vp,
                })
            } else {
                None
            }
        } else {
            None
        }
        .or_else(|| {
            item.target
                .as_ref()
                .and_then(|tgt| find_target_placement(tgt, &claimed_owners))
        });

        if let Some(place) = next {
            claimed_owners.push(place.owner_hwnd);
            if !item.was_visible
                || item.owner != Some(place.owner_hwnd)
                || item.prev_rect != Some(place.viewport)
            {
                apply_placement_on_main_thread(app, shared, item.conn_id, Some(place));
            }
        } else if item.was_visible || item.owner.is_some() {
            apply_placement_on_main_thread(app, shared, item.conn_id, None);
        }
    }

    true
}

pub fn run() {
    let config = load_or_create_config();
    sync_auto_start(config.auto_start);
    let port = resolve_port(config.port);
    let shared = Arc::new(Mutex::new(SharedState::default()));
    let wake_tracker = Arc::new(Notify::new());

    let shared_setup = shared.clone();
    let wake_setup = wake_tracker.clone();

    tauri::Builder::default()
        .manage(shared.clone())
        .invoke_handler(tauri::generate_handler![overlay_ready])
        .setup(move |app| {
            let info = MenuItem::with_id(
                app,
                "info",
                format!("OverlayDisplay (127.0.0.1:{port})"),
                false,
                None::<&str>,
            )?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&info, &quit])?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip(format!("OverlayDisplay — ws://127.0.0.1:{port}"))
                .on_menu_event(|app, event| {
                    if event.id().as_ref() == "quit" {
                        app.exit(0);
                    }
                });
            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            let _tray = tray_builder.build(app)?;

            let (tx, mut rx) = unbounded_channel::<ServerEvent>();
            tauri::async_runtime::spawn(async move {
                if let Err(err) = run_ws_server(port, tx).await {
                    eprintln!("[OverlayDisplay] {err}");
                }
            });

            let app_events = app.handle().clone();
            let shared_events = shared_setup.clone();
            let wake_events = wake_setup.clone();
            tauri::async_runtime::spawn(async move {
                while let Some(event) = rx.recv().await {
                    match event {
                        ServerEvent::Message { conn_id, message } => {
                            let mut force_find = false;
                            {
                                let Ok(mut guard) = shared_events.lock() else {
                                    continue;
                                };
                                let conn = guard.conns.entry(conn_id).or_default();
                                match message {
                                    ClientMessage::Render {
                                        layer_id,
                                        visible,
                                        target,
                                        css,
                                        nodes,
                                    } => {
                                        let prev_target = conn
                                            .layers
                                            .get(&layer_id)
                                            .and_then(|l| l.target.clone());
                                        if prev_target.as_ref().and_then(|t| t.title.as_ref())
                                            != target.as_ref().and_then(|t| t.title.as_ref())
                                            || prev_target
                                                .as_ref()
                                                .and_then(|t| t.window_rect.as_ref())
                                                != target
                                                    .as_ref()
                                                    .and_then(|t| t.window_rect.as_ref())
                                            || conn.current_owner.is_none()
                                        {
                                            force_find = true;
                                        }
                                        conn.layers.insert(
                                            layer_id.clone(),
                                            StoredLayer {
                                                layer_id,
                                                visible,
                                                target,
                                                css,
                                                nodes,
                                            },
                                        );
                                    }
                                    ClientMessage::Clear { layer_id } => {
                                        conn.layers.remove(&layer_id);
                                    }
                                    ClientMessage::Ping { .. } => continue,
                                }
                            }

                            if sync_connection(&app_events, &shared_events, conn_id, force_find) {
                                wake_events.notify_one();
                            }
                        }
                        ServerEvent::Disconnected { conn_id } => {
                            if let Ok(mut guard) = shared_events.lock() {
                                guard.conns.remove(&conn_id);
                            }
                            destroy_connection_window(&app_events, conn_id);
                        }
                    }
                }
            });

            let app_tracker = app.handle().clone();
            let shared_tracker = shared_setup;
            let wake_tracker = wake_setup;
            tauri::async_runtime::spawn(async move {
                loop {
                    let active = track_visible_windows(&app_tracker, &shared_tracker);
                    if active {
                        tokio::time::sleep(Duration::from_millis(16)).await;
                    } else {
                        wake_tracker.notified().await;
                    }
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building OverlayDisplay")
        .run(|_app, event| {
            if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                if code.is_none() {
                    api.prevent_exit();
                }
            }
        });
}
