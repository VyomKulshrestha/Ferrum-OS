//! The bytes the exchange key signs (design 2.5, 3, 8.2): client order ids,
//! the four payloads in their fixed parameter order, the Ed25519 signature
//! with its self-check, and the final signed request line.
//!
//! Every value comes from the kernel's own integers and fixed strings, never
//! from bytes the agent supplied. Names are `[A-Za-z]+` and values
//! `[A-Za-z0-9._-]+`, so nothing needs percent-encoding before signing.

use alloc::string::String;

use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use gate_core::b64::{encode_std, pct_b64};
use gate_core::hex::encode_hex_lower;
use gate_core::json::push_u64;
use sha2::{Digest, Sha256};

use crate::abi::{Side, Tif};
use crate::num::{push_fixed, Symbol};
use crate::reason::Reason;

/// `recvWindow` the kernel sets (design 3.1).
pub const RECV_WINDOW_MS: u64 = 5_000;
/// Prefix of kernel-issued client order ids (design 2.5).
pub const CID_PREFIX: &str = "ogk-";
/// Last client order id sequence number of a boot.
pub const CID_SEQ_MAX: u64 = 999_999;
/// DER prefix of an Ed25519 SubjectPublicKeyInfo (RFC 8410).
pub const SPKI_PREFIX: [u8; 12] = [
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];

/// HTTP method of a signed request (`OrderOut.method`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Method {
    Post = 1,
    Delete = 2,
    Get = 3,
}

impl Method {
    /// Name as on the wire and in `[ORDER-SIGNED]` lines.
    pub fn name(self) -> &'static str {
        match self {
            Method::Post => "POST",
            Method::Delete => "DELETE",
            Method::Get => "GET",
        }
    }
}

/// Path of a signed request (`OrderOut.path`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Path {
    Order = 1,
    OpenOrders = 2,
    Account = 3,
}

impl Path {
    /// Full path.
    pub fn name(self) -> &'static str {
        match self {
            Path::Order => "/api/v3/order",
            Path::OpenOrders => "/api/v3/openOrders",
            Path::Account => "/api/v3/account",
        }
    }
}

/// SHA-256.
pub fn sha256(bytes: &[u8]) -> [u8; 32] {
    let d = Sha256::digest(bytes);
    let mut h = [0u8; 32];
    h.copy_from_slice(&d);
    h
}

/// `boot_key_id = SHA-256(32-byte public key)` (design 8.2).
pub fn boot_key_id(pub_key: &[u8; 32]) -> [u8; 32] {
    sha256(pub_key)
}

/// Standard base64 of the 44-byte SPKI DER of `pub_key` (60 characters).
pub fn spki_b64(pub_key: &[u8; 32]) -> String {
    let mut der = alloc::vec::Vec::with_capacity(44);
    der.extend_from_slice(&SPKI_PREFIX);
    der.extend_from_slice(pub_key);
    encode_std(&der)
}

/// `ogk-<first 8 hex of boot_key_id>-<seq, 6 digits>` (design 2.5).
/// `None` for seq 0 or above 999,999.
pub fn client_order_id(boot_key_id: &[u8; 32], seq: u64) -> Option<String> {
    if seq == 0 || seq > CID_SEQ_MAX {
        return None;
    }
    let mut s = String::from(CID_PREFIX);
    s.push_str(&encode_hex_lower(boot_key_id.get(..4)?));
    s.push('-');
    let mut digits = [b'0'; 6];
    let mut v = seq;
    for slot in digits.iter_mut().rev() {
        *slot = b'0'.checked_add(u8::try_from(v % 10).ok()?)?;
        v /= 10;
    }
    for d in digits {
        s.push(char::from(d));
    }
    Some(s)
}

fn name_ok(n: &str) -> bool {
    !n.is_empty() && n.bytes().all(|c| c.is_ascii_alphabetic())
}

fn value_ok(v: &str) -> bool {
    !v.is_empty()
        && v.bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'.' || c == b'_' || c == b'-')
}

/// A query string built pair by pair: `name=value` joined by `&`, in the
/// order pushed. A name outside `[A-Za-z]+` or a value outside
/// `[A-Za-z0-9._-]+` poisons the builder and `finish` returns `None`.
#[derive(Clone, Debug, Default)]
pub struct Query {
    s: String,
    bad: bool,
}

impl Query {
    /// An empty query.
    pub fn new() -> Query {
        Query::default()
    }

    /// Append `name=value`.
    pub fn push(&mut self, name: &str, value: &str) -> &mut Query {
        if !name_ok(name) || !value_ok(value) {
            self.bad = true;
        }
        if !self.s.is_empty() {
            self.s.push('&');
        }
        self.s.push_str(name);
        self.s.push('=');
        self.s.push_str(value);
        self
    }

    /// Append `name=<decimal u64>`.
    pub fn push_u64(&mut self, name: &str, v: u64) -> &mut Query {
        let mut t = String::new();
        push_u64(v, &mut t);
        self.push(name, &t)
    }

    /// Append `name=<fmt_fixed(v, d)>`.
    pub fn push_fixed(&mut self, name: &str, v: u64, d: u8) -> &mut Query {
        let mut t = String::new();
        if push_fixed(v, d, &mut t).is_none() {
            self.bad = true;
        }
        self.push(name, &t)
    }

