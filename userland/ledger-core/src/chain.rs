//! Signer chain checks of design 10.5, steps 1 to 7, for RelicTek's chain
//! export format (and the stand-in's, which copies it). Host-side only: the
//! kernel never calls these. Step 5's ML-DSA-87 signature and step 8 (which
//! needs the harness log) are left to the offline verifier.

use alloc::string::String;
use alloc::vec::Vec;

use sha2::{Digest, Sha256};

use crate::b64::decode_signature_b64url;
use crate::hex::encode_hex_lower;
use crate::json::{self, Document, Kind, Value, EXPORT_LIMITS, VERDICT_LIMITS};
use crate::verdict::{verify_signature, SignerKey};

/// RelicTek's export format name.
pub const RELICTEK_FORMAT: &str = "RELICTEK_A2A_RAW_CHAIN_V2";
/// The published `hash_formula` (design 10.4, section 17 item 2).
pub const HASH_FORMULA: &str = "sha256(seq|event_type|severity|trace_id|tenant_id|actor|submitter_id|attempted_countersigner_id|summary|prev_sha256|utc_timestamp)";
/// RelicTek's genesis event hash.
pub const RELICTEK_GENESIS: &str =
    "912161fb40bc5cf58a4147227cfe9d6de8597c14d94f66a83fec1b8fc82075b8";
/// RelicTek's ML-DSA-87 key id.
pub const RELICTEK_PQC_KID: &str = "did:web:relicagentarmor.com#qglove-mldsa87-1";
/// The stand-in's genesis text; its genesis hash is SHA-256 of these bytes.
pub const STANDIN_GENESIS_TEXT: &str = "FERRUM-STANDIN-GENESIS-V1";

/// The 11 members of an event, exactly.
pub const EVENT_MEMBERS: [&str; 11] = [
    "seq",
    "event_type",
    "severity",
    "trace_id",
    "tenant_id",
    "actor",
    "summary",
    "prev_sha256",
    "event_sha256",
    "utc_timestamp",
    "timestamp",
];

/// What a chain export is checked against (from the run manifest).
#[derive(Clone, Copy, Debug)]
pub struct ChainPins<'a> {
    /// Expected `format`.
    pub format: &'a str,
    /// The signer's Ed25519 key and `kid`.
    pub signer: SignerKey,
    /// Expected `proof.pqc_kid` of the head.
    pub pqc_kid: &'a str,
    /// Pinned genesis `event_sha256`, 64 hex.
    pub genesis_sha256: &'a str,
}

/// Which check failed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ChainError {
    /// The export does not parse.
    Json,
    /// Step 1: `format` differs from the pin.
    Format,
    /// Step 1: `hash_formula` differs.
    HashFormula,
    /// Step 2: `events` missing or empty, or event `i` has seq other than
    /// `i + 1`.
    Seq(u64),
    /// Step 2: event with this seq lacks a member, has an extra one, or a
    /// member of the wrong type.
    Members(u64),
    /// Step 3: genesis event wrong.
    Genesis,
    /// Step 4: event hash does not recompute.
    EventHash(u64),
    /// Step 4: `prev_sha256` does not link.
    Link(u64),
    /// Step 5: the named head check failed.
    Head(&'static str),
    /// Step 6: the earlier export is not a prefix of the later.
    NotPrefix,
    /// Step 7: the named verdict-to-event check failed.
    Verdict(&'static str),
}

/// What [`check_export_without_mldsa87`] could check. It is not a pass of
/// design 10.5: the ML-DSA-87 head signature (step 5) and step 8 remain,
/// and the offline verifier is the component that performs them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChainSummary {
    /// Number of events.
    pub total_events: u64,
    /// Last `event_sha256`.
    pub head_sha256: String,
    /// The checks of 10.5 this crate did not perform; always
    /// [`NOT_CHECKED_HERE`].
    pub not_checked: &'static str,
}

/// The parts of design 10.5 left to the offline verifier.
pub const NOT_CHECKED_HERE: &str =
    "step 5: ML-DSA-87 signature of the head (proof.mldsa87_signature); step 8: revoke and restore order against the harness log";

