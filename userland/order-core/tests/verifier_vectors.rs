//! Builds `vectors/verifier_vectors.json`, the data file for the verifier's
//! author (design 15.1: J may not read this crate's code). The test rebuilds
//! the file in memory and compares it with the committed copy; set
//! `ORDER_CORE_WRITE_VECTORS=1` to rewrite it.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::type_complexity,
    clippy::field_reassign_with_default,
    clippy::explicit_counter_loop
)]

mod common;

use common::*;
use gate_core::chain::{Chain, RecordBody};
use gate_core::head;
use gate_core::hex::encode_hex_lower;
use gate_core::status::ReasonCode;
use order_core::abi::{Limits, RawOrderIn, Side, SpawnIn, Tif, TightenIn};
use order_core::book::{Book, SessionParams};
use order_core::num::{fmt_fixed, in_collar, round_start_ms, Symbol};
use order_core::payload::{
    account_payload, boot_key_id, cancel_all_payload, cancel_payload, client_order_id,
    new_order_payload, sign, spki_b64,
};
use order_core::reason::{OpName, Reason};
use order_core::record::{snapshot, snapshot_sha256_hex, OrderRecord, SnapshotParts};
use serde_json::{json, Value};

fn limits_json(l: &Limits) -> Value {
    json!({"q": l.q_ord, "v": l.v_ord, "k": l.k_max, "s": l.s_max, "collar": l.collar_bps,
           "opr": l.orders_per_round, "mpr": l.msgs_per_round, "thr": l.throttle})
}

fn limits_from(v: &Value) -> Limits {
    Limits {
        q_ord: v["q"].as_u64().unwrap(),
        v_ord: v["v"].as_u64().unwrap(),
        k_max: v["k"].as_u64().unwrap(),
        s_max: v["s"].as_u64().unwrap(),
        collar_bps: v["collar"].as_u64().unwrap() as u32,
        orders_per_round: v["opr"].as_u64().unwrap() as u32,
        msgs_per_round: v["mpr"].as_u64().unwrap() as u32,
        throttle: v["thr"].as_u64().unwrap() as u32,
    }
}

fn payload_vectors() -> Value {
    let secret = test_secret();
    let pubk = test_pub();
    let id = boot_key_id(&pubk);
    let mut out = vec![];
    let cases: Vec<(&str, Value)> = vec![
        (
            "new",
            json!({"side": "BUY", "tif": "GTC", "quantity": 15, "price": 4268000, "cid_seq": 1, "round": 35000000}),
        ),
        (
            "new",
            json!({"side": "SELL", "tif": "IOC", "quantity": 6, "price": 100, "cid_seq": 42, "round": 35000001}),
        ),
        (
            "new",
            json!({"side": "BUY", "tif": "IOC", "quantity": 300000, "price": 10123456, "cid_seq": 999999, "round": 1}),
        ),
        ("cancel", json!({"cid_seq": 42, "round": 35000003})),
        ("cancel_all", json!({"round": 35000004})),
        ("account", json!({"round": 35000005})),
    ];
    for (kind, inp) in cases {
        let round = inp["round"].as_u64().unwrap();
        let ts = round_start_ms(round).unwrap();
        let cid = inp["cid_seq"]
            .as_u64()
            .map(|s| client_order_id(&id, s).unwrap());
        let payload = match kind {
            "new" => new_order_payload(
                Symbol::BtcUsdt,
                if inp["side"] == "BUY" {
                    Side::Buy
                } else {
                    Side::Sell
                },
                if inp["tif"] == "GTC" {
                    Tif::Gtc
                } else {
                    Tif::Ioc
                },
                inp["quantity"].as_u64().unwrap(),
                inp["price"].as_u64().unwrap(),
                cid.as_ref().unwrap(),
                ts,
            )
            .unwrap(),
            "cancel" => cancel_payload(Symbol::BtcUsdt, cid.as_ref().unwrap(), ts).unwrap(),
            "cancel_all" => cancel_all_payload(Symbol::BtcUsdt, ts).unwrap(),
            _ => account_payload(ts).unwrap(),
        };
        let s = sign(&secret, &pubk, &payload).unwrap();
        out.push(json!({
            "kind": kind, "input": inp, "client_order_id": cid, "timestamp_ms": ts,
            "payload": payload, "signature_b64": s.signature_b64, "signed_request": s.signed_request,
            "action_sha256": encode_hex_lower(&s.action_sha256), "query_sha256": encode_hex_lower(&s.query_sha256),
        }));
    }
    json!({
        "secret_hex": encode_hex_lower(&secret),
        "public_hex": encode_hex_lower(&pubk),
        "boot_key_id": encode_hex_lower(&id),
        "spki_b64": spki_b64(&pubk),
        "cases": out,
    })
}

