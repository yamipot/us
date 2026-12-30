use std::sync::atomic::{AtomicU64, Ordering};

use futures_util::{SinkExt, StreamExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc::UnboundedSender;
use tokio_tungstenite::{accept_async, tungstenite::Message};

use crate::protocol::{ClientMessage, ServerMessage};

static NEXT_CONN_ID: AtomicU64 = AtomicU64::new(1);

pub enum ServerEvent {
    Message {
        conn_id: u64,
        message: ClientMessage,
    },
    Disconnected {
        conn_id: u64,
    },
}

pub async fn run_ws_server(port: u16, tx: UnboundedSender<ServerEvent>) -> Result<(), String> {
    let addr = format!("127.0.0.1:{port}");
    let listener = TcpListener::bind(&addr)
        .await
        .map_err(|e| format!("Failed to bind {addr}: {e}"))?;

    loop {
        let (stream, _) = listener
            .accept()
            .await
            .map_err(|e| format!("Accept error: {e}"))?;
        let conn_id = NEXT_CONN_ID.fetch_add(1, Ordering::Relaxed);
        let client_tx = tx.clone();
        tauri::async_runtime::spawn(async move {
            handle_client(conn_id, stream, client_tx).await;
        });
    }
}

async fn handle_client(conn_id: u64, stream: TcpStream, tx: UnboundedSender<ServerEvent>) {
    let Ok(ws) = accept_async(stream).await else {
        return;
    };
    let (mut writer, mut reader) = ws.split();

    while let Some(Ok(frame)) = reader.next().await {
        match frame {
            Message::Text(text) => match serde_json::from_str::<ClientMessage>(&text) {
                Ok(ClientMessage::Ping { ts }) => {
                    if let Ok(reply) = serde_json::to_string(&ServerMessage::Pong { ts }) {
                        if writer.send(Message::Text(reply.into())).await.is_err() {
                            break;
                        }
                    }
                }
                Ok(msg) => {
                    if tx
                        .send(ServerEvent::Message {
                            conn_id,
                            message: msg,
                        })
                        .is_err()
                    {
                        break;
                    }
                }
                Err(err) => {
                    if let Ok(reply) = serde_json::to_string(&ServerMessage::Error {
                        message: format!("Invalid message: {err}"),
                    }) {
                        let _ = writer.send(Message::Text(reply.into())).await;
                    }
                }
            },
            Message::Ping(payload) => {
                if writer.send(Message::Pong(payload)).await.is_err() {
                    break;
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }

    let _ = tx.send(ServerEvent::Disconnected { conn_id });
}
