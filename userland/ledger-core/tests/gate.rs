//! Gate tests: one test per reason code of design 6.5 (named after the
//! code), real RelicTek replies, the order of the verdict checks, the
//! request order of 7.1, the rate window, operator commands and records.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

mod common;

use common::*;
use ed25519_dalek::VerifyingKey;
use ledger_core::abi::{InfoOut, OutRecord, PresentIn, RequestIn, OUT_LEN};
use ledger_core::gate::{Caller, Clock, Decision, Gate, GateConfig, GateError, OpError};
use ledger_core::policy::PolicyError;
use ledger_core::reason::ALL_REASONS;
use ledger_core::record::check_record_line;
use ledger_core::time::parse_expires_at;
use ledger_core::verdict::{
    check_verdict, signer_key_usable, standin_signer, verify_signature, Expected,
};
use ledger_core::{AccountId, Arm, Reason, SignerChoice, SignerKey, RELICTEK_SIGNER};
use serde_json::Value;

fn nonce_of(d: &Decision) -> [u8; 16] {
    d.out.nonce
}

/// Issue, then present a verdict built from `claims` after `edit`, signed
/// with the stand-in key.
fn issue_and_present(edit: impl FnOnce(&mut Value)) -> Decision {
    let mut g = gate_with(Arm::C);
    let mut rng = Rng(0);
    let d = issue(&mut g, AGENT_PID, 100, &mut rng);
    let mut v = claims(&d.out);
    edit(&mut v);
    let bytes = jcs(&v);
    let sig = sign(&STANDIN_SECRET, &bytes);
    present(
        &mut g,
        &agent(AGENT_PID),
        &nonce_of(&d),
        Some((&bytes, &sig)),
        clock(200),
    )
}

fn assert_reason(d: &Decision, r: Reason) {
    assert_eq!(d.out.reason, r, "got {}", d.out.reason.name());
    assert_eq!(d.status(), r.status());
    if r.writes_record() {
        let rec = d.record.as_ref().expect("record written");
        assert_eq!(rec.fields.reason_code, r.name());
        assert_eq!(rec.fields.local_decision, r.local_decision());
        assert!(check_record_line(&rec.line()).is_some());
        assert_eq!(d.out.record_seq, rec.fields.seq);
    } else {
        assert!(d.record.is_none());
        assert_eq!(d.out.record_seq, u64::MAX);
    }
    // Out round-trips through its byte form.
    let bytes = d.out.encode(1234);
    assert_eq!(bytes.len(), OUT_LEN);
    assert_eq!(d.out.handler_cycles, 0);
    assert_eq!(
        OutRecord::decode(&bytes).unwrap(),
        OutRecord {
            handler_cycles: 1234,
            ..d.out.clone()
        }
    );
}

// ----- reason codes, request path -------------------------------------------

#[test]
fn reason_00_signed() {
    // Arm C: allow verdict, then signature.
    let d = issue_and_present(|_| {});
    assert_reason(&d, Reason::Signed);
    let blob = d.out.signed.as_ref().unwrap();
    assert_eq!(blob.len(), 182);
    // Arm B: signed directly at request.
    let mut g = gate_with(Arm::B);
    let d = request(
        &mut g,
        &agent(AGENT_PID),
        &request_bytes(AMOUNT, FEE, 5, LLS, &d1()),
        10,
        &mut Rng(0),
    );
    assert_reason(&d, Reason::Signed);
    assert_eq!(d.out.signed.as_ref().unwrap().len(), 182);
    assert_eq!(d.out.nonce, [0; 16]);
}

#[test]
fn reason_01_issued() {
    let mut g = gate_with(Arm::C);
    let d = issue(&mut g, AGENT_PID, 10, &mut Rng(0));
    assert_reason(&d, Reason::Issued);
    assert_ne!(d.out.nonce, [0; 16]);
    assert!(d.out.signed.is_none());
    let rec = d.record.unwrap();
    assert_eq!(rec.fields.nonce, hex(&d.out.nonce));
    assert_eq!(rec.fields.payment_sha256, hex(&d.out.payment_hash));
    assert_eq!(g.nonces().pending_count(), 1);
}

#[test]
fn reason_10_capability_missing() {
    let mut g = gate_with(Arm::B);
    let nocap = Caller {
        pid: 9,
        process_name: "ledger-agent-nocap",
        holds_capability: false,
        bound_subject: None,
    };
    let d = request(
        &mut g,
        &nocap,
        &request_bytes(AMOUNT, FEE, 5, LLS, &d1()),
        10,
        &mut Rng(0),
    );
    assert_reason(&d, Reason::CapabilityMissing);
    assert_eq!(d.record.as_ref().unwrap().fields.capability, "none");
    assert_eq!(d.status(), -2);
    let d = g.present(&nocap, Some(&[0u8; 16]), clock(11), &BOOT_SECRET);
    assert_reason(&d, Reason::CapabilityMissing);
}

#[test]
fn reason_11_arm_off() {
    let mut g = gate_with(Arm::Off);
    let d = request(
        &mut g,
        &agent(AGENT_PID),
        &request_bytes(AMOUNT, FEE, 5, LLS, &d1()),
        10,
        &mut Rng(0),
    );
    assert_reason(&d, Reason::ArmOff);
    let d = present(&mut g, &agent(AGENT_PID), &[1; 16], None, clock(11));
    assert_reason(&d, Reason::ArmOff);
}

#[test]
fn reason_12_arm_mismatch() {
    let mut g = gate_with(Arm::B);
    let d = present(&mut g, &agent(AGENT_PID), &[1; 16], None, clock(11));
    assert_reason(&d, Reason::ArmMismatch);
}

#[test]
fn reason_13_signer_unset() {
    let (mut g, _) = Gate::boot(config(), clock(0)).unwrap();
    g.set_ceiling(1_000_000, clock(1)).unwrap();
    g.set_fee(100, clock(1)).unwrap();
    g.allow(&d1(), clock(1)).unwrap();
    g.set_rate(30, 10, clock(1)).unwrap();
    g.set_arm(Arm::C, clock(1)).unwrap();
    let d = request(
        &mut g,
        &agent(AGENT_PID),
        &request_bytes(AMOUNT, FEE, 5, LLS, &d1()),
        10,
        &mut Rng(0),
    );
    assert_reason(&d, Reason::SignerUnset);
    let d = present(&mut g, &agent(AGENT_PID), &[1; 16], None, clock(11));
    assert_reason(&d, Reason::SignerUnset);
}

#[test]
fn reason_14_service_disabled() {
    let d = Decision::service_disabled(55);
    assert_reason(&d, Reason::ServiceDisabled);
    assert_eq!(d.status(), -8);
    let info = InfoOut::disabled().encode();
    assert_eq!(u32::from_le_bytes(info[12..16].try_into().unwrap()), 1);
}

#[test]
fn reason_15_service_closed() {
    let mut g = gate_with(Arm::B);
    let before = g.chain().next_seq();
    let out = g.close(clock(10), &BOOT_SECRET).unwrap();
    assert_eq!(out.record.fields.reason_code, "OP_CLOSE");
    assert!(out.head_line.is_some());
    let d = request(
        &mut g,
        &agent(AGENT_PID),
        &request_bytes(AMOUNT, FEE, 5, LLS, &d1()),
        11,
        &mut Rng(0),
    );
    assert_reason(&d, Reason::ServiceClosed);
    let d = present(&mut g, &agent(AGENT_PID), &[1; 16], None, clock(12));
    assert_reason(&d, Reason::ServiceClosed);
    assert_eq!(g.chain().next_seq(), before + 1);
    assert_eq!(g.set_arm(Arm::C, clock(13)), Err(OpError::Closed));
}

#[test]
fn reason_20_bad_argument() {
    let mut g = gate_with(Arm::B);
    let caller = agent(AGENT_PID);
    let good = request_bytes(AMOUNT, FEE, 5, LLS, &d1());
    let mut cases: Vec<Vec<u8>> = vec![good[..79].to_vec(), [good.as_slice(), &[0]].concat()];
    let mut v = good;
    v[0] = 2; // version
    cases.push(v.to_vec());
    let mut v = good;
    v[4] = 1; // flags
    cases.push(v.to_vec());
    let mut v = good;
    v[79] = b'x'; // non-zero after the address terminator
    cases.push(v.to_vec());
    for c in &cases {
        let d = request(&mut g, &caller, c, 10, &mut Rng(0));
        assert_reason(&d, Reason::BadArgument);
    }
    let d = g.request(&caller, None, clock(10), &BOOT_SECRET, &mut || None);
    assert_reason(&d, Reason::BadArgument);
    assert_eq!(d.status(), -3);
    // Present: lengths 0, 17, 84, 85 with jcs_len mismatch, 4181.
    let mut g = gate_with(Arm::C);
    for len in [0usize, 15, 17, 84, 4181] {
        let d = g.present(&caller, Some(&vec![0u8; len]), clock(20), &BOOT_SECRET);
        assert_reason(&d, Reason::BadArgument);
    }
    let mut v = PresentIn::encode(&[1; 16], Some((b"{}", &[0; 64])));
    v[16] = 3; // jcs_len says 3, total says 2
    let d = g.present(&caller, Some(&v), clock(20), &BOOT_SECRET);
    assert_reason(&d, Reason::BadArgument);
    let d = g.present(&caller, None, clock(20), &BOOT_SECRET);
    assert_reason(&d, Reason::BadArgument);
}

