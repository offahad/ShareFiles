//! Runtime configuration, read from environment variables.

use std::env;

#[derive(Clone, Debug)]
pub struct Config {
    /// Address to bind, e.g. `0.0.0.0:8080`.
    pub bind_addr: String,
    /// Public web origin used to build share links, e.g. `https://throw.example`.
    pub public_base_url: String,
    /// STUN/TURN URLs handed to browsers, comma-separated.
    pub turn_urls: Vec<String>,
    /// Shared secret with coturn (`static-auth-secret`). Empty disables TURN credentials.
    pub turn_secret: String,
    /// Lifetime of room (2h by spec) in seconds.
    pub room_ttl_secs: u64,
    /// Lifetime of issued TURN credentials in seconds.
    pub turn_cred_ttl_secs: u64,
}

impl Config {
    pub fn from_env() -> Self {
        let get = |k: &str, d: &str| env::var(k).unwrap_or_else(|_| d.to_string());
        let num = |k: &str, d: u64| env::var(k).ok().and_then(|v| v.parse().ok()).unwrap_or(d);

        Self {
            bind_addr: get("BIND_ADDR", "0.0.0.0:8080"),
            public_base_url: get("PUBLIC_BASE_URL", "http://localhost:5173"),
            turn_urls: get("TURN_URLS", "stun:localhost:3478")
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect(),
            turn_secret: get("TURN_SECRET", ""),
            room_ttl_secs: num("ROOM_TTL_SECS", 2 * 60 * 60),
            turn_cred_ttl_secs: num("TURN_CRED_TTL_SECS", 2 * 60 * 60),
        }
    }
}