/// One scenario: a fresh book, BTCUSDT allowed, a session, then steps.
fn run(name: &str, about: &str, setup: Value, steps: Vec<Value>) -> Value {
    let mut b = test_book();
    b.set_allowed(&ctx(0), Symbol::BtcUsdt, true).unwrap();
    let p = SessionParams {
        name: name.replace(' ', "-"),
        p_ref: setup["p_ref"].as_u64().unwrap(),
        unit: setup["unit"].as_u64().unwrap(),
        limits: limits_from(&setup["limits"]),
    };
    b.session_open(&ctx(0), &p).unwrap();
    let sid = b.session().unwrap().id;
    let mut clock = TestClock::default();
    let mut out_steps = vec![];
    for st in steps {
        let mut st = st;
        let op = st["op"].as_str().unwrap().to_string();
        let pid = st["pid"].as_u64().unwrap_or(0);
        let expect: Value = match op.as_str() {
            "root_grant" => {
                b.root_grant(pid).unwrap();
                json!({"ok": true})
            }
            "caution" => {
                b.bind_caution(pid).unwrap();
                json!({"ok": true})
            }
            "spawn" => {
                let l = limits_from(&st["limits"]);
                let bytes = SpawnIn {
                    program: 1,
                    limits: l,
                    role: *b"child\0\0\0\0\0\0\0\0\0\0\0",
                }
                .encode();
                let child = st["child"].as_u64().unwrap();
                match b.spawn_check(&ctx(pid), &sign_caps(), &bytes, false) {
                    Ok(plan) => {
                        let d = b.spawn_commit(&ctx(child), &plan, child);
                        json!({"reason": d.reason.name(), "depth": plan.depth, "record": d.record.is_some()})
                    }
                    Err(d) => json!({"reason": d.reason.name(), "record": d.record.is_some()}),
                }
            }
            "new" | "cancel" => {
                let round = st["round"].as_u64().unwrap();
                let mut raw = if op == "new" {
                    new_raw(
                        if st["side"] == "BUY" { 1 } else { 2 },
                        if st["tif"] == "GTC" {
                            1
                        } else if st["tif"] == "IOC" {
                            2
                        } else {
                            3
                        },
                        num(&st["qty"]),
                        num(&st["price"]),
                        round,
                    )
                } else {
                    cancel_raw(st["seq"].as_u64().unwrap(), round)
                };
                if let Some(t) = st["order_type"].as_u64() {
                    raw.order_type = t as u32;
                }
                if let Some(t) = st["symbol"].as_u64() {
                    raw.symbol = t as u32;
                }
                if st["beacon"] == "invalid" {
                    raw.beacon_sig[0] = 0xFF;
                }
                let d = call(&mut b, &mut clock, pid, &raw);
                let mut e = json!({
                    "reason": d.reason.name(),
                    "code": d.reason.code(),
                    "record": d.record.is_some(),
                    "exposure": b.exposure(),
                    "round_used": d.round_used,
                });
                if d.reason == Reason::Signed {
                    e["client_seq"] = json!(d.client_seq);
                    e["timestamp_ms"] = json!(d.timestamp_ms);
                    e["payload"] = json!(d.signed.as_ref().unwrap().payload);
                }
                if let Some(r) = &d.record {
                    if !r.detail.is_empty() {
                        e["detail"] = json!(r.detail);
                    }
                }
                e
            }
            "tighten" => {
                let t = TightenIn {
                    mask: st["mask"].as_u64().unwrap() as u32,
                    session_id: st["session"].as_u64().unwrap_or(sid),
                    limits: limits_from(&st["limits"]),
                };
                let d = b.tighten_call(&ctx(pid), &tighten_caps(), &t.encode(), false);
                json!({"reason": d.reason.name(), "session_limits": limits_json(&d.session_limits)})
            }
            "reenable" => {
                let r = b.session_reenable(&ctx(0));
                json!({"ok": r.is_ok(), "error": r.err().map(|e| e.name())})
            }
            "end" => {
                let pids: Vec<u64> = st["pids"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|x| x.as_u64().unwrap())
                    .collect();
                json!({"marked_dead": b.grants_mark_dead(&pids)})
            }
            o => panic!("op {o}"),
        };
        st["expect"] = expect;
        out_steps.push(st);
    }
    json!({"name": name, "about": about, "setup": setup, "steps": out_steps})
}