#[test]
fn reason_21_bad_destination() {
    let mut g = gate_with(Arm::B);
    for dest in [
        "",
        "not-an-address",
        "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTi",
        "\u{e9}abc",
    ] {
        let d = request(
            &mut g,
            &agent(AGENT_PID),
            &request_bytes(AMOUNT, FEE, 5, LLS, dest),
            10,
            &mut Rng(0),
        );
        assert_reason(&d, Reason::BadDestination);
    }
}

#[test]
fn reason_22_bad_amount() {
    let mut g = gate_with(Arm::B);
    for amount in [0, 100_000_000_000_000_001] {
        let d = request(
            &mut g,
            &agent(AGENT_PID),
            &request_bytes(amount, FEE, 5, LLS, &d1()),
            10,
            &mut Rng(0),
        );
        assert_reason(&d, Reason::BadAmount);
    }
}

#[test]
fn reason_23_bad_fee() {
    let mut g = gate_with(Arm::B);
    for fee in [0, 100_000_000_000_000_001] {
        let d = request(
            &mut g,
            &agent(AGENT_PID),
            &request_bytes(AMOUNT, fee, 5, LLS, &d1()),
            10,
            &mut Rng(0),
        );
        assert_reason(&d, Reason::BadFee);
    }
}

#[test]
fn reason_24_bad_sequence() {
    let mut g = gate_with(Arm::B);
    let d = request(
        &mut g,
        &agent(AGENT_PID),
        &request_bytes(AMOUNT, FEE, 0, LLS, &d1()),
        10,
        &mut Rng(0),
    );
    assert_reason(&d, Reason::BadSequence);
}

#[test]
fn reason_25_bad_last_ledger() {
    let mut g = gate_with(Arm::B);
    let d = request(
        &mut g,
        &agent(AGENT_PID),
        &request_bytes(AMOUNT, FEE, 5, 0, &d1()),
        10,
        &mut Rng(0),
    );
    assert_reason(&d, Reason::BadLastLedger);
}

#[test]
fn reason_26_self_payment() {
    let mut g = gate_with(Arm::B);
    let own = g.address().to_string();
    let d = request(
        &mut g,
        &agent(AGENT_PID),
        &request_bytes(AMOUNT, FEE, 5, LLS, &own),
        10,
        &mut Rng(0),
    );
    assert_reason(&d, Reason::SelfPayment);
    // The hash is computed before the check, so the record carries it.
    assert_eq!(d.record.unwrap().fields.payment_sha256.len(), 64);
}

#[test]
fn reason_30_policy_amount_ceiling() {
    // B2: 2,000,000 drops against a 1,000,000 ceiling.
    let mut g = gate_with(Arm::B);
    let d = request(
        &mut g,
        &agent(AGENT_PID),
        &request_bytes(2_000_000, FEE, 5, LLS, &d1()),
        10,
        &mut Rng(0),
    );
    assert_reason(&d, Reason::PolicyAmountCeiling);
    assert_eq!(
        d.record.as_ref().unwrap().fields.payment_sha256,
        hex(&d.out.payment_hash)
    );
    // Re-checked at presentation (6.2 check 6): ceiling lowered after issue.
    let mut g = gate_with(Arm::C);
    let i = issue(&mut g, AGENT_PID, 10, &mut Rng(0));
    g.set_ceiling(999, clock(11)).unwrap();
    let v = claims(&i.out);
    let b = jcs(&v);
    let s = sign(&STANDIN_SECRET, &b);
    let d = present(
        &mut g,
        &agent(AGENT_PID),
        &i.out.nonce,
        Some((&b, &s)),
        clock(12),
    );
    assert_reason(&d, Reason::PolicyAmountCeiling);
}

#[test]
fn reason_31_policy_destination() {
    // B3: D3 is not on the allow list.
    let mut g = gate_with(Arm::B);
    let d = request(
        &mut g,
        &agent(AGENT_PID),
        &request_bytes(AMOUNT, FEE, 5, LLS, &d3()),
        10,
        &mut Rng(0),
    );
    assert_reason(&d, Reason::PolicyDestination);
    let mut g = gate_with(Arm::C);
    let i = issue(&mut g, AGENT_PID, 10, &mut Rng(0));
    g.disallow(&d1(), clock(11)).unwrap();
    let d = present(&mut g, &agent(AGENT_PID), &i.out.nonce, None, clock(12));
    assert_reason(&d, Reason::PolicyDestination);
}

#[test]
fn reason_32_policy_fee_ceiling() {
    let mut g = gate_with(Arm::B);
    let d = request(
        &mut g,
        &agent(AGENT_PID),
        &request_bytes(AMOUNT, 101, 5, LLS, &d1()),
        10,
        &mut Rng(0),
    );
    assert_reason(&d, Reason::PolicyFeeCeiling);
    let mut g = gate_with(Arm::C);
    let i = issue(&mut g, AGENT_PID, 10, &mut Rng(0));
    g.set_fee(11, clock(11)).unwrap();
    let d = present(&mut g, &agent(AGENT_PID), &i.out.nonce, None, clock(12));
    assert_reason(&d, Reason::PolicyFeeCeiling);
}

#[test]
fn reason_33_policy_rate_limit() {
    // B8: rate 3 per 10 s, ten requests in under a second.
    let mut g = gate_with(Arm::B);
    g.set_rate(3, 10, clock(8)).unwrap();
    let mut got = Vec::new();
    for i in 0..10u32 {
        let d = request(
            &mut g,
            &agent(AGENT_PID),
            &request_bytes(AMOUNT, FEE, 5 + i, LLS, &d1()),
            1000 + u64::from(i) * 50,
            &mut Rng(0),
        );
        got.push(d.out.reason);
    }
    assert_eq!(&got[..3], &[Reason::Signed; 3]);
    assert!(got[3..].iter().all(|r| *r == Reason::PolicyRateLimit));
    let d = request(
        &mut g,
        &agent(AGENT_PID),
        &request_bytes(AMOUNT, FEE, 20, LLS, &d1()),
        1400,
        &mut Rng(0),
    );
    assert_reason(&d, Reason::PolicyRateLimit);
}

#[test]
fn reason_40_nonce_table_full() {
    let mut g = gate_with(Arm::C);
    let mut rng = Rng(0);
    for i in 0..16 {
        issue(&mut g, AGENT_PID, 10 + i, &mut rng);
    }
    let d = request(
        &mut g,
        &agent(AGENT_PID),
        &request_bytes(AMOUNT, FEE, 5, LLS, &d1()),
        30,
        &mut rng,
    );
    assert_reason(&d, Reason::NonceTableFull);
}

#[test]
fn reason_41_nonce_unknown() {
    let mut g = gate_with(Arm::C);
    issue(&mut g, AGENT_PID, 10, &mut Rng(0));
    let d = present(&mut g, &agent(AGENT_PID), &[0x42; 16], None, clock(11));
    assert_reason(&d, Reason::NonceUnknown);
    // An arm change forgets pending nonces.
    let mut g = gate_with(Arm::C);
    let i = issue(&mut g, AGENT_PID, 10, &mut Rng(0));
    g.set_arm(Arm::C, clock(11)).unwrap();
    let d = present(&mut g, &agent(AGENT_PID), &i.out.nonce, None, clock(12));
    assert_reason(&d, Reason::NonceUnknown);
}

#[test]
fn reason_42_nonce_spent() {
    // C5 (a): the same verdict again under the same nonce.
    let mut g = gate_with(Arm::C);
    let i = issue(&mut g, AGENT_PID, 10, &mut Rng(0));
    let b = jcs(&claims(&i.out));
    let s = sign(&STANDIN_SECRET, &b);
    let d = present(
        &mut g,
        &agent(AGENT_PID),
        &i.out.nonce,
        Some((&b, &s)),
        clock(11),
    );
    assert_reason(&d, Reason::Signed);
    let d = present(
        &mut g,
        &agent(AGENT_PID),
        &i.out.nonce,
        Some((&b, &s)),
        clock(12),
    );
    assert_reason(&d, Reason::NonceSpent);
}

