//! Signer chain checks of design 10.5 against RelicTek's export of
//! 4 December 2026 and the dry-run-4 verdicts that cite it.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

mod common;

use common::*;
use ledger_core::chain::{
    check_export_without_mldsa87, check_extends, check_verdict_event, event_hash, parse_export,
    parse_verdict_summary, ChainError, ChainPins, RELICTEK_FORMAT, RELICTEK_GENESIS,
    RELICTEK_PQC_KID, STANDIN_GENESIS_TEXT,
};
use ledger_core::RELICTEK_SIGNER;

fn pins() -> ChainPins<'static> {
    ChainPins {
        format: RELICTEK_FORMAT,
        signer: RELICTEK_SIGNER,
        pqc_kid: RELICTEK_PQC_KID,
        genesis_sha256: RELICTEK_GENESIS,
    }
}

fn check_text(text: &str) -> Result<ledger_core::chain::ChainSummary, ChainError> {
    let doc = parse_export(text.as_bytes())?;
    check_export_without_mldsa87(&doc.root(), &pins())
}

#[test]
fn relictek_export_passes_steps_1_to_5() {
    let s = check_text(EXPORT).unwrap();
    assert_eq!(s.total_events, 74);
    assert_eq!(
        s.head_sha256,
        "825866be54cedd1c013e5d1ffcd525a57b60493814954c4d5a3e322b20ae7b20"
    );
    assert_eq!(s.not_checked, ledger_core::chain::NOT_CHECKED_HERE);
    assert!(s.not_checked.contains("ML-DSA-87") && s.not_checked.contains("step 8"));
    // 73 of 74 events recompute; genesis does not (pinned instead).
    let doc = parse_export(EXPORT.as_bytes()).unwrap();
    let events = doc.root().get("events").unwrap();
    let recompute = events
        .elements()
        .filter(|e| event_hash(e).as_deref() == e.get("event_sha256").and_then(|h| h.as_str()))
        .count();
    assert_eq!(recompute, 73);
}

#[test]
fn tampered_exports_fail_the_right_step() {
    let cases: [(&str, &str, ChainError); 8] = [
        (
            "\"format\":\"RELICTEK_A2A_RAW_CHAIN_V2\"",
            "\"format\":\"RELICTEK_A2A_RAW_CHAIN_V3\"",
            ChainError::Format,
        ),
        ("submitter_id|", "submitter|", ChainError::HashFormula),
        // Genesis hash changed (appears in event 1, event 2's prev and the head).
        (
            "\"event_sha256\":\"912161fb40bc5cf58a4147227cfe9d6de8597c14d94f66a83fec1b8fc82075b8\"",
            "\"event_sha256\":\"012161fb40bc5cf58a4147227cfe9d6de8597c14d94f66a83fec1b8fc82075b8\"",
            ChainError::Genesis,
        ),
        // A summary in event 2.
        (
            "amount_drops=1000007",
            "amount_drops=1000008",
            ChainError::EventHash(2),
        ),
        // An extra member.
        ("\"seq\":3,", "\"seq\":3,\"x\":1,", ChainError::Members(3)),
        // Head count outside the signed string: the JCS comparison catches it.
        (
            "\"total_events\":74,",
            "\"total_events\":75,",
            ChainError::Head("jcs"),
        ),
        // Inside the signed string: the signature catches it.
        (
            "\\\"total_events\\\":74",
            "\\\"total_events\\\":75",
            ChainError::Head("ed25519 signature"),
        ),
        ("\"seq\":5,", "\"seq\":6,", ChainError::Seq(5)),
    ];
    for (from, to, want) in cases {
        assert!(EXPORT.contains(from), "{from}");
        let t = EXPORT.replacen(from, to, 1);
        assert_eq!(check_text(&t).err(), Some(want), "{from}");
    }
    // The unhashed `timestamp` member is not covered (design 10.4).
    let t = EXPORT.replacen(
        "\"timestamp\":\"2026-12-04T14:50:21.249Z\"",
        "\"timestamp\":\"2026-12-04T14:50:21.250Z\"",
        1,
    );
    assert!(check_text(&t).is_ok());
    // Wrong genesis pin.
    let doc = parse_export(EXPORT.as_bytes()).unwrap();
    let mut p = pins();
    p.genesis_sha256 = "00";
    assert_eq!(
        check_export_without_mldsa87(&doc.root(), &p).err(),
        Some(ChainError::Genesis)
    );
    // Wrong signer key or pqc kid.
    let mut p = pins();
    p.signer = standin();
    assert_eq!(
        check_export_without_mldsa87(&doc.root(), &p).err(),
        Some(ChainError::Head("ed25519 signature"))
    );
    let mut p = pins();
    p.pqc_kid = "did:web:other#k";
    assert_eq!(
        check_export_without_mldsa87(&doc.root(), &p).err(),
        Some(ChainError::Head("kid"))
    );
}