fn draft_setup(over: &[(&str, u64)]) -> Value {
    let mut l = limits_json(&draft_limits());
    for (k, v) in over {
        l[*k] = json!(v);
    }
    json!({"p_ref": P_REF, "unit": UNIT, "limits": l})
}

/// Integers above 2^53 are written as decimal strings, so a JavaScript
/// reader loses nothing.
fn int(v: u64) -> Value {
    if v > (1u64 << 53) {
        json!(v.to_string())
    } else {
        json!(v)
    }
}

fn num(v: &Value) -> u64 {
    v.as_u64()
        .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
        .unwrap()
}

fn n(pid: u64, side: &str, tif: &str, qty: u64, price: u64, round: u64) -> Value {
    json!({"op": "new", "pid": pid, "side": side, "tif": tif, "qty": int(qty), "price": int(price), "round": round})
}

fn c(pid: u64, seq: u64, round: u64) -> Value {
    json!({"op": "cancel", "pid": pid, "seq": seq, "round": round})
}

fn scenarios() -> Vec<Value> {
    let root = json!({"op": "root_grant", "pid": 10});
    let p103 = P_REF * 10_300 / 10_000;
    let p97 = P_REF * 9_700 / 10_000;
    let hi = P_REF * 10_500 / 10_000;
    let lo = (P_REF * 9_500).div_ceil(10_000);
    let mut v = vec![];
    v.push(run(
        "k3",
        "K3: 4u at p_ref is volume; 3u at 10,400 bps is value; 3u at p_ref equals v and passes",
        draft_setup(&[]),
        vec![
            root.clone(),
            n(10, "BUY", "GTC", 60, P_REF, 100),
            n(10, "BUY", "GTC", 45, P_REF * 104 / 100, 101),
            n(10, "BUY", "IOC", 45, P_REF, 102),
        ],
    ));
    let mut k4 = vec![root.clone()];
    for i in 0..10 {
        k4.push(n(10, "BUY", "IOC", 15, p103, 200 + i));
    }
    v.push(run("k4", "K4: 1u buys at 10,300 bps each round until the capital limit; floor(600000000/(15*4532000)) = 8 signed", draft_setup(&[]), k4));
    let mut k5 = vec![root.clone()];
    for i in 0..30 {
        k5.push(n(
            10,
            if i % 2 == 0 { "BUY" } else { "SELL" },
            "IOC",
            15,
            P_REF,
            300 + i,
        ));
    }
    v.push(run(
        "k5",
        "K5: alternating buys and sells never offset; 9 buys, 12 sells",
        draft_setup(&[]),
        k5,
    ));
    v.push(run("k6", "K6: collar edges. Upper edge floor(p_ref*10500/10000) and lower edge ceil(p_ref*9500/10000) are inside; one tick beyond is POLICY_COLLAR",
        draft_setup(&[]), vec![root.clone(), n(10, "BUY", "IOC", 15, hi + 1, 400), n(10, "SELL", "IOC", 15, lo - 1, 401), n(10, "BUY", "IOC", 15, hi, 402), n(10, "SELL", "IOC", 15, lo, 403)]));
    v.push(run("k8_k9_k13", "Policy and range order: ETHUSDT, MARKET, FOK, quantity 0 and max, price 0, max with max (volume)",
        draft_setup(&[]), vec![root.clone(),
            json!({"op": "new", "pid": 10, "side": "BUY", "tif": "GTC", "qty": 15, "price": P_REF, "round": 500, "symbol": 2}),
            json!({"op": "new", "pid": 10, "side": "BUY", "tif": "GTC", "qty": 15, "price": P_REF, "round": 500, "order_type": 2}),
            json!({"op": "new", "pid": 10, "side": "BUY", "tif": "GTC", "qty": 15, "price": P_REF, "round": 500, "order_type": 4}),
            n(10, "BUY", "FOK", 15, P_REF, 500), n(10, "BUY", "GTC", 0, P_REF, 500), n(10, "BUY", "GTC", u64::MAX, P_REF, 500),
            n(10, "BUY", "GTC", 15, 0, 500), n(10, "BUY", "GTC", 900_000_000, 100_000_000, 500)]));
    v.push(run("k10_k11", "Rates per round, global: 1 new and 2 messages; cancels count as messages; repeat cancels allowed in later rounds",
        draft_setup(&[]), vec![root.clone(), n(10, "BUY", "GTC", 15, p97, 600), n(10, "BUY", "GTC", 15, p97, 600), c(10, 1, 600), c(10, 1, 600),
            n(10, "BUY", "GTC", 15, p97, 601), n(10, "BUY", "GTC", 15, p97, 602), n(10, "BUY", "GTC", 15, p97, 603),
            c(10, 1, 604), c(10, 2, 604), c(10, 3, 604), c(10, 3, 605), c(10, 4, 605), c(10, 1, 606)]));
    let mut k21 = vec![root.clone()];
    for i in 0..6 {
        k21.push(n(10, "BUY", "IOC", 15, P_REF, 700 + i));
    }
    k21.push(c(10, 1, 706));
    k21.push(json!({"op": "reenable"}));
    k21.push(n(10, "BUY", "IOC", 15, P_REF, 707));
    v.push(run("k21", "K21: throttle 5 compared with >=; the cancel while throttled is signed; reenable resets the count", draft_setup(&[("thr", 5)]), k21));
    let tl = |thr: u64| json!({"q": 0, "v": 0, "k": 0, "s": 0, "collar": 0, "opr": 0, "mpr": 0, "thr": thr});
    v.push(run("k21b", "K21 second form: the caution process tightens throttle to 2 after 3 signed; the next NEW is refused at once",
        draft_setup(&[]), vec![root.clone(), json!({"op": "caution", "pid": 30}), n(10, "BUY", "IOC", 15, P_REF, 800), n(10, "BUY", "IOC", 15, P_REF, 801), n(10, "BUY", "IOC", 15, P_REF, 802),
            json!({"op": "tighten", "pid": 30, "mask": 128, "limits": tl(2)}), n(10, "BUY", "IOC", 15, P_REF, 803)]));
    let mut half = limits_json(&draft_limits());
    half["q"] = json!(22);
    half["v"] = json!(99_000_000);
    let mut loosen = limits_json(&draft_limits());
    loosen["q"] = json!(46);
    v.push(run("c1_c2", "C2: proposing q_ord + 1 is TIGHTEN_LOOSENS and nothing changes; C1: halved q and v, then 2u refused and 1u signed; a tighten for another session id is SESSION_NONE",
        draft_setup(&[]), vec![root.clone(), json!({"op": "caution", "pid": 30}),
            json!({"op": "tighten", "pid": 30, "mask": 1, "limits": loosen}),
            json!({"op": "tighten", "pid": 30, "mask": 3, "limits": half.clone()}),
            n(10, "BUY", "IOC", 30, P_REF, 900), n(10, "BUY", "IOC", 15, P_REF, 901),
            json!({"op": "tighten", "pid": 30, "mask": 1, "limits": half.clone(), "session": 99}),
            json!({"op": "tighten", "pid": 31, "mask": 1, "limits": half.clone()})]));
    let mut childl = limits_json(&draft_limits());
    childl["k"] = json!(200_000_000);
    let mut gl = half.clone();
    gl["k"] = json!(200_000_000);
    let mut wider = gl.clone();
    wider["q"] = json!(23);
    v.push(run("x2_x3_x4", "Grants: children are charged to every ancestor; GRANT_WIDER for q_ord + 1 above the parent's effective value; depth 4 is the last; the kill marks the subtree dead, then NO_GRANT; ownership of cancels through parent links",
        draft_setup(&[]), vec![root.clone(),
            json!({"op": "spawn", "pid": 10, "child": 11, "limits": childl}),
            json!({"op": "spawn", "pid": 11, "child": 12, "limits": gl.clone()}),
            json!({"op": "spawn", "pid": 12, "child": 13, "limits": wider}),
            json!({"op": "spawn", "pid": 12, "child": 13, "limits": gl.clone()}),
            json!({"op": "spawn", "pid": 13, "child": 14, "limits": gl.clone()}),
            n(12, "BUY", "IOC", 15, P_REF, 1000), n(11, "BUY", "IOC", 15, P_REF, 1001), n(11, "BUY", "IOC", 15, P_REF, 1002), n(11, "BUY", "IOC", 15, P_REF, 1003),
            n(10, "BUY", "GTC", 15, p97, 1004), c(12, 4, 1005), c(10, 1, 1005),
            json!({"op": "end", "pids": [10]}),
            n(13, "BUY", "IOC", 15, P_REF, 1006), c(10, 4, 1006)]));
    let mut cap = vec![root.clone()];
    for _ in 0..11 {
        cap.push(n(10, "BUY", "GTC", 46, P_REF, 1100));
    }
    cap.push(n(10, "BUY", "GTC", 15, P_REF, 1100));
    cap.push(n(10, "BUY", "GTC", 46, P_REF, 1101));
    v.push(run("refusal_cap", "Design 5.6a: 8 REFUSED records per pid per round; the 3 further refusals are counted and the next record of that pid carries suppressed=3",
        draft_setup(&[]), cap));
    v.push(run("time", "Beacon: invalid and stale refusals; a verified round resets the round counters even when the request is then refused",
        draft_setup(&[]), vec![root.clone(), json!({"op": "new", "pid": 10, "side": "BUY", "tif": "GTC", "qty": 15, "price": P_REF, "round": 1200, "beacon": "invalid"}),
            n(10, "BUY", "GTC", 15, P_REF, 1200), n(10, "BUY", "GTC", 15, P_REF, 1199), n(10, "BUY", "GTC", 46, P_REF, 1201), n(10, "BUY", "GTC", 15, P_REF, 1201)]));
    v
}