    /// The finished string, or `None` if any part was outside the alphabets.
    pub fn finish(&self) -> Option<String> {
        (!self.bad).then(|| self.s.clone())
    }
}

/// New order (design 3.2): `symbol, side, type=LIMIT, timeInForce,
/// quantity, price, newClientOrderId, newOrderRespType=RESULT,
/// selfTradePreventionMode=EXPIRE_BOTH, recvWindow=5000, timestamp`.
/// `None` if the symbol has no filters or a value is outside the alphabet.
pub fn new_order_payload(
    symbol: Symbol,
    side: Side,
    tif: Tif,
    quantity: u64,
    price: u64,
    cid: &str,
    timestamp_ms: u64,
) -> Option<String> {
    let f = symbol.filters()?;
    Query::new()
        .push("symbol", symbol.name())
        .push("side", side.name())
        .push("type", "LIMIT")
        .push("timeInForce", tif.name())
        .push_fixed("quantity", quantity, f.qd)
        .push_fixed("price", price, f.pd)
        .push("newClientOrderId", cid)
        .push("newOrderRespType", "RESULT")
        .push("selfTradePreventionMode", "EXPIRE_BOTH")
        .push_u64("recvWindow", RECV_WINDOW_MS)
        .push_u64("timestamp", timestamp_ms)
        .finish()
}

/// Cancel (design 3.2): `symbol, origClientOrderId, recvWindow, timestamp`.
pub fn cancel_payload(symbol: Symbol, cid: &str, timestamp_ms: u64) -> Option<String> {
    Query::new()
        .push("symbol", symbol.name())
        .push("origClientOrderId", cid)
        .push_u64("recvWindow", RECV_WINDOW_MS)
        .push_u64("timestamp", timestamp_ms)
        .finish()
}

/// Cancel-all, kill path only (design 3.2): `symbol, recvWindow, timestamp`.
pub fn cancel_all_payload(symbol: Symbol, timestamp_ms: u64) -> Option<String> {
    Query::new()
        .push("symbol", symbol.name())
        .push_u64("recvWindow", RECV_WINDOW_MS)
        .push_u64("timestamp", timestamp_ms)
        .finish()
}

/// Account check, operator only (design 3.2): `omitZeroBalances=true,
/// recvWindow, timestamp`.
pub fn account_payload(timestamp_ms: u64) -> Option<String> {
    Query::new()
        .push("omitZeroBalances", "true")
        .push_u64("recvWindow", RECV_WINDOW_MS)
        .push_u64("timestamp", timestamp_ms)
        .finish()
}

/// A signed request and the hashes the record holds.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Signed {
    /// The payload (signed bytes).
    pub payload: String,
    /// Ed25519 signature over the payload.
    pub signature: [u8; 64],
    /// Standard base64 of the signature, 88 characters (`signature_b64`).
    pub signature_b64: String,
    /// `payload + "&signature=" + pct_b64(signature_b64)`.
    pub signed_request: String,
    /// SHA-256 of the payload.
    pub action_sha256: [u8; 32],
    /// SHA-256 of the signed request.
    pub query_sha256: [u8; 32],
}

/// Sign `payload` with `secret` (Ed25519, no prehash, design 3.3), verify
/// the signature with `verify_strict` against `pub_key`, and build the
/// signed request. Any failure, including a public key that is not the
/// secret's, is INTERNAL_ERROR and nothing is returned.
pub fn sign(secret: &[u8; 32], pub_key: &[u8; 32], payload: &str) -> Result<Signed, Reason> {
    let key = SigningKey::from_bytes(secret);
    let sig: Signature = key.sign(payload.as_bytes());
    drop(key);
    let vk = VerifyingKey::from_bytes(pub_key).map_err(|_| Reason::InternalError)?;
    vk.verify_strict(payload.as_bytes(), &sig)
        .map_err(|_| Reason::InternalError)?;
    let signature = sig.to_bytes();
    let signature_b64 = encode_std(&signature);
    let mut signed_request = String::with_capacity(payload.len().saturating_add(140));
    signed_request.push_str(payload);
    signed_request.push_str("&signature=");
    signed_request.push_str(&pct_b64(&signature_b64));
    Ok(Signed {
        action_sha256: sha256(payload.as_bytes()),
        query_sha256: sha256(signed_request.as_bytes()),
        payload: String::from(payload),
        signature,
        signature_b64,
        signed_request,
    })
}

/// The public key of `secret` (for the boot line and tests).
pub fn public_key(secret: &[u8; 32]) -> [u8; 32] {
    SigningKey::from_bytes(secret).verifying_key().to_bytes()
}

/// `[ORDER-SIGNED] seq=<n> method=<M> path=<p> query=<signed request>`
/// (design 6.5), without the line end.
pub fn signed_line(record_seq: u64, method: Method, path: Path, signed_request: &str) -> String {
    let mut s = String::from(crate::SIGNED_PREFIX);
    s.push_str("seq=");
    push_u64(record_seq, &mut s);
    s.push_str(" method=");
    s.push_str(method.name());
    s.push_str(" path=");
    s.push_str(path.name());
    s.push_str(" query=");
    s.push_str(signed_request);
    s
}