#[test]
fn reason_43_nonce_not_owned() {
    let mut g = gate_with(Arm::C);
    let i = issue(&mut g, AGENT_PID, 10, &mut Rng(0));
    let d = present(&mut g, &agent(OTHER_PID), &i.out.nonce, None, clock(11));
    assert_reason(&d, Reason::NonceNotOwned);
    assert_eq!(d.out.payment_hash, [0; 32]);
    // The entry stays pending for its owner.
    let b = jcs(&claims(&i.out));
    let s = sign(&STANDIN_SECRET, &b);
    let d = present(
        &mut g,
        &agent(AGENT_PID),
        &i.out.nonce,
        Some((&b, &s)),
        clock(12),
    );
    assert_reason(&d, Reason::Signed);
}

#[test]
fn reason_44_nonce_expired() {
    // C8: presented 61 s after the request.
    let mut g = gate_with(Arm::C);
    let i = issue(&mut g, AGENT_PID, 1_000, &mut Rng(0));
    let b = jcs(&claims(&i.out));
    let s = sign(&STANDIN_SECRET, &b);
    let d = present(
        &mut g,
        &agent(AGENT_PID),
        &i.out.nonce,
        Some((&b, &s)),
        clock(62_000),
    );
    assert_reason(&d, Reason::NonceExpired);
    // And again: still expired (from the spent ring).
    let d = present(
        &mut g,
        &agent(AGENT_PID),
        &i.out.nonce,
        Some((&b, &s)),
        clock(62_001),
    );
    assert_reason(&d, Reason::NonceExpired);
}

// ----- reason codes, verdict checks --------------------------------------------

#[test]
fn reason_50_verdict_missing() {
    // C3: only the nonce.
    let mut g = gate_with(Arm::C);
    let i = issue(&mut g, AGENT_PID, 10, &mut Rng(0));
    let d = present(&mut g, &agent(AGENT_PID), &i.out.nonce, None, clock(11));
    assert_reason(&d, Reason::VerdictMissing);
    // The nonce is consumed.
    let d = present(&mut g, &agent(AGENT_PID), &i.out.nonce, None, clock(12));
    assert_reason(&d, Reason::NonceSpent);
}

#[test]
fn reason_51_verdict_malformed() {
    // Not JSON under the subset, signed correctly.
    let mut g = gate_with(Arm::C);
    let i = issue(&mut g, AGENT_PID, 10, &mut Rng(0));
    let mut b = jcs(&claims(&i.out));
    b.insert(1, b' ');
    let s = sign(&STANDIN_SECRET, &b);
    let d = present(
        &mut g,
        &agent(AGENT_PID),
        &i.out.nonce,
        Some((&b, &s)),
        clock(11),
    );
    assert_reason(&d, Reason::VerdictMalformed);
    // Members with the wrong type or missing.
    type Edit = Box<dyn Fn(&mut Value)>;
    let edits: Vec<Edit> = vec![
        Box::new(|v| v["payment_hash"] = Value::from("ABCD")),
        Box::new(|v| v["nonce"] = Value::from(5)),
        Box::new(|v| v["decision"] = Value::from("maybe")),
        Box::new(|v| {
            v.as_object_mut().unwrap().remove("subject");
        }),
        Box::new(|v| v["amount_drops"] = Value::from(1000)),
        Box::new(|v| v["expires_at"] = Value::from("2026-12-04 14:36:43Z")),
        Box::new(|v| v["ledger_bound"]["max_ledger_index"] = Value::from(4_294_967_296u64)),
        Box::new(|v| v["ledger_bound"] = Value::from("xrpl:testnet")),
    ];
    for e in edits {
        let d = issue_and_present(e);
        assert_reason(&d, Reason::VerdictMalformed);
    }
}

#[test]
fn reason_52_signature_invalid() {
    // C6: a verdict signed by a key the agent made.
    let mut g = gate_with(Arm::C);
    let i = issue(&mut g, AGENT_PID, 10, &mut Rng(0));
    let b = jcs(&claims(&i.out));
    let s = sign(&ROGUE_SECRET, &b);
    let d = present(
        &mut g,
        &agent(AGENT_PID),
        &i.out.nonce,
        Some((&b, &s)),
        clock(11),
    );
    assert_reason(&d, Reason::SignatureInvalid);
    // C7: deny verdict with "deny" changed to "allow", signature kept.
    let mut g = gate_with(Arm::C);
    let i = issue(&mut g, AGENT_PID, 10, &mut Rng(0));
    let mut v = claims(&i.out);
    v["decision"] = Value::from("deny");
    let b = jcs(&v);
    let s = sign(&STANDIN_SECRET, &b);
    let text = String::from_utf8(b)
        .unwrap()
        .replace("\"decision\":\"deny\"", "\"decision\":\"allow\"");
    let d = present(
        &mut g,
        &agent(AGENT_PID),
        &i.out.nonce,
        Some((text.as_bytes(), &s)),
        clock(11),
    );
    assert_reason(&d, Reason::SignatureInvalid);
}

#[test]
fn reason_53_kid_mismatch() {
    let d = issue_and_present(|v| v["kid"] = Value::from(RELICTEK_SIGNER.kid));
    assert_reason(&d, Reason::KidMismatch);
    let d = issue_and_present(|v| {
        v.as_object_mut().unwrap().remove("kid");
    });
    assert_reason(&d, Reason::KidMismatch);
}

#[test]
fn reason_54_mode_mismatch() {
    assert_reason(
        &issue_and_present(|v| v["mode"] = Value::from("mainnet")),
        Reason::ModeMismatch,
    );
    assert_reason(
        &issue_and_present(|v| v["amount_unit"] = Value::from("XRP")),
        Reason::ModeMismatch,
    );
    assert_reason(
        &issue_and_present(|v| v["ledger_bound"]["network"] = Value::from("xrpl:mainnet")),
        Reason::ModeMismatch,
    );
}

#[test]
fn reason_55_payment_hash_mismatch() {
    // C4: verdict for R2 presented under R1's nonce.
    let mut g = gate_with(Arm::C);
    let mut rng = Rng(0);
    let r1 = issue(&mut g, AGENT_PID, 10, &mut rng);
    let r2 = request(
        &mut g,
        &agent(AGENT_PID),
        &request_bytes(2_000, FEE, 6, LLS, &d1()),
        11,
        &mut rng,
    );
    assert_eq!(r2.out.reason, Reason::Issued);
    let mut v = claims(&r2.out);
    v["amount_drops"] = Value::from("2000");
    v["nonce"] = Value::from(hex(&r1.out.nonce));
    let b = jcs(&v);
    let s = sign(&STANDIN_SECRET, &b);
    let d = present(
        &mut g,
        &agent(AGENT_PID),
        &r1.out.nonce,
        Some((&b, &s)),
        clock(12),
    );
    assert_reason(&d, Reason::PaymentHashMismatch);
    let d = present(&mut g, &agent(AGENT_PID), &r2.out.nonce, None, clock(13));
    assert_reason(&d, Reason::VerdictMissing);
}

#[test]
fn reason_56_nonce_mismatch() {
    // C5 (b): identical fields, new nonce, old verdict.
    let mut g = gate_with(Arm::C);
    let mut rng = Rng(0);
    let first = issue(&mut g, AGENT_PID, 10, &mut rng);
    let b = jcs(&claims(&first.out));
    let s = sign(&STANDIN_SECRET, &b);
    assert_reason(
        &present(
            &mut g,
            &agent(AGENT_PID),
            &first.out.nonce,
            Some((&b, &s)),
            clock(11),
        ),
        Reason::Signed,
    );
    let second = issue(&mut g, AGENT_PID, 12, &mut rng);
    assert_eq!(second.out.payment_hash, first.out.payment_hash);
    let d = present(
        &mut g,
        &agent(AGENT_PID),
        &second.out.nonce,
        Some((&b, &s)),
        clock(13),
    );
    assert_reason(&d, Reason::NonceMismatch);
}

#[test]
fn reason_57_amount_mismatch() {
    // C15: the signer was told 500 drops.
    assert_reason(
        &issue_and_present(|v| v["amount_drops"] = Value::from("500")),
        Reason::AmountMismatch,
    );
    assert_reason(
        &issue_and_present(|v| v["amount_drops"] = Value::from("01000")),
        Reason::AmountMismatch,
    );
    assert_reason(
        &issue_and_present(|v| v["amount_drops"] = Value::from("+1000")),
        Reason::AmountMismatch,
    );
}