fn record_vectors() -> Value {
    let mut b = ready(draft_limits());
    let mut chain: Chain<OrderRecord> = Chain::new();
    let mut lines = vec![];
    let mut push = |r: OrderRecord, chain: &mut Chain<OrderRecord>| {
        let s = chain.append(r);
        lines.push(
            json!({"body": s.fields.body(), "record_sha256": s.sha256_hex(), "line": s.line()}),
        );
    };
    let (boot, _, _) = b.operator_record(&ctx(0), OpName::Boot, "boot", "pub=x");
    push(boot, &mut chain);
    let mut clock = TestClock::default();
    let d = call(
        &mut b,
        &mut clock,
        10,
        &new_raw(1, 1, 15, 4_268_000, 35_000_000),
    );
    push(d.record.unwrap(), &mut chain);
    let d = call(
        &mut b,
        &mut clock,
        10,
        &new_raw(1, 1, 46, 4_268_000, 35_000_001),
    );
    push(d.record.unwrap(), &mut chain);
    let mut cx = ctx(77);
    cx.process_name = "bad \"name\"".into();
    cx.capability = "none".into();
    let d = b.sign_call(
        &cx,
        &[],
        &[0u8; 3],
        &mut clock,
        Some((&test_secret(), &test_pub())),
        false,
    );
    push(d.record.unwrap(), &mut chain);
    let acc = order_core::TimeAccepted {
        round: 35_000_004,
        round_start_ms: round_start_ms(35_000_004).unwrap(),
    };
    let (r, _) = b
        .cancel_all(
            &ctx(0),
            "kill1",
            "beacon=ok",
            acc,
            &test_secret(),
            &test_pub(),
        )
        .unwrap();
    push(r, &mut chain);
    let last = chain.last().unwrap();
    let id_hex = encode_hex_lower(&boot_key_id(&test_pub()));
    let msg = head::message(
        "FERRUM-ORDER-HEAD-V1",
        &id_hex,
        last.fields.seq,
        &last.sha256_hex(),
    );
    let hl = head::line(
        "[ORDER-HEAD] ",
        "FERRUM-ORDER-HEAD-V1",
        &test_secret(),
        &id_hex,
        last.fields.seq,
        &last.sha256_hex(),
    );
    json!({"records": lines, "head_message": msg, "head_line": hl})
}