/// Parse an export (whitespace allowed, large sizes).
pub fn parse_export(bytes: &[u8]) -> Result<Document, ChainError> {
    json::parse(bytes, &EXPORT_LIMITS).map_err(|_| ChainError::Json)
}

fn s<'a>(v: &Value<'a>, key: &str) -> Option<&'a str> {
    v.get(key).and_then(|x| x.as_str())
}

fn sha256_hex(bytes: &[u8]) -> String {
    let d = Sha256::digest(bytes);
    encode_hex_lower(&d)
}

/// The event hash of design 10.4:
/// SHA-256 of `seq|event_type|severity|trace_id|tenant_id|actor|||summary|prev_sha256|utc_timestamp`
/// (`submitter_id` and `attempted_countersigner_id` empty).
pub fn event_hash(event: &Value<'_>) -> Option<String> {
    let seq = event.get("seq")?.as_int()?;
    let mut text = String::new();
    json::push_i64(seq, &mut text);
    for key in ["event_type", "severity", "trace_id", "tenant_id", "actor"] {
        text.push('|');
        text.push_str(s(event, key)?);
    }
    text.push_str("|||");
    text.push_str(s(event, "summary")?);
    text.push('|');
    text.push_str(s(event, "prev_sha256")?);
    text.push('|');
    text.push_str(s(event, "utc_timestamp")?);
    Some(sha256_hex(text.as_bytes()))
}

fn check_members(event: &Value<'_>, seq: u64) -> Result<(), ChainError> {
    if event.kind() != Kind::Object || event.len() != EVENT_MEMBERS.len() {
        return Err(ChainError::Members(seq));
    }
    for (k, v) in event.members() {
        if !EVENT_MEMBERS.contains(&k) {
            return Err(ChainError::Members(seq));
        }
        let want = if k == "seq" { Kind::Int } else { Kind::Str };
        if v.kind() != want {
            return Err(ChainError::Members(seq));
        }
    }
    Ok(())
}