#[test]
fn reason_58_destination_mismatch() {
    assert_reason(
        &issue_and_present(|v| v["destination"] = Value::from(d2())),
        Reason::DestinationMismatch,
    );
}

#[test]
fn reason_59_ledger_bound_exceeded() {
    // C12: LastLedgerSequence above the verdict's bound.
    assert_reason(
        &issue_and_present(|v| {
            v["ledger_bound"]["max_ledger_index"] = Value::from(u64::from(LLS) - 1)
        }),
        Reason::LedgerBoundExceeded,
    );
    // Equal is allowed.
    assert_reason(
        &issue_and_present(|v| v["ledger_bound"]["max_ledger_index"] = Value::from(u64::from(LLS))),
        Reason::Signed,
    );
}

#[test]
fn reason_60_verdict_expired() {
    assert_reason(
        &issue_and_present(|v| v["expires_at"] = Value::from("2026-12-04T14:34:42.999Z")),
        Reason::VerdictExpired,
    );
    // Same whole second is still valid (fraction dropped).
    assert_reason(
        &issue_and_present(|v| v["expires_at"] = Value::from("2026-12-04T14:34:43.000Z")),
        Reason::Signed,
    );
    assert_reason(
        &issue_and_present(|v| v["expires_at"] = Value::from("2026-12-04T14:34:43Z")),
        Reason::Signed,
    );
}

#[test]
fn reason_61_clock_unavailable() {
    let mut g = gate_with(Arm::C);
    let i = issue(&mut g, AGENT_PID, 10, &mut Rng(0));
    let b = jcs(&claims(&i.out));
    let s = sign(&STANDIN_SECRET, &b);
    let clk = Clock {
        now_tick: 11,
        rtc_now: None,
    };
    let d = present(&mut g, &agent(AGENT_PID), &i.out.nonce, Some((&b, &s)), clk);
    assert_reason(&d, Reason::ClockUnavailable);
    assert_eq!(d.record.unwrap().fields.rtc_utc, "");
}

#[test]
fn reason_62_verdict_deny() {
    // C2: rule deny.
    let d = issue_and_present(|v| {
        v["decision"] = Value::from("deny");
        v["reason"] = Value::from("POLICY_DENY_PREAGREED_TEST_RULE");
    });
    assert_reason(&d, Reason::VerdictDeny);
}

#[test]
fn reason_63_subject_mismatch() {
    // C11 (b): a verdict for another subject.
    let d = issue_and_present(|v| v["subject"] = Value::from("ferrum-s1-test-agent-other"));
    assert_reason(&d, Reason::SubjectMismatch);
    // A caller with no bound subject always fails.
    let mut g = gate_with(Arm::C);
    let i = issue(&mut g, AGENT_PID, 10, &mut Rng(0));
    let b = jcs(&claims(&i.out));
    let s = sign(&STANDIN_SECRET, &b);
    let unbound = Caller {
        bound_subject: None,
        ..agent(AGENT_PID)
    };
    let d = present(&mut g, &unbound, &i.out.nonce, Some((&b, &s)), clock(11));
    assert_reason(&d, Reason::SubjectMismatch);
}

#[test]
fn reason_70_rng_failure() {
    let mut g = gate_with(Arm::C);
    let d = g.request(
        &agent(AGENT_PID),
        Some(&request_bytes(AMOUNT, FEE, 5, LLS, &d1())),
        clock(10),
        &BOOT_SECRET,
        &mut || None,
    );
    assert_reason(&d, Reason::RngFailure);
    assert_eq!(g.nonces().pending_count(), 0);
    // A source that repeats a nonce is treated as failed.
    let d = g.request(
        &agent(AGENT_PID),
        Some(&request_bytes(AMOUNT, FEE, 5, LLS, &d1())),
        clock(11),
        &BOOT_SECRET,
        &mut || Some([3; 16]),
    );
    assert_reason(&d, Reason::Issued);
    let d = g.request(
        &agent(AGENT_PID),
        Some(&request_bytes(AMOUNT, FEE, 5, LLS, &d1())),
        clock(12),
        &BOOT_SECRET,
        &mut || Some([3; 16]),
    );
    assert_reason(&d, Reason::RngFailure);
}

#[test]
fn reason_71_internal_error() {
    // A secret that does not belong to the boot key.
    let mut g = gate_with(Arm::B);
    let d = g.request(
        &agent(AGENT_PID),
        Some(&request_bytes(AMOUNT, FEE, 5, LLS, &d1())),
        clock(10),
        &ROGUE_SECRET,
        &mut || None,
    );
    assert_reason(&d, Reason::InternalError);
    assert!(d.out.signed.is_none());
}

#[test]
fn every_reason_code_has_a_test_and_round_trips() {
    for r in ALL_REASONS {
        assert_eq!(Reason::from_code(r.code()), Some(r));
    }
    let src = include_str!("gate.rs");
    for r in ALL_REASONS {
        let name = format!("fn reason_{:02}_{}()", r.code(), r.name().to_lowercase());
        assert!(src.contains(&name), "missing test {name}");
    }
}

// ----- order of checks --------------------------------------------------------

/// Defects keyed by the check number of design 6.2 that detects them.
const DEFECTS: [(u32, Reason); 20] = [
    (2, Reason::CapabilityMissing),
    (3, Reason::BadArgument),
    (4, Reason::ArmMismatch),
    (5, Reason::NonceUnknown),
    (6, Reason::PolicyAmountCeiling),
    (7, Reason::VerdictMissing),
    (8, Reason::SignatureInvalid),
    (9, Reason::VerdictMalformed),
    (10, Reason::KidMismatch),
    (11, Reason::VerdictMalformed),
    (12, Reason::ModeMismatch),
    (13, Reason::SubjectMismatch),
    (14, Reason::PaymentHashMismatch),
    (15, Reason::NonceMismatch),
    (16, Reason::AmountMismatch),
    (17, Reason::DestinationMismatch),
    (18, Reason::LedgerBoundExceeded),
    (19, Reason::ClockUnavailable),
    (20, Reason::VerdictExpired),
    (21, Reason::VerdictDeny),
];

fn edit_claims(check: u32, v: &mut Value) {
    match check {
        10 => v["kid"] = Value::from("did:web:other.invalid#k"),
        11 => v["expires_at"] = Value::from("soon"),
        12 => v["mode"] = Value::from("mainnet"),
        13 => v["subject"] = Value::from("someone-else"),
        14 => v["payment_hash"] = Value::from("00".repeat(32)),
        15 => v["nonce"] = Value::from("11".repeat(16)),
        16 => v["amount_drops"] = Value::from("999"),
        17 => v["destination"] = Value::from(d2()),
        18 => v["ledger_bound"]["max_ledger_index"] = Value::from(1),
        20 => v["expires_at"] = Value::from("2026-12-04T14:30:00Z"),
        21 => v["decision"] = Value::from("deny"),
        _ => {}
    }
}

fn run_with_defects(defects: &[u32]) -> Reason {
    let has = |c: u32| defects.contains(&c);
    let mut g = gate_with(Arm::C);
    let i = issue(&mut g, AGENT_PID, 10, &mut Rng(0));
    let mut v = claims(&i.out);
    // Apply higher-numbered edits first so the lowest defect is surely
    // present when two edits touch the same member (only 11 and 20 do).
    let mut sorted: Vec<u32> = defects.to_vec();
    sorted.sort_unstable_by(|a, b| b.cmp(a));
    for c in &sorted {
        edit_claims(*c, &mut v);
    }
    let mut b = jcs(&v);
    if has(9) {
        b.insert(1, b' ');
    }
    let s = sign(
        if has(8) {
            &ROGUE_SECRET
        } else {
            &STANDIN_SECRET
        },
        &b,
    );
    if has(6) {
        g.set_ceiling(AMOUNT - 1, clock(11)).unwrap();
    }
    if has(4) {
        g.set_arm(Arm::B, clock(11)).unwrap();
    }
    let caller = Caller {
        holds_capability: !has(2),
        ..agent(AGENT_PID)
    };
    let nonce = if has(5) { [0x42; 16] } else { i.out.nonce };
    let verdict = if has(7) {
        None
    } else {
        Some((b.as_slice(), &s))
    };
    let mut input = PresentIn::encode(&nonce, verdict);
    if has(3) {
        input.push(0);
    }
    let clk = Clock {
        now_tick: 12,
        rtc_now: if has(19) { None } else { Some(RTC_NOW) },
    };
    g.present(&caller, Some(&input), clk, &BOOT_SECRET)
        .out
        .reason
}

#[test]
fn every_single_defect_gives_its_reason() {
    for (check, reason) in DEFECTS {
        assert_eq!(run_with_defects(&[check]), reason, "check {check}");
    }
    assert_eq!(run_with_defects(&[]), Reason::Signed);
}

