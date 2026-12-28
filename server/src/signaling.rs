//! WebSocket signaling: join a room, then relay SDP/ICE between sender and receivers.
//! The server routes small JSON signaling messages only; file data flows peer-to-peer.

use std::net::SocketAddr;

use axum::extract::ws::{Message, WebSocket};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::mpsc;

use crate::state::{AppState, PeerHandle, Room, MAX_PASSWORD_ATTEMPTS, MAX_RECEIVERS};

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ClientMsg {
    Join { room_id: String, role: String, password: String },
    Signal { to: String, data: Value },
    Leave,
    Ping,
}

pub async fn handle_socket(socket: WebSocket, state: AppState, _addr: SocketAddr) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();

    // Single writer task: everything destined for this socket goes through `tx`.
    let writer = tokio::spawn(async move {
        while let Some(text) = rx.recv().await {
            if ws_tx.send(Message::Text(text)).await.is_err() {
                break;
            }
        }
        let _ = ws_tx.close().await;
    });

    let peer_id = state.next_peer_id();
    let me = PeerHandle { id: peer_id.clone(), tx: tx.clone() };
    // Where this connection is registered: (room_id, is_sender).
    let mut joined: Option<(String, bool)> = None;

    while let Some(Ok(msg)) = ws_rx.next().await {
        let text = match msg {
            Message::Text(t) => t,
            Message::Close(_) => break,
            _ => continue,
        };
        let parsed: ClientMsg = match serde_json::from_str(&text) {
            Ok(m) => m,
            Err(_) => {
                send(&tx, json!({"type":"error","code":"bad_message"}));
                continue;
            }
        };

        match parsed {
            ClientMsg::Ping => send(&tx, json!({"type":"pong"})),
            ClientMsg::Leave => break,
            ClientMsg::Join { room_id, role, password } => {
                if joined.is_some() {
                    send(&tx, json!({"type":"error","code":"already_joined"}));
                    continue;
                }
                joined = join(&state, &me, &room_id, &role, &password).await;
            }
            ClientMsg::Signal { to, data } => {
                let Some((room_id, _)) = &joined else {
                    send(&tx, json!({"type":"error","code":"not_joined"}));
                    continue;
                };
                let target = state.with_room(room_id, |room| {
                    room.sender
                        .iter()
                        .chain(room.receivers.iter())
                        .find(|p| p.id == to)
                        .cloned()
                });
                match target.flatten() {
                    Some(t) => send(&t.tx, json!({"type":"signal","from":peer_id,"data":data})),
                    None => send(&tx, json!({"type":"error","code":"peer_gone"})),
                }
            }
        }
    }

    if let Some((room_id, is_sender)) = joined {
        leave(&state, &room_id, &me.id, is_sender);
    }
    drop(tx);
    let _ = writer.await;
}

async fn join(
    state: &AppState,
    me: &PeerHandle,
    room_id: &str,
    role: &str,
    password: &str,
) -> Option<(String, bool)> {
    let is_sender = match role {
        "sender" => true,
        "receiver" => false,
        _ => {
            send(&me.tx, json!({"type":"error","code":"bad_role"}));
            return None;
        }
    };

    // Password check (receivers only). Argon2 runs outside the registry lock.
    if !is_sender {
        let Some(hash) = state.password_hash(room_id) else {
            send(&me.tx, json!({"type":"error","code":"room_not_found"}));
            return None;
        };
        if !AppState::verify_password(&hash, password) {
            let left = state.with_room(room_id, |room| {
                room.attempts += 1;
                MAX_PASSWORD_ATTEMPTS.saturating_sub(room.attempts)
            });
            match left {
                Some(0) => {
                    // Too many guesses: destroy the room and tell everyone.
                    if let Some(room) = state.remove_room(room_id) {
                        notify_closed(&room, "too_many_attempts");
                    }
                    send(&me.tx, json!({"type":"room_closed","reason":"too_many_attempts"}));
                }
                Some(n) => send(&me.tx, json!({"type":"error","code":"wrong_password","attempts_left":n})),
                None => send(&me.tx, json!({"type":"error","code":"room_not_found"})),
            }
            return None;
        }
    }

    let outcome = state.with_room(room_id, |room: &mut Room| {
        if is_sender {
            if room.sender.is_some() {
                return Err("sender_exists");
            }
            room.sender = Some(me.clone());
            Ok(room.receivers.iter().map(|r| r.id.clone()).collect::<Vec<_>>())
        } else {
            if room.sender.is_none() {
                return Err("sender_offline");
            }
            if room.receivers.len() >= MAX_RECEIVERS {
                return Err("room_full");
            }
            room.receivers.push(me.clone());
            Ok(vec![])
        }
    });

    match outcome {
        None => {
            send(&me.tx, json!({"type":"error","code":"room_not_found"}));
            None
        }
        Some(Err(code)) => {
            send(&me.tx, json!({"type":"error","code":code}));
            None
        }
        Some(Ok((receivers, sender_id))) => {
            send(&me.tx, json!({
                "type":"joined","peer_id":me.id,"role": role,"room_id":room_id,
                "receivers":receivers,"sender_id":sender_id
            }));
            // Tell the other side about the newcomer.
            let _ = state.with_room(room_id, |room| {
                if is_sender {
                    // Newly-started sender: nothing to announce; receivers will get `peer_joined` when they arrive.
                } else if let Some(s) = &room.sender {
                    send(&s.tx, json!({"type":"peer_joined","peer_id":me.id,"role":"receiver"}));
                }
            });
            Some((room_id.to_string(), is_sender))
        }
    }
}

fn leave(state: &AppState, room_id: &str, peer_id: &str, is_sender: bool) {
    if is_sender {
        // Sender leaving ends the room for everyone.
        if let Some(room) = state.remove_room(room_id) {
            notify_closed(&room, "sender_left");
        }
        return;
    }
    let _ = state.with_room(room_id, |room| {
        room.receivers.retain(|r| r.id != peer_id);
        let msg = json!({"type":"peer_left","peer_id":peer_id}).to_string();
        if let Some(s) = &room.sender {
            let _ = s.tx.send(msg);
        }
    });
}

/// Notify every live connection in a room that it is closed.
pub fn notify_closed(room: &Room, reason: &str) {
    let msg = json!({"type":"room_closed","reason":reason}).to_string();
    if let Some(s) = &room.sender {
        let _ = s.tx.send(msg.clone());
    }
    for r in &room.receivers {
        let _ = r.tx.send(msg.clone());
    }
}

fn send(tx: &mpsc::UnboundedSender<String>, v: Value) {
    let _ = tx.send(v.to_string());
}