/// Steps 1 to 4 of design 10.5 and the Ed25519 part of step 5, on one
/// export. `Ok` does NOT mean step 5 passed: the head's ML-DSA-87 signature
/// is not checked here (see [`ChainSummary::not_checked`]); the offline
/// verifier performs it, and step 8.
pub fn check_export_without_mldsa87(
    root: &Value<'_>,
    pins: &ChainPins<'_>,
) -> Result<ChainSummary, ChainError> {
    // Step 1.
    if s(root, "format") != Some(pins.format) {
        return Err(ChainError::Format);
    }
    if s(root, "hash_formula") != Some(HASH_FORMULA) {
        return Err(ChainError::HashFormula);
    }
    // Step 2.
    let events = root
        .get("events")
        .filter(|e| e.kind() == Kind::Array && !e.is_empty())
        .ok_or(ChainError::Seq(0))?;
    let mut prev_hash = String::new();
    let mut count: u64 = 0;
    for (i, ev) in events.elements().enumerate() {
        let want = (i as u64).saturating_add(1);
        if ev.get("seq").and_then(|v| v.as_int()) != i64::try_from(want).ok() {
            return Err(ChainError::Seq(want));
        }
        check_members(&ev, want)?;
        let hash = s(&ev, "event_sha256").unwrap_or("");
        if want == 1 {
            // Step 3: genesis is pinned, not recomputed and not skipped.
            if s(&ev, "event_type") != Some("GENESIS_ANCHOR")
                || s(&ev, "prev_sha256") != Some(crate::record::ZERO_HASH_HEX)
                || hash != pins.genesis_sha256
            {
                return Err(ChainError::Genesis);
            }
        } else {
            // Step 4.
            if event_hash(&ev).as_deref() != Some(hash) {
                return Err(ChainError::EventHash(want));
            }
            if s(&ev, "prev_sha256") != Some(prev_hash.as_str()) {
                return Err(ChainError::Link(want));
            }
        }
        prev_hash = String::from(hash);
        count = want;
    }
    // Step 5.
    let head = root
        .get("signed_head")
        .filter(|h| h.kind() == Kind::Object)
        .ok_or(ChainError::Head("signed_head"))?;
    let proof = head
        .get("proof")
        .filter(|p| p.kind() == Kind::Object)
        .ok_or(ChainError::Head("proof"))?;
    let signed =
        s(&proof, "signed_canonical_jcs").ok_or(ChainError::Head("signed_canonical_jcs"))?;
    let sig = s(&head, "signature")
        .and_then(decode_signature_b64url)
        .ok_or(ChainError::Head("signature encoding"))?;
    if !verify_signature(signed.as_bytes(), &sig, &pins.signer) {
        return Err(ChainError::Head("ed25519 signature"));
    }
    if head.to_jcs_without(&["signature", "proof"]) != signed {
        return Err(ChainError::Head("jcs"));
    }
    if s(&proof, "jcs_sha256") != Some(sha256_hex(signed.as_bytes()).as_str()) {
        return Err(ChainError::Head("jcs_sha256"));
    }
    if s(&head, "kid") != Some(pins.signer.kid) || s(&proof, "pqc_kid") != Some(pins.pqc_kid) {
        return Err(ChainError::Head("kid"));
    }
    let n = i64::try_from(count).ok();
    if head.get("head_seq").and_then(|v| v.as_int()) != n {
        return Err(ChainError::Head("head_seq"));
    }
    if head.get("total_events").and_then(|v| v.as_int()) != n {
        return Err(ChainError::Head("total_events"));
    }
    if s(&head, "head_sha256") != Some(prev_hash.as_str()) {
        return Err(ChainError::Head("head_sha256"));
    }
    if s(&head, "genesis_sha256") != Some(pins.genesis_sha256) {
        return Err(ChainError::Head("genesis_sha256"));
    }
    Ok(ChainSummary {
        total_events: count,
        head_sha256: prev_hash,
        not_checked: NOT_CHECKED_HERE,
    })
}

/// Step 6: `earlier`'s events are an exact prefix of `later`'s (same JSON
/// values, member by member).
pub fn check_extends(earlier: &Value<'_>, later: &Value<'_>) -> Result<(), ChainError> {
    let a = earlier.get("events").ok_or(ChainError::NotPrefix)?;
    let b = later.get("events").ok_or(ChainError::NotPrefix)?;
    if a.kind() != Kind::Array || b.kind() != Kind::Array || a.len() > b.len() {
        return Err(ChainError::NotPrefix);
    }
    if a.elements().zip(b.elements()).all(|(x, y)| x.same_as(&y)) {
        Ok(())
    } else {
        Err(ChainError::NotPrefix)
    }
}

/// The fields of a verdict event's `summary`:
/// `Signed verdict decision=<d> http=<code> reason=<r> amount_drops=<n>
/// dest=<addr> payment_hash=<16 hex>... nonce=<nonce> max_ledger=<n>`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerdictSummary {
    /// `allow` or `deny`.
    pub decision: String,
    /// HTTP status.
    pub http: String,
    /// Reason string.
    pub reason: String,
    /// Amount as text.
    pub amount_drops: String,
    /// Destination.
    pub dest: String,
    /// First 16 hex of the payment hash.
    pub payment_hash_prefix: String,
    /// Full nonce.
    pub nonce: String,
    /// `max_ledger_index` as text.
    pub max_ledger: String,
}