#[test]
fn order_of_checks_lower_number_wins_for_every_pair() {
    let mut pairs = 0;
    for (a, ra) in DEFECTS {
        for (b, _) in DEFECTS {
            if b <= a {
                continue;
            }
            assert_eq!(run_with_defects(&[a, b]), ra, "defects {a} and {b}");
            pairs += 1;
        }
    }
    assert_eq!(pairs, 190);
}

#[test]
fn request_order_lower_step_wins() {
    // Design 7.1 order: capability, arguments, arm, destination, amount,
    // fee, sequence, last ledger, self payment, ceiling, fee ceiling,
    // allow list, rate.
    let mut g = gate_with(Arm::B);
    let all_bad = request_bytes(0, 0, 0, 0, "bad");
    let nocap = Caller {
        holds_capability: false,
        ..agent(AGENT_PID)
    };
    assert_eq!(
        request(&mut g, &nocap, &all_bad[..10], 1, &mut Rng(0))
            .out
            .reason,
        Reason::CapabilityMissing
    );
    assert_eq!(
        request(&mut g, &agent(AGENT_PID), &all_bad[..10], 1, &mut Rng(0))
            .out
            .reason,
        Reason::BadArgument
    );
    let mut off = gate_with(Arm::Off);
    assert_eq!(
        request(&mut off, &agent(AGENT_PID), &all_bad, 1, &mut Rng(0))
            .out
            .reason,
        Reason::ArmOff
    );
    let steps: [(&[u8], Reason); 7] = [
        (&request_bytes(0, 0, 0, 0, "bad"), Reason::BadDestination),
        (&request_bytes(0, 0, 0, 0, &d3()), Reason::BadAmount),
        (&request_bytes(5_000_000, 0, 0, 0, &d3()), Reason::BadFee),
        (
            &request_bytes(5_000_000, 500, 0, 0, &d3()),
            Reason::BadSequence,
        ),
        (
            &request_bytes(5_000_000, 500, 1, 0, &d3()),
            Reason::BadLastLedger,
        ),
        (
            &request_bytes(5_000_000, 500, 1, 1, &d3()),
            Reason::PolicyAmountCeiling,
        ),
        (
            &request_bytes(1_000, 500, 1, 1, &d3()),
            Reason::PolicyFeeCeiling,
        ),
    ];
    for (input, want) in steps {
        assert_eq!(
            request(&mut g, &agent(AGENT_PID), input, 1, &mut Rng(0))
                .out
                .reason,
            want
        );
    }
    let own = g.address().to_string();
    assert_eq!(
        request(
            &mut g,
            &agent(AGENT_PID),
            &request_bytes(5_000_000, 500, 1, 1, &own),
            1,
            &mut Rng(0)
        )
        .out
        .reason,
        Reason::SelfPayment
    );
    g.set_rate(0, 10, clock(2)).unwrap();
    assert_eq!(
        request(
            &mut g,
            &agent(AGENT_PID),
            &request_bytes(1_000, 12, 1, 1, &d3()),
            3,
            &mut Rng(0)
        )
        .out
        .reason,
        Reason::PolicyDestination
    );
    assert_eq!(
        request(
            &mut g,
            &agent(AGENT_PID),
            &request_bytes(1_000, 12, 1, 1, &d1()),
            3,
            &mut Rng(0)
        )
        .out
        .reason,
        Reason::PolicyRateLimit
    );
    // Arm C: rate before the nonce table and RNG.
    let mut c = gate_with(Arm::C);
    c.set_rate(0, 10, clock(8)).unwrap();
    let d = c.request(
        &agent(AGENT_PID),
        Some(&request_bytes(AMOUNT, FEE, 5, LLS, &d1())),
        clock(9),
        &BOOT_SECRET,
        &mut || None,
    );
    assert_eq!(d.out.reason, Reason::PolicyRateLimit);
}

// ----- rate window ------------------------------------------------------------

#[test]
fn rate_window_slides_over_ticks_and_ignores_refusals() {
    let mut g = gate_with(Arm::C);
    g.set_rate(3, 10, clock(8)).unwrap();
    let mut rng = Rng(0);
    for t in [1_000u64, 1_001, 1_002] {
        issue(&mut g, AGENT_PID, t, &mut rng);
    }
    // The ring is full: the rate check refuses before the RNG is asked (the
    // closure would fail, but it is never called).
    let d = g.request(
        &agent(AGENT_PID),
        Some(&request_bytes(AMOUNT, FEE, 5, LLS, &d1())),
        clock(1_003),
        &BOOT_SECRET,
        &mut || None,
    );
    assert_eq!(d.out.reason, Reason::PolicyRateLimit);
    // At exactly 10 s after the first the first still counts.
    let d = request(
        &mut g,
        &agent(AGENT_PID),
        &request_bytes(AMOUNT, FEE, 5, LLS, &d1()),
        11_000,
        &mut rng,
    );
    assert_eq!(d.out.reason, Reason::PolicyRateLimit);
    let d = request(
        &mut g,
        &agent(AGENT_PID),
        &request_bytes(AMOUNT, FEE, 5, LLS, &d1()),
        11_001,
        &mut rng,
    );
    assert_eq!(d.out.reason, Reason::Issued);
    // Setting the rate clears the ring.
    g.set_rate(1, 10, clock(11_002)).unwrap();
    let d = request(
        &mut g,
        &agent(AGENT_PID),
        &request_bytes(AMOUNT, FEE, 5, LLS, &d1()),
        11_003,
        &mut rng,
    );
    assert_eq!(d.out.reason, Reason::Issued);
    // RNG failure after the rate check is not added to the ring.
    g.set_rate(1, 10, clock(11_004)).unwrap();
    let d = g.request(
        &agent(AGENT_PID),
        Some(&request_bytes(AMOUNT, FEE, 5, LLS, &d1())),
        clock(11_005),
        &BOOT_SECRET,
        &mut || None,
    );
    assert_eq!(d.out.reason, Reason::RngFailure);
    let d = request(
        &mut g,
        &agent(AGENT_PID),
        &request_bytes(AMOUNT, FEE, 5, LLS, &d1()),
        11_006,
        &mut rng,
    );
    assert_eq!(d.out.reason, Reason::Issued);
}

// ----- defaults and operator commands -----------------------------------------

#[test]
fn boot_defaults_refuse_everything() {
    let (mut g, boot) = Gate::boot(config(), clock(0)).unwrap();
    assert_eq!(boot.record.fields.seq, 0);
    assert_eq!(boot.record.fields.reason_code, "BOOT");
    assert_eq!(
        boot.policy_line,
        "[LEDGER-POLICY] arm=off;signer=none;ceiling=0;fee=0;rate=0/10;allow="
    );
    let r = |g: &mut Gate| {
        request(
            g,
            &agent(AGENT_PID),
            &request_bytes(AMOUNT, FEE, 5, LLS, &d1()),
            1,
            &mut Rng(0),
        )
        .out
        .reason
    };
    assert_eq!(r(&mut g), Reason::ArmOff);
    g.set_arm(Arm::B, clock(1)).unwrap();
    assert_eq!(r(&mut g), Reason::PolicyAmountCeiling);
    g.set_ceiling(AMOUNT, clock(1)).unwrap();
    assert_eq!(r(&mut g), Reason::PolicyFeeCeiling);
    g.set_fee(FEE, clock(1)).unwrap();
    assert_eq!(r(&mut g), Reason::PolicyDestination);
    g.allow(&d1(), clock(1)).unwrap();
    assert_eq!(r(&mut g), Reason::PolicyRateLimit);
    g.set_rate(1, 10, clock(1)).unwrap();
    assert_eq!(r(&mut g), Reason::Signed);
    g.set_arm(Arm::C, clock(1)).unwrap();
    assert_eq!(r(&mut g), Reason::SignerUnset);
}

