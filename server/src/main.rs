//! Throw signaling server.
//!
//! HTTP:  POST /api/rooms, GET /api/rooms/{id}, GET /api/ice-servers, GET /api/health
//! WS:    /ws  (join + SDP/ICE relay)
//!
//! Stateless with respect to files: it only holds room metadata in memory.

mod config;
mod signaling;
mod state;
mod turn;

use std::net::SocketAddr;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::extract::{ConnectInfo, Path, State, WebSocketUpgrade};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Serialize;
use serde_json::json;
use tracing::{info, warn};

use config::Config;
use state::{AppState, CreateError, MAX_RECEIVERS};

#[derive(Clone)]
struct Ctx {
    state: AppState,
    cfg: Config,
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .init();

    let cfg = Config::from_env();
    let ctx = Ctx { state: AppState::default(), cfg: cfg.clone() };

    // Expiry sweeper: every 30 s, drop rooms past their TTL and notify their peers.
    {
        let state = ctx.state.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(30));
            loop {
                tick.tick().await;
                for (_id, room) in state.sweep_expired() {
                    signaling::notify_closed(&room, "expired");
                }
            }
        });
    }

    let app = Router::new()
        .route("/api/health", get(health))
        .route("/api/rooms", post(create_room))
        .route("/api/rooms/:room_id", get(room_status))
        .route("/api/ice-servers", get(ice_servers))
        .route("/ws", get(ws_upgrade))
        .with_state(ctx);

    let listener = tokio::net::TcpListener::bind(&cfg.bind_addr)
        .await
        .expect("failed to bind BIND_ADDR");
    info!("throw-signaling listening on {}", cfg.bind_addr);
    axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
        .await
        .expect("server error");
}

async fn health() -> Json<serde_json::Value> {
    Json(json!({"status": "ok"}))
}

#[derive(Serialize)]
struct CreateRoomResp {
    room_id: String,
    password: String,
    url: String,
    expires_at: u64,
    max_receivers: usize,
}

async fn create_room(
    State(ctx): State<Ctx>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    // Behind the reverse proxy the real client IP arrives in X-Forwarded-For.
    let ip = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .and_then(|v| v.trim().parse().ok())
        .unwrap_or(addr.ip());

    match ctx.state.create_room(ip, ctx.cfg.room_ttl_secs) {
        Ok(room) => {
            let expires_at = now_unix() + room.expires_in;
            let url = format!("{}/r/{}", ctx.cfg.public_base_url.trim_end_matches('/'), room.room_id);
            (
                StatusCode::CREATED,
                Json(CreateRoomResp {
                    room_id: room.room_id,
                    password: room.password,
                    url,
                    expires_at,
                    max_receivers: MAX_RECEIVERS,
                }),
            )
                .into_response()
        }
        Err(CreateError::RateLimited { retry_after }) => {
            warn!("room creation rate-limited for {ip}");
            (
                StatusCode::TOO_MANY_REQUESTS,
                [("retry-after", retry_after.to_string())],
                Json(json!({"error": "rate_limited", "retry_after": retry_after})),
            )
                .into_response()
        }
    }
}

async fn room_status(State(ctx): State<Ctx>, Path(room_id): Path<String>) -> Response {
    // Deliberately minimal: no password hints, no peer identities.
    match ctx.state.room_status(&room_id) {
        Some((sender_online, receiver_count, secs_left)) => Json(json!({
            "exists": true,
            "expires_at": now_unix() + secs_left,
            "receiver_count": receiver_count,
            "sender_online": sender_online,
        }))
        .into_response(),
        None => Json(json!({"exists": false})).into_response(),
    }
}

async fn ice_servers(State(ctx): State<Ctx>) -> Json<serde_json::Value> {
    let servers = turn::ice_servers(
        &ctx.cfg.turn_urls,
        &ctx.cfg.turn_secret,
        ctx.cfg.turn_cred_ttl_secs,
        now_unix(),
    );
    Json(json!({ "iceServers": servers }))
}

async fn ws_upgrade(
    ws: WebSocketUpgrade,
    State(ctx): State<Ctx>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
) -> Response {
    ws.on_upgrade(move |socket| signaling::handle_socket(socket, ctx.state, addr))
}

fn now_unix() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}