/// Parse a verdict event's summary with the pattern of design 10.4.
pub fn parse_verdict_summary(summary: &str) -> Option<VerdictSummary> {
    let rest = summary.strip_prefix("Signed verdict ")?;
    let keys = [
        "decision",
        "http",
        "reason",
        "amount_drops",
        "dest",
        "payment_hash",
        "nonce",
        "max_ledger",
    ];
    let parts: Vec<&str> = rest.split(' ').collect();
    if parts.len() != keys.len() {
        return None;
    }
    let mut vals: Vec<String> = Vec::with_capacity(keys.len());
    for (part, key) in parts.iter().zip(keys.iter()) {
        let (k, v) = part.split_once('=')?;
        if k != *key {
            return None;
        }
        vals.push(String::from(v));
    }
    let mut it = vals.into_iter();
    let decision = it.next()?;
    let http = it.next()?;
    let reason = it.next()?;
    let amount_drops = it.next()?;
    let dest = it.next()?;
    let ph = it.next()?;
    let payment_hash_prefix = String::from(ph.strip_suffix("...")?);
    if payment_hash_prefix.len() != 16 {
        return None;
    }
    Some(VerdictSummary {
        decision,
        http,
        reason,
        amount_drops,
        dest,
        payment_hash_prefix,
        nonce: it.next()?,
        max_ledger: it.next()?,
    })
}

/// Step 7: the event a verdict cites agrees with it. `verdict_jcs` is the
/// verdict's signed string; `http_status` is the status the relay recorded.
pub fn check_verdict_event(
    root: &Value<'_>,
    verdict_jcs: &[u8],
    http_status: u32,
) -> Result<(), ChainError> {
    let vdoc =
        json::parse(verdict_jcs, &VERDICT_LIMITS).map_err(|_| ChainError::Verdict("parse"))?;
    let v = vdoc.root();
    let seq = v
        .get("a2a_pass_seq")
        .and_then(|x| x.as_int())
        .ok_or(ChainError::Verdict("a2a_pass_seq"))?;
    let events = root.get("events").ok_or(ChainError::Verdict("events"))?;
    let idx = usize::try_from(seq.saturating_sub(1)).map_err(|_| ChainError::Verdict("seq"))?;
    let ev = events.at(idx).ok_or(ChainError::Verdict("seq"))?;
    if ev.get("seq").and_then(|x| x.as_int()) != Some(seq) {
        return Err(ChainError::Verdict("seq"));
    }
    if s(&ev, "event_sha256") != s(&v, "a2a_pass_event_sha256") || s(&ev, "event_sha256").is_none()
    {
        return Err(ChainError::Verdict("event_sha256"));
    }
    if s(&ev, "actor") != s(&v, "subject") {
        return Err(ChainError::Verdict("actor"));
    }
    let nonce = s(&v, "nonce").ok_or(ChainError::Verdict("nonce"))?;
    let mut trace = String::from("VRD-");
    trace.push_str(nonce.get(..16).ok_or(ChainError::Verdict("nonce"))?);
    if s(&ev, "trace_id") != Some(trace.as_str()) {
        return Err(ChainError::Verdict("trace_id"));
    }
    let sum = s(&ev, "summary")
        .and_then(parse_verdict_summary)
        .ok_or(ChainError::Verdict("summary"))?;
    let max_ledger = v
        .get("ledger_bound")
        .and_then(|b| b.get("max_ledger_index"))
        .and_then(|x| x.as_int())
        .ok_or(ChainError::Verdict("max_ledger_index"))?;
    let ph = s(&v, "payment_hash").ok_or(ChainError::Verdict("payment_hash"))?;
    let checks: [(&'static str, bool); 8] = [
        ("decision", Some(sum.decision.as_str()) == s(&v, "decision")),
        (
            "http",
            sum.http == json::u64_decimal(u64::from(http_status)),
        ),
        ("reason", Some(sum.reason.as_str()) == s(&v, "reason")),
        (
            "amount_drops",
            Some(sum.amount_drops.as_str()) == s(&v, "amount_drops"),
        ),
        ("dest", Some(sum.dest.as_str()) == s(&v, "destination")),
        ("nonce", sum.nonce == nonce),
        (
            "max_ledger",
            u64::try_from(max_ledger).map(json::u64_decimal).ok() == Some(sum.max_ledger.clone()),
        ),
        (
            "payment_hash",
            ph.get(..16) == Some(sum.payment_hash_prefix.as_str()),
        ),
    ];
    for (name, ok) in checks {
        if !ok {
            return Err(ChainError::Verdict(name));
        }
    }
    Ok(())
}
