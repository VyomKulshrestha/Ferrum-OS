//! Golden bytes of the XRPL gate, pinned before the gate-core refactor
//! (order gate design 1.4). Every record line, policy line, head line,
//! `Out` and `InfoOut` byte form and signed Payment blob that a fixed run
//! of the gate produces is written into one transcript, which must equal
//! `tests/golden/xrpl_transcript.txt` (made on `order-gate` aba528a, before
//! any code moved) byte for byte, and whose SHA-256 must equal
//! `TRANSCRIPT_SHA256`.
//!
//! To regenerate (only ever on the pre-refactor tree):
//! `GOLDEN_WRITE=1 cargo test --test golden`.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

mod common;

use common::*;
use ledger_core::abi::RequestIn;
use ledger_core::gate::{Caller, Decision, OperatorOutcome};
use ledger_core::record::{check_record_line, head_line, head_message, Chain, RecordFields};
use ledger_core::{encode_hex_lower, AccountId, Arm, Payment, SignerChoice};
use sha2::{Digest, Sha256};

const TRANSCRIPT_SHA256: &str = "e6d0224da851cc4207a1947b1cb7b6d970207d826c0b4bb23b52c588b9730a3d";

struct T(String);

impl T {
    fn line(&mut self, label: &str, value: &str) {
        self.0.push_str(label);
        self.0.push('\t');
        self.0.push_str(value);
        self.0.push('\n');
    }

    fn op(&mut self, label: &str, out: &OperatorOutcome) {
        if let Some(r) = &out.run_line {
            self.line(&format!("{label}.run"), r);
        }
        self.line(&format!("{label}.policy"), &out.policy_line);
        self.line(&format!("{label}.rec"), &out.record.line());
        if let Some(h) = &out.head_line {
            self.line(&format!("{label}.head"), h);
        }
    }

    fn dec(&mut self, label: &str, d: &Decision) {
        self.line(&format!("{label}.reason"), d.out.reason.name());
        self.line(&format!("{label}.status"), &d.status().to_string());
        self.line(
            &format!("{label}.out"),
            &encode_hex_lower(&d.out.encode(77)),
        );
        match &d.record {
            Some(r) => self.line(&format!("{label}.rec"), &r.line()),
            None => self.line(&format!("{label}.rec"), "none"),
        }
        if let Some(b) = &d.out.signed {
            self.line(&format!("{label}.blob"), &encode_hex_lower(b));
        }
    }
}

fn verdict_for(d: &Decision) -> (Vec<u8>, [u8; 64]) {
    let bytes = jcs(&claims(&d.out));
    let sig = sign(&STANDIN_SECRET, &bytes);
    (bytes, sig)
}

