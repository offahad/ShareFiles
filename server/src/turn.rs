//! Time-limited TURN credentials (coturn `use-auth-secret` / REST API scheme).

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use hmac::{Hmac, Mac};
use serde::Serialize;
use sha1::Sha1;

type HmacSha1 = Hmac<Sha1>;

#[derive(Serialize, Clone, Debug)]
pub struct IceServer {
    pub urls: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential: Option<String>,
}

/// Builds the ICE server list. If no TURN secret is configured, only STUN-style
/// URLs without credentials are returned.
pub fn ice_servers(urls: &[String], secret: &str, ttl_secs: u64, now_unix: u64) -> Vec<IceServer> {
    if secret.is_empty() {
        return vec![IceServer { urls: urls.to_vec(), username: None, credential: None }];
    }
    let expiry = now_unix + ttl_secs;
    let username = format!("{expiry}:throw");
    let mut mac = HmacSha1::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key length");
    mac.update(username.as_bytes());
    let credential = STANDARD.encode(mac.finalize().into_bytes());
    vec![IceServer { urls: urls.to_vec(), username: Some(username), credential: Some(credential) }]
}