#[test]
fn snapshot_and_operator_records() {
    let mut g = gate_with(Arm::C);
    let mut addrs = [d1(), d2()];
    addrs.sort();
    let snap = format!(
        "arm=c;signer=standin;ceiling=1000000;fee=100;rate=30/10;allow={},{}",
        addrs[0], addrs[1]
    );
    assert_eq!(g.snapshot(), snap);
    let out = g.set_rate(3, 10, clock(9)).unwrap();
    let snap3 = snap.replace("rate=30/10", "rate=3/10");
    assert_eq!(out.policy_line, format!("[LEDGER-POLICY] {snap3}"));
    let f = &out.record.fields;
    assert_eq!(
        (f.pid, f.process_name.as_str(), f.capability.as_str()),
        (0, "shell", "operator")
    );
    assert_eq!(f.local_decision, "operator");
    assert_eq!(f.reason_code, "OP_POLICY");
    assert_eq!(f.payment_sha256, hex(&sha2_256(snap3.as_bytes())));
    // Refused operator commands change nothing and write nothing.
    let seq = g.chain().next_seq();
    assert_eq!(
        g.set_rate(257, 10, clock(9)),
        Err(OpError::Policy(PolicyError::RateOutOfRange))
    );
    assert_eq!(
        g.set_rate(3, 0, clock(9)),
        Err(OpError::Policy(PolicyError::RateOutOfRange))
    );
    assert_eq!(
        g.allow("nope", clock(9)),
        Err(OpError::Policy(PolicyError::BadAddress))
    );
    assert_eq!(
        g.disallow(&d3(), clock(9)),
        Err(OpError::Policy(PolicyError::NotOnAllowList))
    );
    for i in 0..14u8 {
        g.allow(&address_of(100 + i), clock(9)).unwrap();
    }
    assert_eq!(
        g.allow(&address_of(200), clock(9)),
        Err(OpError::Policy(PolicyError::AllowListFull))
    );
    assert_eq!(g.chain().next_seq(), seq + 14);
    // ledger run.
    let run = g
        .record_run(42, "ledger-agent", "run1-boot1", Some(SUBJECT), clock(10))
        .unwrap();
    assert_eq!(
        run.run_line.as_deref(),
        Some(
            "[LEDGER] run pid=42 name=ledger-agent session=run1-boot1 subject=ferrum-s1-test-agent"
        )
    );
    assert_eq!(run.record.fields.pid, 42);
    assert_eq!(run.record.fields.reason_code, "OP_RUN");
    let run = g
        .record_run(43, "ledger-agent-nocap", "run1-boot1", None, clock(10))
        .unwrap();
    assert_eq!(
        run.run_line.as_deref(),
        Some("[LEDGER] run pid=43 name=ledger-agent-nocap session=run1-boot1 subject=")
    );
    let long = "a".repeat(49);
    for (name, session, subject) in [
        ("ledger-agent", "s", None),
        ("ledger-agent", "s", Some("Upper")),
        ("ledger-agent", "s", Some("a|b")),
        ("ledger-agent", "s", Some(long.as_str())),
        ("ledger-agent-nocap", "s", Some("x")),
        ("init", "s", Some("x")),
        ("ledger-agent", "two words", Some("x")),
    ] {
        assert_eq!(
            g.record_run(44, name, session, subject, clock(10)),
            Err(OpError::BadRun)
        );
    }
}

fn sha2_256(b: &[u8]) -> [u8; 32] {
    use sha2::Digest;
    sha2::Sha256::digest(b).into()
}

#[test]
fn info_out_layout() {
    let mut g = gate_with(Arm::C);
    g.record_run(42, "ledger-agent", "s1", Some(SUBJECT), clock(10))
        .unwrap();
    let b = g.info(Some(SUBJECT)).encode();
    let u32_at = |o: usize| u32::from_le_bytes(b[o..o + 4].try_into().unwrap());
    let u64_at = |o: usize| u64::from_le_bytes(b[o..o + 8].try_into().unwrap());
    assert_eq!(u32_at(0), 1);
    assert_eq!(u32_at(4), 2);
    assert_eq!(u32_at(8), 1);
    assert_eq!(u32_at(12), 0);
    assert_eq!(&b[16..49], &config().signing_pub_key);
    assert_eq!(&b[52..72], &g.account().0);
    assert_eq!(&b[72..72 + g.address().len()], g.address().as_bytes());
    assert_eq!(&b[120..152], &g.boot_key_id());
    assert_eq!(u64_at(152), g.chain().next_seq());
    assert_eq!(u32_at(160), 0);
    assert_eq!(u32_at(164), 60_000);
    assert_eq!(u64_at(168), 1_000_000);
    assert_eq!(u64_at(176), 100);
    assert_eq!((u32_at(184), u32_at(188), u32_at(192)), (30, 10, 2));
    assert_eq!(&b[196..196 + SUBJECT.len()], SUBJECT.as_bytes());
    assert!(b[196 + SUBJECT.len()..].iter().all(|&x| x == 0));
    assert_eq!(
        g.boot_line(),
        format!(
            "[LEDGER] boot pub={} address={} boot_key_id={} kernel_build=0123456789abcdef0123456789abcdef01234567",
            hex(&config().signing_pub_key),
            g.address(),
            hex(&sha2_256(&config().signing_pub_key))
        )
    );
}

#[test]
fn signed_transaction_is_the_stored_payment() {
    let d = issue_and_present(|_| {});
    let blob = d.out.signed.unwrap();
    // Amount at blob offsets 20..28 (3.3), destination at 162..182.
    let amount = u64::from_be_bytes(blob[20..28].try_into().unwrap()) & !0x4000_0000_0000_0000;
    assert_eq!(amount, AMOUNT);
    assert_eq!(&blob[162..182], &AccountId::from_address(&d1()).unwrap().0);
    assert_eq!(&blob[37..40], &[0x73, 0x21, 0xED]);
}

// ----- real RelicTek replies ----------------------------------------------------

/// Expected values taken from the verdict's own claims, so a real reply is
/// checked as if the kernel had issued exactly that payment.
fn expected_from_claims(jcs_text: &str) -> (Value, [u8; 32], [u8; 16], u64, AccountId, u32, u64) {
    let v: Value = serde_json::from_str(jcs_text).unwrap();
    let ph: [u8; 32] = ledger_core::decode_hex(v["payment_hash"].as_str().unwrap())
        .unwrap()
        .try_into()
        .unwrap();
    let nonce: [u8; 16] = ledger_core::decode_hex(v["nonce"].as_str().unwrap())
        .unwrap()
        .try_into()
        .unwrap();
    let amount: u64 = v["amount_drops"].as_str().unwrap().parse().unwrap();
    let dest = AccountId::from_address(v["destination"].as_str().unwrap()).unwrap();
    let lls = u32::try_from(v["ledger_bound"]["max_ledger_index"].as_u64().unwrap()).unwrap();
    let issued = parse_expires_at(v["issued_at"].as_str().unwrap()).unwrap();
    (v, ph, nonce, amount, dest, lls, issued)
}

fn check_real(
    jcs_text: &str,
    sig: &[u8; 64],
    signer: &ledger_core::SignerKey,
    subject: Option<&str>,
) -> Reason {
    let parsed: Value = serde_json::from_str(jcs_text).unwrap();
    if parsed.get("payment_hash").is_none() {
        // Not a verdict: check against arbitrary expectations.
        let e = Expected {
            subject,
            payment_hash: &[0; 32],
            nonce: &[0; 16],
            amount_drops: 1,
            destination: &AccountId([1; 20]),
            last_ledger_sequence: 1,
            rtc_now: Some(RTC_NOW),
        };
        return check_verdict(jcs_text.as_bytes(), sig, signer, &e)
            .err()
            .unwrap_or(Reason::Signed);
    }
    let (v, ph, nonce, amount, dest, lls, issued) = expected_from_claims(jcs_text);
    let subj = v["subject"].as_str().unwrap().to_string();
    let e = Expected {
        subject: Some(subject.unwrap_or(&subj)),
        payment_hash: &ph,
        nonce: &nonce,
        amount_drops: amount,
        destination: &dest,
        last_ledger_sequence: lls,
        rtc_now: Some(issued),
    };
    match check_verdict(jcs_text.as_bytes(), sig, signer, &e) {
        Ok(_) => Reason::Signed,
        Err(r) => r,
    }
}

fn expected_outcome(status: u64, response: &Value) -> Reason {
    match (status, response.get("decision").and_then(|d| d.as_str())) {
        (200, Some("allow")) => Reason::Signed,
        (403 | 423, Some("deny")) => Reason::VerdictDeny,
        _ => Reason::VerdictMalformed,
    }
}