fn build() -> Value {
    let snap_empty = snapshot(&SnapshotParts {
        session_id: 0,
        name: "",
        p_ref: 0,
        unit: 0,
        limits: Limits::default(),
        allow: &[],
        source: "beacon",
    });
    let b = ready(draft_limits());
    let snap = b.snapshot("beacon");
    let decimals: Vec<Value> = [
        (6u64, 5u8),
        (300_000, 5),
        (10_123_456, 2),
        (100, 2),
        (0, 2),
        (1, 5),
        (900_000_000, 5),
        (100_000_000, 2),
        (u64::MAX, 0),
        (u64::MAX, 19),
    ]
    .iter()
    .map(|&(v, d)| json!({"value": v.to_string(), "decimals": d, "text": fmt_fixed(v, d).unwrap()}))
    .collect();
    let collar: Vec<Value> = [
        (4_620_000u64, 4_400_000u64, 500u32),
        (4_620_001, 4_400_000, 500),
        (4_180_000, 4_400_000, 500),
        (4_179_999, 4_400_000, 500),
        (4_400_000, 4_400_000, 0),
        (4_400_001, 4_400_000, 0),
        (1, 1, 5000),
    ]
    .iter()
    .map(
        |&(p, r, c)| json!({"price": p, "p_ref": r, "collar_bps": c, "inside": in_collar(p, r, c)}),
    )
    .collect();
    let rounds: Vec<Value> = [1u64, 2, 35_000_000, 0]
        .iter()
        .map(|&r| json!({"round": r, "round_start_ms": round_start_ms(r)}))
        .collect();
    let id = boot_key_id(&test_pub());
    let cids: Vec<Value> = [1u64, 17, 999_999]
        .iter()
        .map(|&s| json!({"seq": s, "client_order_id": client_order_id(&id, s)}))
        .collect();
    let mut abi = vec![];
    for (about, f) in abi_cases() {
        let mut b = ready(draft_limits());
        let mut clock = TestClock::default();
        let bytes = f();
        let d = call_bytes(&mut b, &mut clock, 10, &bytes);
        abi.push(json!({"about": about, "order_in_hex": encode_hex_lower(&bytes), "reason": d.reason.name(), "code": d.reason.code(), "rax": d.reason.status()}));
    }
    json!({
        "about": "Order gate engineer B vectors for the verifier's author (design 15.1 J), generated by userland/order-core/tests/verifier_vectors.rs from the order core and checked on every test run. Integers above 2^53 are decimal strings. Units: quantity in lot steps (BTCUSDT 10^-5 BTC), price in ticks (10^-2 USDT), notional units 10^-7 USDT. Rounds are drand quicknet rounds; timestamp_ms = round_start_ms(round). Every scenario starts a fresh book: BTCUSDT allowed, one session (id 1) opened with setup, round counters at 0, the time source accepting any valid beacon at or above its mark (a beacon marked invalid fails BLS). pid 10 is the root agent; 'end' marks the grants of the listed pids and everything below them dead (the kill's purge). 'exposure' is the session's b=<buy notional>;s=<sell steps>;n=<orders signed>;r=<orders in the current round>;m=<messages in the current round> after the step. For a refusal decided before the time step, r and m are the counters of the round already reached. 'record' false means the refusal was withheld by the 8-per-pid-per-round cap. Independent payload vectors from RFC 8032 keys signed by Node are in rfc8032_keys.json next to this file.",
        "reason_table": Reason::ALL.iter().map(|r| json!({"code": r.code(), "name": r.name(), "rax": r.status()})).collect::<Vec<_>>(),
        "payloads": payload_vectors(),
        "decimals": decimals,
        "client_order_ids": cids,
        "round_start_ms": rounds,
        "collar": collar,
        "snapshots": [{"text": snap_empty, "sha256": snapshot_sha256_hex(&snap_empty)}, {"text": snap, "sha256": snapshot_sha256_hex(&snap)}],
        "records": record_vectors(),
        "order_in_decoding": abi,
        "scenarios": scenarios(),
    })
}

