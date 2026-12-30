use std::sync::atomic::{AtomicU64, Ordering};

use futures_util::{SinkExt, StreamExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};
use tokio_tungstenite::{accept_async, tungstenite::Message};

use crate::protocol::{ClientMessage, ServerMessage};

static NEXT_CONN_ID: AtomicU64 = AtomicU64::new(1);

pub enum ServerEvent {
    Connected {
        conn_id: u64,
        outgoing: UnboundedSender<ServerMessage>,
    },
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
    let (out_tx, mut out_rx) = unbounded_channel::<ServerMessage>();

    if tx
        .send(ServerEvent::Connected {
            conn_id,
            outgoing: out_tx.clone(),
        })
        .is_err()
    {
        return;
    }

    let write_task = tauri::async_runtime::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            if let Ok(text) = serde_json::to_string(&msg) {
                if writer.send(Message::Text(text.into())).await.is_err() {
                    break;
                }
            }
        }
    });

    while let Some(Ok(frame)) = reader.next().await {
        match frame {
            Message::Text(text) => match serde_json::from_str::<ClientMessage>(&text) {
                Ok(ClientMessage::Ping { ts }) => {
                    if out_tx.send(ServerMessage::Pong { ts }).is_err() {
                        break;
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
                    let _ = out_tx.send(ServerMessage::Error {
                        message: format!("Invalid message: {err}"),
                    });
                }
            },
            Message::Close(_) => break,
            _ => {}
        }
    }

    write_task.abort();
    let _ = tx.send(ServerEvent::Disconnected { conn_id });
}