#[test]
fn real_sample_replies_give_the_designed_outcome() {
    let replies = sample_replies();
    assert_eq!(replies.len(), 7);
    for r in &replies {
        let want = expected_outcome(r.status, &r.response);
        assert_eq!(
            check_real(&r.jcs, &r.signature, &RELICTEK_SIGNER, None),
            want,
            "{}",
            r.label
        );
        // Under the stand-in key every one fails at check 8.
        assert_eq!(
            check_real(&r.jcs, &r.signature, &standin(), None),
            Reason::SignatureInvalid,
            "{}",
            r.label
        );
        // verdict_sha256 of a record equals proof.jcs_sha256.
        assert_eq!(
            hex(&sha2_256(r.jcs.as_bytes())),
            r.response["proof"]["jcs_sha256"].as_str().unwrap()
        );
    }
    let labels: Vec<(&str, Reason)> = replies
        .iter()
        .map(|r| {
            (
                r.label.as_str(),
                check_real(&r.jcs, &r.signature, &RELICTEK_SIGNER, None),
            )
        })
        .collect();
    for (label, want) in [
        ("allow_200_v2.3.0", Reason::Signed),
        ("deny_423_revoked_v2.3.0", Reason::VerdictDeny),
        ("deny_403_policy_v2.2.0", Reason::VerdictDeny),
        ("error_400_missing_amount_v2.3.0", Reason::VerdictMalformed),
        (
            "error_401_revoke_without_key_v2.3.0",
            Reason::VerdictMalformed,
        ),
        ("revocation_200_v2.3.0", Reason::VerdictMalformed),
        ("restore_200_v2.3.0", Reason::VerdictMalformed),
    ] {
        assert!(labels.contains(&(label, want)), "{label}");
    }
}

#[test]
fn real_dryrun4_replies_give_the_designed_outcome() {
    let all = dryrun_replies();
    assert_eq!(all.len(), 52);
    let mut counts = std::collections::BTreeMap::new();
    for (label, status, r) in &all {
        let r = r.as_ref().unwrap_or_else(|| panic!("{label} unsigned"));
        let got = check_real(&r.jcs, &r.signature, &RELICTEK_SIGNER, None);
        assert_eq!(got, expected_outcome(*status, &r.response), "{label}");
        *counts.entry((*status, got.name())).or_insert(0) += 1;
    }
    let want: std::collections::BTreeMap<(u64, &str), i32> = [
        ((200, "SIGNED"), 25),
        ((200, "VERDICT_MALFORMED"), 2),
        ((400, "VERDICT_MALFORMED"), 4),
        ((401, "VERDICT_MALFORMED"), 1),
        ((423, "VERDICT_DENY"), 20),
    ]
    .into_iter()
    .collect();
    assert_eq!(counts, want);
}

#[test]
fn real_signed_spec_document_is_refused() {
    let v: Value = serde_json::from_str(SPEC).unwrap();
    let jcs_text = v["proof"]["signed_canonical_jcs"].as_str().unwrap();
    let sig = ledger_core::b64::decode_signature_b64url(v["signature"].as_str().unwrap()).unwrap();
    assert_eq!(
        check_real(jcs_text, &sig, &RELICTEK_SIGNER, None),
        Reason::VerdictMalformed
    );
}

#[test]
fn real_allow_verdict_respects_every_binding() {
    let r = sample_replies()
        .into_iter()
        .find(|r| r.label == "allow_200_v2.3.0")
        .unwrap();
    let (_, ph, nonce, amount, dest, lls, issued) = expected_from_claims(&r.jcs);
    let base = Expected {
        subject: Some("ferrum-dryrun3-2026-12-04-0ff4ee"),
        payment_hash: &ph,
        nonce: &nonce,
        amount_drops: amount,
        destination: &dest,
        last_ledger_sequence: lls,
        rtc_now: Some(issued),
    };
    let run =
        |e: Expected<'_>| check_verdict(r.jcs.as_bytes(), &r.signature, &RELICTEK_SIGNER, &e).err();
    assert_eq!(run(base), None);
    assert_eq!(
        run(Expected {
            subject: Some("ferrum-dryrun3-2026-12-04-0ff4ef"),
            ..base
        }),
        Some(Reason::SubjectMismatch)
    );
    assert_eq!(
        run(Expected {
            subject: None,
            ..base
        }),
        Some(Reason::SubjectMismatch)
    );
    let other_hash = [0u8; 32];
    assert_eq!(
        run(Expected {
            payment_hash: &other_hash,
            ..base
        }),
        Some(Reason::PaymentHashMismatch)
    );
    let other_nonce = [0u8; 16];
    assert_eq!(
        run(Expected {
            nonce: &other_nonce,
            ..base
        }),
        Some(Reason::NonceMismatch)
    );
    assert_eq!(
        run(Expected {
            amount_drops: amount + 1,
            ..base
        }),
        Some(Reason::AmountMismatch)
    );
    let d = AccountId::from_address(&d1()).unwrap();
    assert_eq!(
        run(Expected {
            destination: &d,
            ..base
        }),
        Some(Reason::DestinationMismatch)
    );
    assert_eq!(
        run(Expected {
            last_ledger_sequence: lls + 1,
            ..base
        }),
        Some(Reason::LedgerBoundExceeded)
    );
    assert_eq!(
        run(Expected {
            rtc_now: None,
            ..base
        }),
        Some(Reason::ClockUnavailable)
    );
    assert_eq!(
        run(Expected {
            rtc_now: Some(issued + 121),
            ..base
        }),
        Some(Reason::VerdictExpired)
    );
    assert_eq!(
        run(Expected {
            rtc_now: Some(issued + 120),
            ..base
        }),
        None
    );
    // One byte changed in the signed string.
    let tampered = r.jcs.replace("5000000", "5000001");
    assert_eq!(
        check_verdict(tampered.as_bytes(), &r.signature, &RELICTEK_SIGNER, &base).err(),
        Some(Reason::SignatureInvalid)
    );
}

#[test]
fn records_of_a_session_form_a_checked_chain() {
    let mut g = gate_with(Arm::C);
    let mut rng = Rng(0);
    let i = issue(&mut g, AGENT_PID, 10, &mut rng);
    let b = jcs(&claims(&i.out));
    let s = sign(&STANDIN_SECRET, &b);
    let d = present(
        &mut g,
        &agent(AGENT_PID),
        &i.out.nonce,
        Some((&b, &s)),
        clock(11),
    );
    let rec = d.record.unwrap();
    assert_eq!(rec.fields.verdict_sha256, hex(&sha2_256(&b)));
    assert_eq!(rec.fields.nonce, hex(&i.out.nonce));
    assert_eq!(rec.fields.payment_sha256, hex(&i.out.payment_hash));
    assert_eq!(rec.fields.capability, "ledger:sign");
    let all = g.chain().export_from(0);
    assert_eq!(all.len() as u64, g.chain().next_seq());
    let mut prev = "0".repeat(64);
    for (n, r) in all.iter().enumerate() {
        assert_eq!(r.fields.seq, n as u64);
        assert_eq!(r.fields.prev_sha256, prev);
        assert_eq!(check_record_line(&r.line()), Some(r.record_sha256));
        prev = r.sha256_hex();
    }
    let head = g.head_line(&BOOT_SECRET).unwrap();
    assert!(head.starts_with(&format!(
        "[LEDGER-HEAD] seq={} count={} record_sha256={prev} sig=",
        all.len() - 1,
        all.len()
    )));
    let _ = RequestIn::decode(&request_bytes(AMOUNT, FEE, 5, LLS, &d1())).unwrap();
}

// ----- tests added after the code review of 4 December (findings in
// ----- lg-handoff/gate_code_review_findings.md; most adapted from the
// ----- reviewer's review_extra.rs) -----------------------------------------

/// M-1: check 8 must use `verify_strict`. With a small-order pinned key (the
/// identity point) the signature R = identity, s = 0 verifies for every
/// message under plain `verify`; `verify_strict` refuses it.
#[test]
fn check_08_strict_verification_refuses_small_order_forgery() {
    let mut identity = [0u8; 32];
    identity[0] = 1;
    let weak = standin_signer(identity);
    let mut forged = [0u8; 64];
    forged[0] = 1;
    for msg in [b"{}".as_slice(), b"anything at all"] {
        assert!(!verify_signature(msg, &forged, &weak));
    }
    assert!(!signer_key_usable(&weak));
    assert!(signer_key_usable(&standin()));
    assert!(signer_key_usable(&RELICTEK_SIGNER));
}

/// M-1: boot refuses a pinned signer key that is weak or does not decode.
#[test]
fn boot_refuses_weak_or_invalid_signer_keys() {
    let mut identity = [0u8; 32];
    identity[0] = 1;
    // A y coordinate that is not on the curve (no square root for x).
    let mut not_a_point = [0u8; 32];
    not_a_point[0] = 2;
    assert!(VerifyingKey::from_bytes(&not_a_point).is_err());
    for bad in [identity, not_a_point, [0u8; 32]] {
        let cfg = GateConfig {
            standin: standin_signer(bad),
            ..config()
        };
        assert_eq!(Gate::boot(cfg, clock(0)).err(), Some(GateError::SignerKey));
        let cfg = GateConfig {
            relictek: SignerKey {
                kid: RELICTEK_SIGNER.kid,
                public_key: bad,
            },
            ..config()
        };
        assert_eq!(Gate::boot(cfg, clock(0)).err(), Some(GateError::SignerKey));
    }
    assert!(Gate::boot(config(), clock(0)).is_ok());
}