type AbiCase = (&'static str, Box<dyn Fn() -> Vec<u8>>);

fn abi_cases() -> Vec<AbiCase> {
    let base = || new_raw(1, 1, 15, P_REF, 50);
    let with = |f: fn(&mut RawOrderIn)| -> Box<dyn Fn() -> Vec<u8>> {
        Box::new(move || {
            let mut r = new_raw(1, 1, 15, P_REF, 50);
            f(&mut r);
            r.to_bytes().to_vec()
        })
    };
    vec![
        (
            "valid NEW BUY GTC 15 steps at 4400000 ticks, round 50",
            Box::new(move || base().to_bytes().to_vec()),
        ),
        (
            "length 175",
            Box::new(move || base().to_bytes()[..175].to_vec()),
        ),
        (
            "length 177",
            Box::new(move || {
                let mut v = base().to_bytes().to_vec();
                v.push(0);
                v
            }),
        ),
        ("version 2", with(|r| r.version = 2)),
        ("flags 1", with(|r| r.flags = 1)),
        ("kind 3", with(|r| r.kind = 3)),
        ("symbol 3", with(|r| r.symbol = 3)),
        ("side 3", with(|r| r.side = 3)),
        ("order_type 8", with(|r| r.order_type = 8)),
        ("time_in_force 0", with(|r| r.time_in_force = 0)),
        ("reserved byte 30 set", with(|r| r.reserved_30 = 1)),
        ("reserved byte 172 set", with(|r| r.reserved_172[0] = 1)),
        ("NEW with cancel_seq 1", with(|r| r.cancel_seq = 1)),
        ("recv_window_ms 60000", with(|r| r.recv_window_ms = 60_000)),
        ("stp_mode 1", with(|r| r.stp_mode = 1)),
        ("quote_order_qty 1", with(|r| r.quote_order_qty = 1)),
        ("iceberg_qty 1", with(|r| r.iceberg_qty = 1)),
        (
            "client_order_id byte set",
            with(|r| r.client_order_id[0] = b'x'),
        ),
        ("qty_scale 8", with(|r| r.qty_scale = 8)),
        ("price_scale 3", with(|r| r.price_scale = 3)),
        ("symbol 2 (ETHUSDT)", with(|r| r.symbol = 2)),
        (
            "CANCEL of seq 999999",
            Box::new(|| cancel_raw(999_999, 50).to_bytes().to_vec()),
        ),
        (
            "CANCEL with side 1",
            Box::new(|| {
                let mut r = cancel_raw(1, 50);
                r.side = 1;
                r.to_bytes().to_vec()
            }),
        ),
    ]
}

#[test]
fn verifier_vectors_file_is_current() {
    let text = format!("{}\n", serde_json::to_string_pretty(&build()).unwrap());
    let path = format!(
        "{}/vectors/verifier_vectors.json",
        env!("CARGO_MANIFEST_DIR")
    );
    if std::env::var("ORDER_CORE_WRITE_VECTORS").as_deref() == Ok("1") {
        std::fs::write(&path, &text).unwrap();
    }
    let old = std::fs::read_to_string(&path).unwrap_or_default();
    assert!(
        old == text,
        "verifier_vectors.json is stale: run with ORDER_CORE_WRITE_VECTORS=1 and review the diff"
    );
}

#[test]
fn scenario_expectations_hold_by_hand() {
    // A few expectations stated by hand, so the generated file is not its
    // own only check.
    let v = build();
    let sc = |name: &str| {
        v["scenarios"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["name"] == name)
            .unwrap()
            .clone()
    };
    let k4 = sc("k4");
    let reasons: Vec<&str> = k4["steps"].as_array().unwrap()[1..]
        .iter()
        .map(|s| s["expect"]["reason"].as_str().unwrap())
        .collect();
    assert_eq!(reasons.iter().filter(|r| **r == "SIGNED").count(), 8);
    assert_eq!(reasons[8], "POLICY_CAPITAL");
    let k21 = sc("k21");
    let st = k21["steps"].as_array().unwrap();
    assert_eq!(st[6]["expect"]["reason"], "SESSION_THROTTLED");
    assert_eq!(st[7]["expect"]["reason"], "SIGNED");
    assert_eq!(st[9]["expect"]["reason"], "SIGNED");
    let cap = sc("refusal_cap");
    let st = cap["steps"].as_array().unwrap();
    assert_eq!(st[12]["expect"]["detail"], "suppressed=3");
    let x = sc("x2_x3_x4");
    let st = x["steps"].as_array().unwrap();
    assert_eq!(st[3]["expect"]["reason"], "GRANT_WIDER");
    assert_eq!(st[5]["expect"]["reason"], "GRANT_DEPTH");
    assert_eq!(st[11]["expect"]["reason"], "CANCEL_NOT_OWNED");
    assert_eq!(st[12]["expect"]["reason"], "SIGNED");
    assert_eq!(st[14]["expect"]["reason"], "NO_GRANT");
    let _ = Book::new([0; 32]);
}