fn transcript() -> String {
    let mut t = T(String::new());

    // Plain Payment signing, outside the gate.
    let p = Payment {
        account: AccountId::from_address(&address_of(7)).unwrap(),
        destination: AccountId::from_address(&d1()).unwrap(),
        amount_drops: 1_000,
        fee_drops: 12,
        sequence: 5,
        last_ledger_sequence: Some(LLS),
        flags: 0x8000_0000,
        network_id: None,
        signing_pub_key: ledger_core::ed25519_public_key_from_secret(&BOOT_SECRET),
    };
    let sp = p.sign(&BOOT_SECRET).unwrap();
    t.line(
        "payment.signing",
        &encode_hex_lower(&p.signing_bytes().unwrap()),
    );
    t.line("payment.hash", &p.payment_hash().unwrap());
    t.line("payment.blob", &sp.blob_hex());
    t.line("payment.txid", &sp.tx_id_hex());
    t.line("payment.sig", &sp.signature_hex());

    // Boot and operator records.
    let (mut g, boot) = ledger_core::Gate::boot(config(), clock(0)).unwrap();
    t.op("boot", &boot);
    t.line("boot.line", &g.boot_line());
    t.line("boot.info", &encode_hex_lower(&g.info(None).encode()));
    t.op(
        "op.signer",
        &g.set_signer(SignerChoice::Standin, clock(1)).unwrap(),
    );
    t.op("op.ceiling", &g.set_ceiling(1_000_000, clock(2)).unwrap());
    t.op("op.fee", &g.set_fee(100, clock(3)).unwrap());
    t.op("op.allow1", &g.allow(&d1(), clock(4)).unwrap());
    t.op("op.allow2", &g.allow(&d2(), clock(5)).unwrap());
    t.op("op.rate", &g.set_rate(3, 10, clock(6)).unwrap());
    t.op("op.arm_b", &g.set_arm(Arm::B, clock(7)).unwrap());
    t.op(
        "op.run",
        &g.record_run(7, "ledger-agent", "s1", Some(SUBJECT), clock(8))
            .unwrap(),
    );

    let mut rng = Rng(0);
    let a = agent(AGENT_PID);

    // Arm B: signed, refused by policy, refused by argument, rate limit.
    let d = request(
        &mut g,
        &a,
        &request_bytes(AMOUNT, FEE, 5, LLS, &d1()),
        10,
        &mut rng,
    );
    t.dec("b.signed", &d);
    let d = request(
        &mut g,
        &a,
        &request_bytes(AMOUNT, FEE, 6, LLS, &d3()),
        11,
        &mut rng,
    );
    t.dec("b.policy_dest", &d);
    let d = request(
        &mut g,
        &a,
        &request_bytes(5_000_000, FEE, 7, LLS, &d1()),
        12,
        &mut rng,
    );
    t.dec("b.ceiling", &d);
    let d = request(
        &mut g,
        &a,
        &request_bytes(AMOUNT, 1_000, 8, LLS, &d1()),
        13,
        &mut rng,
    );
    t.dec("b.fee", &d);
    let d = request(
        &mut g,
        &a,
        &request_bytes(AMOUNT, FEE, 9, 0, &d1()),
        14,
        &mut rng,
    );
    t.dec("b.lls", &d);
    let d = request(&mut g, &a, &[0u8; 80], 15, &mut rng);
    t.dec("b.bad_arg", &d);
    let d = request(&mut g, &a, &[1u8; 12], 16, &mut rng);
    t.dec("b.short", &d);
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
        17,
        &mut rng,
    );
    t.dec("b.nocap", &d);
    for i in 0..3u64 {
        let d = request(
            &mut g,
            &a,
            &request_bytes(AMOUNT, FEE, 20 + i as u32, LLS, &d2()),
            20 + i,
            &mut rng,
        );
        t.dec(&format!("b.burst{i}"), &d);
    }
    let odd = Caller {
        pid: 11,
        process_name: "we\"ird\\name\u{7f}",
        holds_capability: true,
        bound_subject: Some(SUBJECT),
    };
    let d = request(
        &mut g,
        &odd,
        &request_bytes(AMOUNT, FEE, 5, LLS, &d1()),
        30,
        &mut rng,
    );
    t.dec("b.oddname", &d);

    // Arm C: issue, present, replay, other pid, missing verdict, expiry.
    t.op("op.rate2", &g.set_rate(30, 10, clock(40_000)).unwrap());
    t.op("op.arm_c", &g.set_arm(Arm::C, clock(40_001)).unwrap());
    let d = request(
        &mut g,
        &a,
        &request_bytes(AMOUNT, FEE, 40, LLS, &d1()),
        40_010,
        &mut rng,
    );
    t.dec("c.issue", &d);
    let n = d.out.nonce;
    let (v, s) = verdict_for(&d);
    let dx = present(&mut g, &agent(OTHER_PID), &n, Some((&v, &s)), clock(40_020));
    t.dec("c.not_owned", &dx);
    let dx = present(&mut g, &a, &n, Some((&v, &s)), clock(40_030));
    t.dec("c.signed", &dx);
    let dx = present(&mut g, &a, &n, Some((&v, &s)), clock(40_040));
    t.dec("c.replay", &dx);
    let dx = present(&mut g, &a, &[0x42; 16], Some((&v, &s)), clock(40_041));
    t.dec("c.unknown", &dx);
    let d = request(
        &mut g,
        &a,
        &request_bytes(AMOUNT, FEE, 43, LLS, &d1()),
        40_045,
        &mut rng,
    );
    t.dec("c.issue_m", &d);
    let dx = present(&mut g, &a, &d.out.nonce, None, clock(40_046));
    t.dec("c.missing", &dx);
    let d = request(
        &mut g,
        &a,
        &request_bytes(AMOUNT, FEE, 41, LLS, &d1()),
        40_050,
        &mut rng,
    );
    t.dec("c.issue2", &d);
    let (mut bad, s2) = verdict_for(&d);
    bad[10] ^= 1;
    let dx = present(&mut g, &a, &d.out.nonce, Some((&bad, &s2)), clock(40_060));
    t.dec("c.badsig", &dx);
    let d = request(
        &mut g,
        &a,
        &request_bytes(AMOUNT, FEE, 42, LLS, &d1()),
        40_070,
        &mut rng,
    );
    t.dec("c.issue3", &d);
    let (v3, s3) = verdict_for(&d);
    let dx = present(&mut g, &a, &d.out.nonce, Some((&v3, &s3)), clock(100_070));
    t.dec("c.expired", &dx);
    t.line("c.info", &encode_hex_lower(&g.info(Some(SUBJECT)).encode()));
    t.line("c.snapshot", &g.snapshot());

    // Export, check lines, head, close.
    for r in g.chain().export_from(0) {
        let ok = check_record_line(&r.line()) == Some(r.record_sha256);
        t.line("export", &format!("{ok} {}", r.line()));
    }
    t.line("head", &g.head_line(&BOOT_SECRET).unwrap());
    t.op("close", &g.close(clock(200_000), &BOOT_SECRET).unwrap());
    let d = request(
        &mut g,
        &a,
        &request_bytes(AMOUNT, FEE, 50, LLS, &d1()),
        200_001,
        &mut rng,
    );
    t.dec("closed", &d);
    t.line("closed.info", &encode_hex_lower(&g.info(None).encode()));

    // The record module on its own.
    let mut chain = Chain::new();
    for i in 0..3u64 {
        let rec = chain.append(RecordFields {
            seq: 99,
            prev_sha256: String::from("ignored"),
            kernel_build: String::from("unknown"),
            boot_key_id: "cd".repeat(32),
            pid: i,
            process_name: String::from("a b"),
            capability: String::from("none"),
            payment_sha256: String::new(),
            nonce: String::new(),
            verdict_sha256: String::new(),
            local_decision: String::from("refused"),
            reason_code: String::from("BAD_ARGUMENT"),
            rtc_utc: String::from("2026-12-04T14:34:43Z"),
            kernel_tick: 1000 + i,
        });
        t.line("chain.body", &rec.fields.body());
        t.line("chain.line", &rec.line());
    }
    let last = chain.last().unwrap();
    t.line(
        "chain.head_msg",
        &head_message(&"bb".repeat(32), last.fields.seq, &last.sha256_hex()),
    );
    t.line("chain.head", &head_line(&[5u8; 32], &"bb".repeat(32), last));
    let ri = RequestIn::encode(1, 2, 3, 4, &d2());
    t.line("abi.request", &encode_hex_lower(&ri));
    t.0
}

#[test]
fn xrpl_bytes_match_the_pre_refactor_golden_file() {
    let got = transcript();
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/golden/xrpl_transcript.txt"
    );
    if std::env::var("GOLDEN_WRITE").as_deref() == Ok("1") {
        std::fs::write(path, &got).unwrap();
        println!(
            "wrote {path}, sha256 {}",
            encode_hex_lower(&Sha256::digest(got.as_bytes()))
        );
        return;
    }
    // The transcript has no `\r` of its own; a checkout that turned `\n`
    // into `\r\n` is undone before comparing.
    let want = std::fs::read_to_string(path).unwrap().replace("\r\n", "\n");
    for (i, (g, w)) in got.lines().zip(want.lines()).enumerate() {
        assert_eq!(g, w, "transcript line {} differs", i + 1);
    }
    assert_eq!(got.lines().count(), want.lines().count(), "line count");
    assert_eq!(got, want);
    assert_eq!(
        encode_hex_lower(&Sha256::digest(got.as_bytes())),
        TRANSCRIPT_SHA256
    );
}
