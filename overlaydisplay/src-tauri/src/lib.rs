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

use crate::protocol::{ClientMessage, FrontendLayer, FrontendSnapshot, TargetInfo};
use crate::server::{run_ws_server, ServerEvent};
use crate::win32::{
    configure_click_through, find_target_placement, hide_overlay, refresh_owner_viewport,
    show_over_target, sync_auto_start, PhysicalRect, TargetPlacement,
};

const DEFAULT_PORT: u16 = 17320;
const OVERLAY_LABEL: &str = "overlay";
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

#[derive(Clone, Debug)]
struct StoredLayer {
    layer_id: String,
    visible: bool,
    target: Option<TargetInfo>,
    css: String,
    nodes: Vec<Value>,
}

#[derive(Default)]
struct SharedState {
    layers: BTreeMap<(u64, String), StoredLayer>,
    frontend_ready: bool,
    last_snapshot: Option<FrontendSnapshot>,
    current_owner: Option<isize>,
    current_rect: Option<PhysicalRect>,
    currently_visible: bool,
}

#[tauri::command]
fn overlay_ready(state: tauri::State<'_, Arc<Mutex<SharedState>>>) -> Option<FrontendSnapshot> {
    let mut guard = state.lock().ok()?;
    guard.frontend_ready = true;
    guard.last_snapshot.clone()
}

fn build_snapshot(layers: &BTreeMap<(u64, String), StoredLayer>) -> (FrontendSnapshot, Option<TargetInfo>) {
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

fn sync_overlay(app: &AppHandle, shared: &Arc<Mutex<SharedState>>, force_find_window: bool) -> bool {
    let (snapshot, target, prev_owner, frontend_ready, snapshot_changed) = {
        let mut guard = match shared.lock() {
            Ok(g) => g,
            Err(_) => return false,
        };
        let (snapshot, target) = build_snapshot(&guard.layers);
        let changed = guard.last_snapshot.as_ref() != Some(&snapshot);
        if changed {
            guard.last_snapshot = Some(snapshot.clone());
        }
        (
            snapshot,
            target,
            guard.current_owner,
            guard.frontend_ready,
            changed,
        )
    };

    if frontend_ready && snapshot_changed {
        let _ = app.emit("overlay:state", &snapshot);
    }

    let has_visible = !snapshot.layers.is_empty();
    let placement: Option<TargetPlacement> = if has_visible {
        if let Some(ref tgt) = target {
            if !force_find_window {
                prev_owner
                    .and_then(|owner| {
                        refresh_owner_viewport(owner, tgt.viewport.as_ref()).map(|vp| {
                            TargetPlacement {
                                owner_hwnd: owner,
                                viewport: vp,
                            }
                        })
                    })
                    .or_else(|| find_target_placement(tgt))
            } else {
                find_target_placement(tgt)
            }
        } else {
            None
        }
    } else {
        None
    };

    let app_handle = app.clone();
    let shared_clone = shared.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(window) = app_handle.get_webview_window(OVERLAY_LABEL) else {
            return;
        };
        let Ok(mut guard) = shared_clone.lock() else {
            return;
        };
        let SharedState {
            current_owner,
            current_rect,
            currently_visible,
            ..
        } = &mut *guard;

        if let Some(place) = placement {
            let _ = show_over_target(&window, place, current_owner, current_rect, currently_visible);
        } else {
            let _ = hide_overlay(&window, current_owner, current_rect, currently_visible);
        }
    });

    has_visible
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
            let window = WebviewWindowBuilder::new(
                app,
                OVERLAY_LABEL,
                WebviewUrl::App("index.html".into()),
            )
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
            .build()?;

            let _ = configure_click_through(&window);

            // Minimal tray icon so the user can see the port and quit cleanly.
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

            // Process WebSocket commands from extensions.
            let app_events = app.handle().clone();
            let shared_events = shared_setup.clone();
            let wake_events = wake_setup.clone();
            tauri::async_runtime::spawn(async move {
                while let Some(event) = rx.recv().await {
                    let mut force_find = false;
                    {
                        let Ok(mut guard) = shared_events.lock() else {
                            continue;
                        };
                        match event {
                            ServerEvent::Message { conn_id, message } => match message {
                                ClientMessage::Render {
                                    layer_id,
                                    visible,
                                    target,
                                    css,
                                    nodes,
                                } => {
                                    let key = (conn_id, layer_id.clone());
                                    let prev_target =
                                        guard.layers.get(&key).and_then(|l| l.target.clone());
                                    if prev_target.as_ref().and_then(|t| t.title.as_ref())
                                        != target.as_ref().and_then(|t| t.title.as_ref())
                                        || prev_target.as_ref().and_then(|t| t.window_rect.as_ref())
                                            != target.as_ref().and_then(|t| t.window_rect.as_ref())
                                        || guard.current_owner.is_none()
                                    {
                                        force_find = true;
                                    }
                                    guard.layers.insert(
                                        key,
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
                                    guard.layers.remove(&(conn_id, layer_id));
                                }
                                ClientMessage::Ping { .. } => {}
                            },
                            ServerEvent::Disconnected { conn_id } => {
                                guard.layers.retain(|(cid, _), _| *cid != conn_id);
                            }
                        }
                    }

                    if sync_overlay(&app_events, &shared_events, force_find) {
                        wake_events.notify_one();
                    }
                }
            });

            // Track Chrome window movement/resize/minimize while overlay is visible; sleep when hidden.
            let app_tracker = app.handle().clone();
            let shared_tracker = shared_setup;
            let wake_tracker = wake_setup;
            tauri::async_runtime::spawn(async move {
                loop {
                    let active = sync_overlay(&app_tracker, &shared_tracker, false);
                    if active {
                        tokio::time::sleep(Duration::from_millis(16)).await;
                    } else {
                        wake_tracker.notified().await;
                    }
                }
            });

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running OverlayDisplay");
}
