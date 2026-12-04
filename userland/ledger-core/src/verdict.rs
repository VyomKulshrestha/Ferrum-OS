//! Verdict checks 8 to 21 of design 6.2, in their fixed order, reading every
//! field only from the signed bytes.

use ed25519_dalek::{Signature, VerifyingKey};

use crate::json::{self, Kind, Value, VERDICT_LIMITS};
use crate::time::parse_expires_at;
use crate::{AccountId, Reason};

/// A pinned signer: its `kid` and Ed25519 public key (design 6.1).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SignerKey {
    /// The `kid` a verdict must carry at top level.
    pub kid: &'static str,
    /// The raw 32-byte Ed25519 public key.
    pub public_key: [u8; 32],
}

/// `kid` of RelicTek's verdict key.
pub const RELICTEK_KID: &str = "did:web:relicagentarmor.com#sir-ed25519-1";
/// `kid` of the stand-in signer's verdict key.
pub const STANDIN_KID: &str = "did:web:standin.ferrum.invalid#sir-ed25519-1";

/// RelicTek's pinned key (design 6.1): `publicKeyMultibase` of
/// `#sir-ed25519-1` in the DID document with SHA-256
/// `b28943790ceaf5d34ddc6731a624711c2ab08c5844a0067200c3d6a6a51f39a2`,
/// base58btc decoded, prefix `ed01` removed:
/// `c8b6813c4f45ba31935640205173546a6920e5c60cbee37025d10afd58516185`.
pub const RELICTEK_SIGNER: SignerKey = SignerKey {
    kid: RELICTEK_KID,
    public_key: [
        0xc8, 0xb6, 0x81, 0x3c, 0x4f, 0x45, 0xba, 0x31, 0x93, 0x56, 0x40, 0x20, 0x51, 0x73, 0x54,
        0x6a, 0x69, 0x20, 0xe5, 0xc6, 0x0c, 0xbe, 0xe3, 0x70, 0x25, 0xd1, 0x0a, 0xfd, 0x58, 0x51,
        0x61, 0x85,
    ],
};

/// The stand-in signer's pinned key, given its 32 public-key bytes (from
/// `tools/ledger/standin/did.json`; the kernel's `src/ledger/signers.rs`
/// holds them).
pub const fn standin_signer(public_key: [u8; 32]) -> SignerKey {
    SignerKey {
        kid: STANDIN_KID,
        public_key,
    }
}

/// What the kernel knows about the pending payment and the caller, against
/// which a verdict is checked.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Expected<'a> {
    /// The caller's bound subject (design 4.2); `None` always fails check 13.
    pub subject: Option<&'a str>,
    /// The pending entry's `payment_hash`.
    pub payment_hash: &'a [u8; 32],
    /// The pending entry's nonce.
    pub nonce: &'a [u8; 16],
    /// The stored transaction's Amount in drops.
    pub amount_drops: u64,
    /// The stored transaction's Destination.
    pub destination: &'a AccountId,
    /// The stored transaction's LastLedgerSequence.
    pub last_ledger_sequence: u32,
    /// The CMOS clock as Unix seconds, `None` if it could not be read.
    pub rtc_now: Option<u64>,
}

/// What an accepted (allow) verdict said, for logging.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Accepted {
    /// `ledger_bound.max_ledger_index`.
    pub max_ledger_index: u32,
    /// `expires_at` in Unix seconds, fraction dropped.
    pub expires_at: u64,
}

fn is_lower_hex(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
}

fn hex_eq(text: &str, bytes: &[u8]) -> bool {
    text.len() == bytes.len().saturating_mul(2) && crate::encode_hex_lower(bytes) == text
}

fn string_member<'a>(obj: &Value<'a>, key: &str) -> Result<&'a str, Reason> {
    obj.get(key)
        .and_then(|v| v.as_str())
        .ok_or(Reason::VerdictMalformed)
}

/// Whether a pinned key decodes to a curve point that is not of small order
/// (`ed25519-dalek` `is_weak`). [`crate::Gate::boot`] refuses a signer key
/// that fails this.
pub fn signer_key_usable(signer: &SignerKey) -> bool {
    VerifyingKey::from_bytes(&signer.public_key).is_ok_and(|k| !k.is_weak())
}

