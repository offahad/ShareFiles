//! In-memory room registry. Nothing here ever holds file data.

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::Argon2;
use rand::rngs::OsRng;
use rand::{Rng, RngCore};
use tokio::sync::mpsc::UnboundedSender;

pub const MAX_RECEIVERS: usize = 5;
pub const MAX_PASSWORD_ATTEMPTS: u32 = 10;
/// Rooms one IP may create per window.
const ROOMS_PER_IP: u32 = 10;
const CREATE_WINDOW: Duration = Duration::from_secs(60 * 60);

/// Outgoing channel to one WebSocket connection (already-serialized JSON text).
pub type Tx = UnboundedSender<String>;

#[derive(Clone)]
pub struct PeerHandle {
    pub id: String,
    pub tx: Tx,
}

pub struct Room {
    pub password_hash: String,
    pub attempts: u32,
    pub expires_at: Instant,
    pub sender: Option<PeerHandle>,
    pub receivers: Vec<PeerHandle>,
}

#[derive(Default)]
struct Inner {
    rooms: HashMap<String, Room>,
    create_counts: HashMap<IpAddr, (u32, Instant)>,
    next_peer: u64,
}

#[derive(Clone, Default)]
pub struct AppState {
    inner: Arc<Mutex<Inner>>,
}

/// Result of creating a room. The plaintext password is returned exactly once.
pub struct NewRoom {
    pub room_id: String,
    pub password: String,
    pub expires_in: u64,
}

#[derive(Debug)]
pub enum CreateError {
    RateLimited { retry_after: u64 },
}

impl AppState {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        // A poisoned lock means a panic mid-update; the registry is still usable.
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn create_room(&self, ip: IpAddr, ttl_secs: u64) -> Result<NewRoom, CreateError> {
        let password = format!("{:06}", OsRng.gen_range(0..1_000_000u32));
        let salt = SaltString::generate(&mut OsRng);
        let password_hash = Argon2::default()
            .hash_password(password.as_bytes(), &salt)
            .map(|h| h.to_string())
            .expect("argon2 hashing with default params cannot fail on valid input");

        let mut id_bytes = [0u8; 16];
        OsRng.fill_bytes(&mut id_bytes);
        let room_id: String = id_bytes.iter().map(|b| format!("{b:02x}")).collect();

        let mut g = self.lock();
        let now = Instant::now();

        let entry = g.create_counts.entry(ip).or_insert((0, now));
        if now.duration_since(entry.1) >= CREATE_WINDOW {
            *entry = (0, now);
        }
        if entry.0 >= ROOMS_PER_IP {
            let retry_after = CREATE_WINDOW.saturating_sub(now.duration_since(entry.1)).as_secs();
            return Err(CreateError::RateLimited { retry_after });
        }
        entry.0 += 1;

        g.rooms.insert(
            room_id.clone(),
            Room {
                password_hash,
                attempts: 0,
                expires_at: now + Duration::from_secs(ttl_secs),
                sender: None,
                receivers: Vec::new(),
            },
        );

        Ok(NewRoom { room_id, password, expires_in: ttl_secs })
    }

    /// Returns (exists, sender_online, receiver_count, seconds_left).
    pub fn room_status(&self, room_id: &str) -> Option<(bool, usize, u64)> {
        let g = self.lock();
        let room = g.rooms.get(room_id)?;
        let left = room.expires_at.saturating_duration_since(Instant::now()).as_secs();
        Some((room.sender.is_some(), room.receivers.len(), left))
    }

    pub fn next_peer_id(&self) -> String {
        let mut g = self.lock();
        g.next_peer += 1;
        format!("peer_{}", g.next_peer)
    }

    /// Stored hash for password checks, cloned so argon2 runs outside the lock.
    pub fn password_hash(&self, room_id: &str) -> Option<String> {
        self.lock().rooms.get(room_id).map(|r| r.password_hash.clone())
    }

    pub fn verify_password(hash: &str, candidate: &str) -> bool {
        match PasswordHash::new(hash) {
            Ok(parsed) => Argon2::default().verify_password(candidate.as_bytes(), &parsed).is_ok(),
            Err(_) => false,
        }
    }

    /// Runs `f` with exclusive access to one room. Returns `None` if the room is gone.
    pub fn with_room<R>(&self, room_id: &str, f: impl FnOnce(&mut Room) -> R) -> Option<R> {
        let mut g = self.lock();
        g.rooms.get_mut(room_id).map(f)
    }

    pub fn remove_room(&self, room_id: &str) -> Option<Room> {
        self.lock().rooms.remove(room_id)
    }

    /// Drops expired rooms and returns their live peers so they can be notified.
    pub fn sweep_expired(&self) -> Vec<(String, Room)> {
        let mut g = self.lock();
        let now = Instant::now();
        let expired: Vec<String> = g
            .rooms
            .iter()
            .filter(|(_, r)| r.expires_at <= now)
            .map(|(k, _)| k.clone())
            .collect();
        let mut out = Vec::with_capacity(expired.len());
        for id in expired {
            if let Some(room) = g.rooms.remove(&id) {
                out.push((id, room));
            }
        }
        // Keep the per-IP table from growing without bound.
        g.create_counts.retain(|_, (_, t)| now.duration_since(*t) < CREATE_WINDOW);
        out
    }

    pub fn room_count(&self) -> usize {
        self.lock().rooms.len()
    }
}