#[test]
fn prefix_across_boots() {
    let full = parse_export(EXPORT.as_bytes()).unwrap();
    assert_eq!(check_extends(&full.root(), &full.root()), Ok(()));
    // An export holding only the first 73 events is a prefix of the full one.
    let v: serde_json::Value = serde_json::from_str(EXPORT).unwrap();
    let mut short = v.clone();
    short["events"].as_array_mut().unwrap().pop();
    let short_doc = parse_export(serde_json::to_string(&short).unwrap().as_bytes()).unwrap();
    assert_eq!(check_extends(&short_doc.root(), &full.root()), Ok(()));
    assert_eq!(
        check_extends(&full.root(), &short_doc.root()),
        Err(ChainError::NotPrefix)
    );
    let mut changed = v.clone();
    changed["events"][10]["timestamp"] = serde_json::Value::from("x");
    let changed_doc = parse_export(serde_json::to_string(&changed).unwrap().as_bytes()).unwrap();
    assert_eq!(
        check_extends(&changed_doc.root(), &full.root()),
        Err(ChainError::NotPrefix)
    );
}

#[test]
fn dryrun_verdicts_link_to_their_events() {
    let doc = parse_export(EXPORT.as_bytes()).unwrap();
    let root = doc.root();
    let mut linked = 0;
    let mut outside = 0;
    for (label, status, r) in dryrun_replies() {
        let Some(r) = r else { continue };
        if r.response.get("decision").is_none() {
            continue;
        }
        let seq = r.response["a2a_pass_seq"].as_i64().unwrap();
        if seq > 74 {
            outside += 1;
            continue;
        }
        let st = u32::try_from(status).unwrap();
        assert_eq!(
            check_verdict_event(&root, r.jcs.as_bytes(), st),
            Ok(()),
            "{label}"
        );
        let wrong = if st == 200 { 423 } else { 200 };
        assert_eq!(
            check_verdict_event(&root, r.jcs.as_bytes(), wrong),
            Err(ChainError::Verdict("http")),
            "{label}"
        );
        linked += 1;
    }
    assert_eq!(linked, 45);
    assert_eq!(outside, 0);
}

#[test]
fn summary_pattern() {
    let s = parse_verdict_summary("Signed verdict decision=allow http=200 reason=POLICY_ALLOW_WITHIN_BOUND amount_drops=5000000 dest=rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh payment_hash=d8468feab2d69270... nonce=7dda19383e62d52094ebff4834cdde1c max_ledger=221632").unwrap();
    assert_eq!(s.payment_hash_prefix, "d8468feab2d69270");
    assert_eq!(s.max_ledger, "221632");
    assert!(parse_verdict_summary("Signed verdict decision=allow http=200").is_none());
    assert!(parse_verdict_summary("Authenticated harness revocation X").is_none());
}

// ----- synthetic exports signed with the test stand-in key (review m-5) -----

fn b64url(bytes: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let n =
            chunk.iter().fold(0u32, |acc, &b| (acc << 8) | u32::from(b)) << (8 * (3 - chunk.len()));
        for i in 0..=chunk.len() {
            out.push(char::from(A[((n >> (18 - 6 * i)) & 63) as usize]));
        }
    }
    out
}

fn sha_hex(s: &str) -> String {
    use sha2::Digest;
    ledger_core::encode_hex_lower(&sha2::Sha256::digest(s.as_bytes()))
}

const STANDIN_PQC_KID: &str = "did:web:standin.ferrum.invalid#qglove-mldsa87-1";

