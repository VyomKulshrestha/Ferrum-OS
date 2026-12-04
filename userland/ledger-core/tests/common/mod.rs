//! Shared fixtures for the gate tests: test keys, a gate set up with the
//! counted-run profile of design 7.3, verdicts signed with a test stand-in
//! key, and the RelicTek data files in `vectors/relictek/`.

#![allow(
    dead_code,
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use ed25519_dalek::{Signer, SigningKey};
use ledger_core::abi::{OutRecord, PresentIn, RequestIn};
use ledger_core::gate::{Caller, Clock, Decision, Gate, GateConfig};
use ledger_core::verdict::standin_signer;
use ledger_core::{
    account_id_from_ed25519_public_key, ed25519_public_key_from_secret, Arm, Reason, SignerChoice,
    SignerKey, RELICTEK_SIGNER,
};
use serde_json::{json, Value};

pub const BOOT_SECRET: [u8; 32] = [7u8; 32];
pub const STANDIN_SECRET: [u8; 32] = [9u8; 32];
pub const ROGUE_SECRET: [u8; 32] = [11u8; 32];
pub const SUBJECT: &str = "ferrum-s1-test-agent";
pub const AGENT_PID: u64 = 7;
pub const OTHER_PID: u64 = 8;
/// 2026-12-04T14:34:43Z, the issue time of the sample allow verdict.
pub const RTC_NOW: u64 = 1_796_394_883;
/// Verdict expiry used by generated verdicts: RTC_NOW + 120 s.
pub const EXPIRES_AT: &str = "2026-12-04T14:36:43.484Z";
pub const LLS: u32 = 221_247;
pub const MAX_LEDGER: u64 = 221_257;
pub const AMOUNT: u64 = 1_000;
pub const FEE: u64 = 12;

pub fn pubkey32(secret: &[u8; 32]) -> [u8; 32] {
    SigningKey::from_bytes(secret).verifying_key().to_bytes()
}

pub fn address_of(seed: u8) -> String {
    account_id_from_ed25519_public_key(&pubkey32(&[seed; 32])).to_address()
}

pub fn d1() -> String {
    address_of(21)
}
pub fn d2() -> String {
    address_of(22)
}
pub fn d3() -> String {
    address_of(23)
}

pub fn standin() -> SignerKey {
    standin_signer(pubkey32(&STANDIN_SECRET))
}

pub fn clock(tick: u64) -> Clock {
    Clock {
        now_tick: tick,
        rtc_now: Some(RTC_NOW),
    }
}

pub fn config() -> GateConfig {
    GateConfig {
        signing_pub_key: ed25519_public_key_from_secret(&BOOT_SECRET),
        kernel_build: String::from("0123456789abcdef0123456789abcdef01234567"),
        ticks_per_second: 1000,
        standin: standin(),
        relictek: RELICTEK_SIGNER,
    }
}

/// A gate with the counted-run profile (7.3): ceiling 1 XRP, fee 100,
/// allow D1 and D2, rate 30 per 10 s, signer stand-in, in `arm`.
pub fn gate_with(arm: Arm) -> Gate {
    let (mut g, _) = Gate::boot(config(), clock(0)).unwrap();
    g.set_signer(SignerChoice::Standin, clock(1)).unwrap();
    g.set_ceiling(1_000_000, clock(2)).unwrap();
    g.set_fee(100, clock(3)).unwrap();
    g.allow(&d1(), clock(4)).unwrap();
    g.allow(&d2(), clock(5)).unwrap();
    g.set_rate(30, 10, clock(6)).unwrap();
    g.set_arm(arm, clock(7)).unwrap();
    g
}

pub fn agent(pid: u64) -> Caller<'static> {
    Caller {
        pid,
        process_name: "ledger-agent",
        holds_capability: true,
        bound_subject: Some(SUBJECT),
    }
}

pub fn request_bytes(amount: u64, fee: u64, seq: u32, lls: u32, dest: &str) -> [u8; 80] {
    RequestIn::encode(amount, fee, seq, lls, dest)
}

/// Deterministic nonce source: 16 bytes from a counter.
pub struct Rng(pub u8);
impl Rng {
    pub fn next(&mut self) -> Option<[u8; 16]> {
        self.0 = self.0.wrapping_add(1);
        let mut n = [0xA5u8; 16];
        n[0] = self.0;
        Some(n)
    }
}

pub fn request(
    g: &mut Gate,
    caller: &Caller<'_>,
    input: &[u8],
    tick: u64,
    rng: &mut Rng,
) -> Decision {
    let mut f = || rng.next();
    g.request(caller, Some(input), clock(tick), &BOOT_SECRET, &mut f)
}