/// Verify the Ed25519 signature (check 8) with `verify_strict`.
pub fn verify_signature(jcs: &[u8], signature: &[u8; 64], signer: &SignerKey) -> bool {
    let Ok(key) = VerifyingKey::from_bytes(&signer.public_key) else {
        return false;
    };
    let sig = Signature::from_bytes(signature);
    key.verify_strict(jcs, &sig).is_ok()
}

/// Checks 8 to 21 of design 6.2 in order. `jcs` and `signature` are the
/// bytes the caller presented; `signer` is the selected pinned key. Returns
/// the first failing reason, or `Accepted` when the verdict allows exactly
/// this payment (the caller then performs check 22).
pub fn check_verdict(
    jcs: &[u8],
    signature: &[u8; 64],
    signer: &SignerKey,
    expected: &Expected<'_>,
) -> Result<Accepted, Reason> {
    // 8. Signature over exactly the presented bytes.
    if !verify_signature(jcs, signature, signer) {
        return Err(Reason::SignatureInvalid);
    }
    // 9. JSON subset, top level an object.
    let doc = json::parse(jcs, &VERDICT_LIMITS).map_err(|_| Reason::VerdictMalformed)?;
    let root = doc.root();
    if root.kind() != Kind::Object {
        return Err(Reason::VerdictMalformed);
    }
    // 10. kid.
    if root.get("kid").and_then(|v| v.as_str()) != Some(signer.kid) {
        return Err(Reason::KidMismatch);
    }
    // 11. Required members with the right types.
    let payment_hash = string_member(&root, "payment_hash")?;
    let nonce = string_member(&root, "nonce")?;
    let decision = string_member(&root, "decision")?;
    let subject = string_member(&root, "subject")?;
    let amount_drops = string_member(&root, "amount_drops")?;
    let amount_unit = string_member(&root, "amount_unit")?;
    let destination = string_member(&root, "destination")?;
    let mode = string_member(&root, "mode")?;
    let expires_text = string_member(&root, "expires_at")?;
    let bound = root
        .get("ledger_bound")
        .filter(|v| v.kind() == Kind::Object)
        .ok_or(Reason::VerdictMalformed)?;
    let max_ledger = bound
        .get("max_ledger_index")
        .and_then(|v| v.as_int())
        .and_then(|n| u32::try_from(n).ok())
        .ok_or(Reason::VerdictMalformed)?;
    let network = string_member(&bound, "network")?;
    if !is_lower_hex(payment_hash, 64)
        || !is_lower_hex(nonce, 32)
        || !(decision == "allow" || decision == "deny")
    {
        return Err(Reason::VerdictMalformed);
    }
    let expires_at = parse_expires_at(expires_text).ok_or(Reason::VerdictMalformed)?;
    // 12. Mode, unit, network.
    if mode != "testnet" || amount_unit != "XRP_DROPS" || network != "xrpl:testnet" {
        return Err(Reason::ModeMismatch);
    }
    // 13. Subject bound to the caller.
    match expected.subject {
        Some(bound_subject) if bound_subject.as_bytes() == subject.as_bytes() => {}
        _ => return Err(Reason::SubjectMismatch),
    }
    // 14. Payment hash.
    if !hex_eq(payment_hash, expected.payment_hash) {
        return Err(Reason::PaymentHashMismatch);
    }
    // 15. Nonce.
    if !hex_eq(nonce, expected.nonce) {
        return Err(Reason::NonceMismatch);
    }
    // 16. Amount, decimal with no sign and no leading zero.
    if amount_drops != json::u64_decimal(expected.amount_drops) {
        return Err(Reason::AmountMismatch);
    }
    // 17. Destination, canonical classic address.
    if destination != expected.destination.to_address() {
        return Err(Reason::DestinationMismatch);
    }
    // 18. Ledger bound.
    if expected.last_ledger_sequence > max_ledger {
        return Err(Reason::LedgerBoundExceeded);
    }
    // 19. Clock.
    let now = expected.rtc_now.ok_or(Reason::ClockUnavailable)?;
    // 20. Expiry, whole seconds.
    if now > expires_at {
        return Err(Reason::VerdictExpired);
    }
    // 21. Decision.
    if decision != "allow" {
        return Err(Reason::VerdictDeny);
    }
    Ok(Accepted {
        max_ledger_index: max_ledger,
        expires_at,
    })
}