/// A four-event export in RelicTek's format, hashes computed here with the
/// formula of design 10.4 (independently of `chain::event_hash`), head
/// signed with the stand-in test key. `break_link_at` gives that event a
/// wrong `prev_sha256` (its own hash and every later hash stay consistent),
/// `genesis_prev` replaces the genesis `prev_sha256`, `head_seq_delta`
/// shifts `head_seq` (the head is re-signed, so only that check can fail).
fn synthetic(break_link_at: Option<i64>, genesis_prev: &str, head_seq_delta: i64) -> String {
    use serde_json::json;
    let genesis = sha_hex(STANDIN_GENESIS_TEXT);
    let mut events = vec![json!({
        "seq": 1, "event_type": "GENESIS_ANCHOR", "severity": "INFO",
        "trace_id": "SIR-TRC-GENESIS", "tenant_id": "system", "actor": "standin",
        "summary": "genesis", "prev_sha256": genesis_prev, "event_sha256": genesis,
        "utc_timestamp": "2026-12-04T00:00:00.000Z", "timestamp": "2026-12-04T00:00:00.000Z"
    })];
    let mut last = genesis.clone();
    for seq in 2..=4i64 {
        let prev = if break_link_at == Some(seq) {
            "ab".repeat(32)
        } else {
            last.clone()
        };
        let (et, sev, trace, tenant, actor, summary, ts) = (
            "SLOQ_SUBJECT_RESTORED",
            "INFO",
            format!("SLOQ-TEST-RST-0000000{seq}"),
            "joint-eval-testnet",
            "ferrum-s1-test-agent",
            format!("restore {seq}"),
            format!("2026-12-04T00:00:0{seq}.000Z"),
        );
        let text = format!("{seq}|{et}|{sev}|{trace}|{tenant}|{actor}|||{summary}|{prev}|{ts}");
        let h = sha_hex(&text);
        events.push(json!({
            "seq": seq, "event_type": et, "severity": sev, "trace_id": trace,
            "tenant_id": tenant, "actor": actor, "summary": summary, "prev_sha256": prev,
            "event_sha256": h, "utc_timestamp": ts, "timestamp": ts
        }));
        last = h;
    }
    let head = json!({
        "did": "did:web:standin.ferrum.invalid",
        "controller_did": "did:web:standin.ferrum.invalid",
        "head_seq": 4 + head_seq_delta,
        "head_sha256": last,
        "genesis_sha256": genesis,
        "total_events": 4,
        "kid": standin().kid,
        "issued_at": "2026-12-04T00:01:00.000Z",
        "expires_at": "2026-12-04T00:06:00.000Z"
    });
    let signed = serde_json::to_string(&head).unwrap();
    let sig = sign(&STANDIN_SECRET, signed.as_bytes());
    let mut full_head = head.clone();
    full_head["signature"] = json!(b64url(&sig));
    full_head["proof"] = json!({
        "kid": standin().kid, "pqc_kid": STANDIN_PQC_KID,
        "jcs_sha256": sha_hex(&signed), "signed_canonical_jcs": signed
    });
    serde_json::to_string_pretty(&json!({
        "format": RELICTEK_FORMAT,
        "hash_formula": ledger_core::chain::HASH_FORMULA,
        "events": events,
        "signed_head": full_head
    }))
    .unwrap()
}

fn check_synthetic(text: &str) -> Result<ledger_core::chain::ChainSummary, ChainError> {
    let genesis = sha_hex(STANDIN_GENESIS_TEXT);
    let pins = ChainPins {
        format: RELICTEK_FORMAT,
        signer: standin(),
        pqc_kid: STANDIN_PQC_KID,
        genesis_sha256: &genesis,
    };
    let doc = parse_export(text.as_bytes())?;
    check_export_without_mldsa87(&doc.root(), &pins)
}

#[test]
fn synthetic_export_passes() {
    let s = check_synthetic(&synthetic(None, &"0".repeat(64), 0)).unwrap();
    assert_eq!(s.total_events, 4);
}

/// C1: step 4's `prev_sha256` link.
#[test]
fn step_4_broken_link_is_refused() {
    assert_eq!(
        check_synthetic(&synthetic(Some(3), &"0".repeat(64), 0)).err(),
        Some(ChainError::Link(3))
    );
}

/// C2: step 3's genesis `prev_sha256` of 64 zeros.
#[test]
fn step_3_genesis_prev_must_be_zero() {
    assert_eq!(
        check_synthetic(&synthetic(None, &"11".repeat(32), 0)).err(),
        Some(ChainError::Genesis)
    );
}

/// C3: step 5's `head_seq`.
#[test]
fn step_5_head_seq_must_equal_last_seq() {
    for delta in [-1, 1] {
        assert_eq!(
            check_synthetic(&synthetic(None, &"0".repeat(64), delta)).err(),
            Some(ChainError::Head("head_seq"))
        );
    }
}

#[test]
fn standin_genesis_constant() {
    use sha2::Digest;
    let h = sha2::Sha256::digest(STANDIN_GENESIS_TEXT.as_bytes());
    assert_eq!(
        ledger_core::encode_hex_lower(&h),
        "2876131c5c0ceed48e3ba3047e4e9dca0a551d27a6a12b671133900ce1728dfb"
    );
}