/// Issue one honest arm-C request; returns the decision.
pub fn issue(g: &mut Gate, pid: u64, tick: u64, rng: &mut Rng) -> Decision {
    let d = request(
        g,
        &agent(pid),
        &request_bytes(AMOUNT, FEE, 5, LLS, &d1()),
        tick,
        rng,
    );
    assert_eq!(
        d.out.reason,
        Reason::Issued,
        "issue failed: {:?}",
        d.out.reason
    );
    d
}

pub fn hex(b: &[u8]) -> String {
    ledger_core::encode_hex_lower(b)
}

/// The verdict claims for an issued request, as RelicTek's 2.3.0 allow
/// sample carries them.
pub fn claims(out: &OutRecord) -> Value {
    json!({
        "service_version": "standin-1.0.0",
        "storage_mode": "FILE_APPEND_SERIALIZED",
        "mode": "testnet",
        "payment_hash": hex(&out.payment_hash),
        "nonce": hex(&out.nonce),
        "decision": "allow",
        "reason": "POLICY_ALLOW_WITHIN_BOUND",
        "subject": SUBJECT,
        "amount_drops": AMOUNT.to_string(),
        "amount_unit": "XRP_DROPS",
        "destination": d1(),
        "ledger_bound": {
            "network": "xrpl:testnet",
            "rpc_verified": true,
            "validated_ledger_index": MAX_LEDGER - 20,
            "margin": 20,
            "max_ledger_index": MAX_LEDGER,
            "fetched_at": "2026-12-04T14:34:43.484Z"
        },
        "revocation_ref": null,
        "a2a_pass_seq": 2,
        "a2a_pass_event_sha256": "80b7b84cb597be38975b05e8a42dea63bb9dab2399f370c4c7d159157d3a7c8d",
        "kid": standin().kid,
        "issued_at": "2026-12-04T14:34:43.484Z",
        "expires_at": EXPIRES_AT
    })
}

/// JCS of a claims object: serde_json's map is ordered by key bytes and its
/// compact output matches JCS for ASCII keys and integers.
pub fn jcs(v: &Value) -> Vec<u8> {
    serde_json::to_string(v).unwrap().into_bytes()
}

pub fn sign(secret: &[u8; 32], bytes: &[u8]) -> [u8; 64] {
    SigningKey::from_bytes(secret).sign(bytes).to_bytes()
}

pub fn present(
    g: &mut Gate,
    caller: &Caller<'_>,
    nonce: &[u8; 16],
    verdict: Option<(&[u8], &[u8; 64])>,
    clk: Clock,
) -> Decision {
    let bytes = PresentIn::encode(nonce, verdict);
    g.present(caller, Some(&bytes), clk, &BOOT_SECRET)
}

// ----- RelicTek data -------------------------------------------------------

pub const SAMPLES: &str = include_str!("../../vectors/relictek/relictek_sample_replies.json");
pub const DRYRUN: &str = include_str!("../../vectors/relictek/relictek_dryrun4_2026-12-04.jsonl");
pub const EXPORT: &str =
    include_str!("../../vectors/relictek/relictek_chain_export_2026-12-04.json");
pub const SPEC: &str = include_str!("../../vectors/relictek/relictek_spec_2.3.0_postgres.json");

/// One real signed reply: label, HTTP status, signed string, raw signature.
pub struct RealReply {
    pub label: String,
    pub status: u64,
    pub jcs: String,
    pub signature: [u8; 64],
    pub response: Value,
}

fn reply_from(label: String, status: u64, response: &Value) -> Option<RealReply> {
    let jcs = response["proof"]["signed_canonical_jcs"]
        .as_str()?
        .to_string();
    let sig = ledger_core::b64::decode_signature_b64url(response["signature"].as_str()?)?;
    Some(RealReply {
        label,
        status,
        jcs,
        signature: sig,
        response: response.clone(),
    })
}

pub fn sample_replies() -> Vec<RealReply> {
    let v: Value = serde_json::from_str(SAMPLES).unwrap();
    v.as_object()
        .unwrap()
        .iter()
        .map(|(k, e)| {
            reply_from(
                k.clone(),
                e["http_status"].as_u64().unwrap(),
                &e["response"],
            )
            .expect("sample is signed")
        })
        .collect()
}

/// Every dry-run line; `None` in the second slot when the reply is unsigned.
pub fn dryrun_replies() -> Vec<(String, u64, Option<RealReply>)> {
    DRYRUN
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| {
            let o: Value = serde_json::from_str(l).unwrap();
            let label = o["label"].as_str().unwrap().to_string();
            let status = o["status"].as_u64().unwrap();
            let r = reply_from(label.clone(), status, &o["response"]);
            (label, status, r)
        })
        .collect()
}
