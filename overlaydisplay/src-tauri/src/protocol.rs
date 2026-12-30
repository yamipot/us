use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WindowRect {
    pub left: f64,
    pub top: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ViewportInfo {
    pub width: f64,
    pub height: f64,
    #[serde(default = "default_dpr")]
    pub dpr: f64,
}

fn default_dpr() -> f64 {
    1.0
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TargetInfo {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub window_rect: Option<WindowRect>,
    #[serde(default)]
    pub viewport: Option<ViewportInfo>,
    #[serde(default)]
    pub focused: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ClientMessage {
    Render {
        #[serde(rename = "layerId")]
        layer_id: String,
        #[serde(default = "default_true")]
        visible: bool,
        #[serde(default)]
        target: Option<TargetInfo>,
        #[serde(default)]
        css: String,
        #[serde(default)]
        nodes: Vec<Value>,
    },
    Clear {
        #[serde(rename = "layerId")]
        layer_id: String,
    },
    RegisterControl {
        namespace: String,
        #[serde(default)]
        title: String,
        html: String,
        config: Value,
    },
    UpdateConfig {
        namespace: String,
        config: Value,
    },
    Ping {
        #[serde(default)]
        ts: Option<u64>,
    },
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ServerMessage {
    Pong {
        #[serde(skip_serializing_if = "Option::is_none")]
        ts: Option<u64>,
    },
    ConfigSync {
        namespace: String,
        #[serde(rename = "isController")]
        is_controller: bool,
        config: Value,
    },
    Error {
        message: String,
    },
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FrontendLayer {
    pub layer_id: String,
    pub css: String,
    pub nodes: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub viewport: Option<ViewportInfo>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FrontendSnapshot {
    pub layers: Vec<FrontendLayer>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ControlPanelState {
    pub connected: bool,
    pub namespace: String,
    pub title: String,
    pub html: String,
    pub config: Value,
}