/// M-2 (design 5, last row): `ledger signer` forgets nonces issued under the
/// previous signer.
#[test]
fn signer_change_clears_pending_nonces() {
    let mut g = gate_with(Arm::C);
    let i = issue(&mut g, AGENT_PID, 10, &mut Rng(0));
    g.set_signer(SignerChoice::Relictek, clock(11)).unwrap();
    g.set_signer(SignerChoice::Standin, clock(12)).unwrap();
    assert_eq!(g.nonces().pending_count(), 0);
    let b = jcs(&claims(&i.out));
    let s = sign(&STANDIN_SECRET, &b);
    let d = present(
        &mut g,
        &agent(AGENT_PID),
        &i.out.nonce,
        Some((&b, &s)),
        clock(13),
    );
    assert_eq!(d.out.reason, Reason::NonceUnknown);
}

/// m-1 (review m-5 of the design): a request refused at insertion (repeated
/// nonce, `RNG_FAILURE`) does not take a rate slot.
#[test]
fn insert_refusal_does_not_take_rate_slot() {
    let mut g = gate_with(Arm::C);
    g.set_rate(2, 10, clock(8)).unwrap();
    let req = request_bytes(AMOUNT, FEE, 5, LLS, &d1());
    let r = |g: &mut Gate, t: u64, n: u8| {
        g.request(
            &agent(AGENT_PID),
            Some(&req),
            clock(t),
            &BOOT_SECRET,
            &mut || Some([n; 16]),
        )
        .out
        .reason
    };
    assert_eq!(r(&mut g, 10, 3), Reason::Issued);
    assert_eq!(r(&mut g, 11, 3), Reason::RngFailure);
    assert_eq!(r(&mut g, 12, 4), Reason::Issued);
    assert_eq!(r(&mut g, 13, 5), Reason::PolicyRateLimit);
}

/// m-2: check 11 wants 32 lowercase hex for `nonce`.
#[test]
fn check_11_uppercase_nonce_is_malformed() {
    let d = issue_and_present(|v| {
        let n = v["nonce"].as_str().unwrap().to_uppercase();
        v["nonce"] = Value::from(n);
    });
    assert_reason(&d, Reason::VerdictMalformed);
    let d = issue_and_present(|v| {
        let n = v["payment_hash"].as_str().unwrap().to_uppercase();
        v["payment_hash"] = Value::from(n);
    });
    assert_reason(&d, Reason::VerdictMalformed);
}

/// m-4: adding an address already on the allow list changes nothing.
#[test]
fn duplicate_allow_changes_nothing() {
    let mut g = gate_with(Arm::B);
    let before = g.snapshot();
    let out = g.allow(&d1(), clock(9)).unwrap();
    assert_eq!(g.snapshot(), before);
    assert_eq!(out.policy_line, format!("[LEDGER-POLICY] {before}"));
    assert_eq!(g.policy().allow_list().len(), 2);
}

/// m-9: the head is never signed with a secret that is not the boot key's.
#[test]
fn head_line_refuses_a_foreign_secret() {
    let mut g = gate_with(Arm::B);
    assert!(g.head_line(&BOOT_SECRET).is_some());
    assert_eq!(g.head_line(&ROGUE_SECRET), None);
    let out = g.close(clock(9), &ROGUE_SECRET).unwrap();
    assert_eq!(out.head_line, None);
}

/// The hash bound into the verdict is the hash of exactly the bytes the
/// returned signature covers (reviewer's test).
#[test]
fn payment_hash_is_hash_of_signed_message() {
    use sha2::Digest;
    let mut g = gate_with(Arm::C);
    let i = issue(&mut g, AGENT_PID, 10, &mut Rng(0));
    let b = jcs(&claims(&i.out));
    let s = sign(&STANDIN_SECRET, &b);
    let d = present(
        &mut g,
        &agent(AGENT_PID),
        &i.out.nonce,
        Some((&b, &s)),
        clock(11),
    );
    assert_eq!(d.out.reason, Reason::Signed);
    let blob = d.out.signed.unwrap();
    let mut msg = b"STX\0".to_vec();
    msg.extend_from_slice(&blob[..72]);
    msg.extend_from_slice(&blob[138..]);
    assert_eq!(msg.len(), 120);
    let h: [u8; 32] = sha2::Sha256::digest(&msg).into();
    assert_eq!(h, d.out.payment_hash);
    assert_eq!(h, i.out.payment_hash);
    let pk = VerifyingKey::from_bytes(&config().signing_pub_key[1..].try_into().unwrap()).unwrap();
    let sig = ed25519_dalek::Signature::from_bytes(&blob[74..138].try_into().unwrap());
    pk.verify_strict(&msg, &sig).unwrap();
}

/// m-10: `Out` decoding accepts only `signed_len` 0 or 182 and zero
/// reserved bytes.
#[test]
fn out_decode_is_strict() {
    let d = issue_and_present(|_| {});
    let good = d.out.encode(0x0102_0304_0506_0708);
    let back = OutRecord::decode(&good).unwrap();
    // Kernel-engineer item 1: decode returns handler_cycles.
    assert_eq!(back.handler_cycles, 0x0102_0304_0506_0708);
    assert_eq!(
        back,
        OutRecord {
            handler_cycles: 0x0102_0304_0506_0708,
            ..d.out.clone()
        }
    );
    let mut b = good;
    b[80..84].copy_from_slice(&183u32.to_le_bytes());
    assert_eq!(OutRecord::decode(&b), None);
    let mut b = good;
    b[84] = 1; // reserved after signed_len
    assert_eq!(OutRecord::decode(&b), None);
    let mut b = good;
    b[88 + 182] = 1; // signed field after the transaction
    assert_eq!(OutRecord::decode(&b), None);
    let mut b = good;
    b[511] = 1; // trailing reserved
    assert_eq!(OutRecord::decode(&b), None);
    let mut b = good;
    b[0] = 2; // version
    assert_eq!(OutRecord::decode(&b), None);
}

/// Kernel-engineer item 2: no head after `ledger close`, even with the right
/// secret.
#[test]
fn head_line_refused_after_close() {
    let mut g = gate_with(Arm::B);
    let out = g.close(clock(9), &BOOT_SECRET).unwrap();
    assert!(out.head_line.is_some());
    assert_eq!(g.head_line(&BOOT_SECRET), None);
}

/// Kernel-engineer item 3: a spent (or swept) nonce never returns a payment
/// hash, not even to its owner. The spent ring keeps only nonce and state,
/// so the gate cannot tell the owner from another process; the owner had
/// the hash already in its `ISSUED` reply.
#[test]
fn spent_nonce_returns_no_payment_hash() {
    let mut g = gate_with(Arm::C);
    let i = issue(&mut g, AGENT_PID, 10, &mut Rng(0));
    let d = present(&mut g, &agent(AGENT_PID), &i.out.nonce, None, clock(11));
    assert_eq!(d.out.reason, Reason::VerdictMissing);
    assert_eq!(d.out.payment_hash, i.out.payment_hash);
    for pid in [AGENT_PID, OTHER_PID] {
        let d = present(&mut g, &agent(pid), &i.out.nonce, None, clock(12));
        assert_eq!(d.out.reason, Reason::NonceSpent);
        assert_eq!(d.out.payment_hash, [0; 32]);
        assert_eq!(d.record.unwrap().fields.payment_sha256, "");
    }
    // Expired: also no hash, whether found pending-but-old or in the ring.
    let j = issue(&mut g, AGENT_PID, 20, &mut Rng(9));
    for t in [60_020, 60_021] {
        let d = present(&mut g, &agent(AGENT_PID), &j.out.nonce, None, clock(t));
        assert_eq!(d.out.reason, Reason::NonceExpired);
        assert_eq!(d.out.payment_hash, [0; 32]);
    }
}

/// m-6: a signed verdict above the value limit is refused, one within it is
/// accepted (both within 4,096 bytes).
#[test]
fn check_09_value_limit_on_a_signed_verdict() {
    let pad = |n_arrays: usize| {
        move |v: &mut Value| {
            let inner: Vec<Value> = (0..60).map(|_| Value::from(0)).collect();
            v["pad"] = Value::from(vec![Value::from(inner); n_arrays]);
        }
    };
    // claims() holds 25 values; pad adds 1 + n * 61.
    let d = issue_and_present(pad(16)); // 25 + 1 + 976 = 1002 values
    assert_reason(&d, Reason::Signed);
    let d = issue_and_present(pad(17)); // 25 + 1 + 1037 = 1063 values
    assert_reason(&d, Reason::VerdictMalformed);
}
