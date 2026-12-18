//! Golden vectors for the signing payload (design 3.6): RFC 8032 keys signed
//! by the independent Node encoder, decimals, the exchange documentation
//! payload, and the real probe requests reproduced byte for byte.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::type_complexity,
    clippy::field_reassign_with_default,
    clippy::explicit_counter_loop
)]

use ed25519_dalek::{Signature, VerifyingKey};
use gate_core::b64::{encode_std, pct_b64};
use gate_core::hex::{decode_hex, encode_hex_lower};
use order_core::abi::{Side, Tif};
use order_core::num::{fmt_fixed, round_start_ms, Symbol};
use order_core::payload::{
    account_payload, boot_key_id, cancel_all_payload, cancel_payload, client_order_id,
    new_order_payload, public_key, sign, Query,
};
use serde_json::Value;

fn load(name: &str) -> Value {
    let p = format!("{}/vectors/{}", env!("CARGO_MANIFEST_DIR"), name);
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

fn arr32(hex: &str) -> [u8; 32] {
    decode_hex(hex).unwrap().try_into().unwrap()
}

#[test]
fn rfc8032_keys_match_node_encoder() {
    let v = load("rfc8032_keys.json");
    let list = v["vectors"].as_array().unwrap();
    assert_eq!(list.len(), 12);
    for t in list {
        let secret = arr32(t["secret_hex"].as_str().unwrap());
        let pubk = public_key(&secret);
        assert_eq!(encode_hex_lower(&pubk), t["public_hex"].as_str().unwrap());
        let id = boot_key_id(&pubk);
        assert_eq!(encode_hex_lower(&id), t["boot_key_id"].as_str().unwrap());
        let round = t["round"].as_u64().unwrap();
        let ts = round_start_ms(round).unwrap();
        assert_eq!(ts.to_string(), t["timestamp_ms"].as_str().unwrap());
        let payload = match t["kind"].as_str().unwrap() {
            "new" => {
                let side = if t["side"] == "BUY" {
                    Side::Buy
                } else {
                    Side::Sell
                };
                let tif = if t["tif"] == "GTC" {
                    Tif::Gtc
                } else {
                    Tif::Ioc
                };
                let cid = client_order_id(&id, t["cid_seq"].as_u64().unwrap()).unwrap();
                new_order_payload(
                    Symbol::BtcUsdt,
                    side,
                    tif,
                    t["quantity"].as_u64().unwrap(),
                    t["price"].as_u64().unwrap(),
                    &cid,
                    ts,
                )
                .unwrap()
            }
            "cancel" => {
                let cid = client_order_id(&id, t["cid_seq"].as_u64().unwrap()).unwrap();
                cancel_payload(Symbol::BtcUsdt, &cid, ts).unwrap()
            }
            "cancel_all" => cancel_all_payload(Symbol::BtcUsdt, ts).unwrap(),
            "account" => account_payload(ts).unwrap(),
            k => panic!("kind {k}"),
        };
        assert_eq!(payload, t["payload"].as_str().unwrap(), "{}", t["name"]);
        let s = sign(&secret, &pubk, &payload).unwrap();
        assert_eq!(
            s.signature_b64,
            t["signature_b64"].as_str().unwrap(),
            "{}",
            t["name"]
        );
        assert_eq!(s.signature_b64.len(), 88);
        assert_eq!(s.signed_request, t["signed_request"].as_str().unwrap());
        assert_eq!(
            encode_hex_lower(&s.action_sha256),
            t["action_sha256"].as_str().unwrap()
        );
        assert_eq!(
            encode_hex_lower(&s.query_sha256),
            t["query_sha256"].as_str().unwrap()
        );
        // Strict verification with the public key alone.
        let vk = VerifyingKey::from_bytes(&pubk).unwrap();
        vk.verify_strict(payload.as_bytes(), &Signature::from_bytes(&s.signature))
            .unwrap();
        assert!(s.signed_request.len() <= 1536);
    }
}

#[test]
fn decimals_match_node_encoder() {
    let v = load("decimals.json");
    for c in v["cases"].as_array().unwrap() {
        let val: u64 = c["value"].as_str().unwrap().parse().unwrap();
        let d = c["decimals"].as_u64().unwrap() as u8;
        assert_eq!(
            fmt_fixed(val, d).unwrap(),
            c["text"].as_str().unwrap(),
            "{val} {d}"
        );
    }
}

#[test]
fn design_examples_of_fmt_fixed() {
    assert_eq!(fmt_fixed(6, 5).unwrap(), "0.00006");
    assert_eq!(fmt_fixed(300_000, 5).unwrap(), "3.00000");
    assert_eq!(fmt_fixed(10_123_456, 2).unwrap(), "101234.56");
    assert_eq!(fmt_fixed(100, 2).unwrap(), "1.00");
    assert_eq!(fmt_fixed(900_000_000, 5).unwrap(), "9000.00000");
    assert_eq!(fmt_fixed(100_000_000, 2).unwrap(), "1000000.00");
    assert!(fmt_fixed(1, 20).is_none());
}

#[test]
fn exchange_documentation_payload() {
    let v = load("exchange_doc.json");
    let mut q = Query::new();
    for f in v["fields"].as_array().unwrap() {
        q.push(f[0].as_str().unwrap(), f[1].as_str().unwrap());
    }
    assert_eq!(q.finish().unwrap(), v["payload"].as_str().unwrap());
}

#[test]
fn probe_requests_reproduced_byte_for_byte() {
    let v = load("probe_requests.json");
    let reqs = v["requests"].as_array().unwrap();
    assert_eq!(reqs.len(), 18);
    let f = Symbol::BtcUsdt.filters().unwrap();
    for r in reqs {
        let mut q = Query::new();
        for field in r["fields"].as_array().unwrap() {
            let (n, val) = (field[0].as_str().unwrap(), field[1].as_str().unwrap());
            match n {
                // Quantity and price come from integer units through fmt_fixed,
                // as the kernel builds them; the probe sent 5 and 2 decimals.
                "quantity" => {
                    let steps: u64 = r["quantity_steps"].as_str().unwrap().parse().unwrap();
                    q.push_fixed(n, steps, f.qd);
                }
                "price" => {
                    let ticks: u64 = r["price_ticks"].as_str().unwrap().parse().unwrap();
                    q.push_fixed(n, ticks, f.pd);
                }
                "timestamp" | "orderId" | "startTime" => {
                    q.push_u64(n, val.parse().unwrap());
                }
                _ => {
                    q.push(n, val);
                }
            }
        }
        assert_eq!(
            q.finish().unwrap(),
            r["payload"].as_str().unwrap(),
            "{}",
            r["label"]
        );
        // The signature as sent is pct_b64 of the logged base64, byte for byte.
        let b64 = r["signature_b64"].as_str().unwrap();
        assert_eq!(pct_b64(b64), r["signature_pct_as_sent"].as_str().unwrap());
        // And the base64 decodes to 64 bytes that re-encode identically.
        let raw = base64_std_decode(b64);
        assert_eq!(raw.len(), 64);
        assert_eq!(encode_std(&raw), b64);
    }
}

#[test]
fn probe_orders_with_kernel_builder_differ_only_in_kernel_fields() {
    // The probe's orders used FULL, no STP and no recvWindow; the kernel's
    // form keeps the same leading fields and the same decimal values.
    let v = load("probe_requests.json");
    let b3 = v["requests"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["label"].as_str().unwrap().starts_with("B3 "))
        .unwrap();
    let id = boot_key_id(&public_key(&[1u8; 32]));
    let cid = client_order_id(&id, 1).unwrap();
    let p = new_order_payload(
        Symbol::BtcUsdt,
        Side::Buy,
        Tif::Gtc,
        b3["quantity_steps"].as_str().unwrap().parse().unwrap(),
        b3["price_ticks"].as_str().unwrap().parse().unwrap(),
        &cid,
        1_797_600_089_824,
    )
    .unwrap();
    assert!(p.starts_with(
        "symbol=BTCUSDT&side=BUY&type=LIMIT&timeInForce=GTC&quantity=0.00016&price=39575.82&newClientOrderId="
    ));
    assert!(p.ends_with("&newOrderRespType=RESULT&selfTradePreventionMode=EXPIRE_BOTH&recvWindow=5000&timestamp=1797600089824"));
}

fn base64_std_decode(s: &str) -> Vec<u8> {
    const A: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = Vec::new();
    let mut acc = 0u32;
    let mut bits = 0;
    for c in s.bytes().filter(|&c| c != b'=') {
        acc = (acc << 6) | A.iter().position(|&x| x == c).unwrap() as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    out
}

#[test]
fn client_order_id_form() {
    let id = [0x1a, 0x2b, 0x3c, 0x4d]
        .iter()
        .chain([0u8; 28].iter())
        .copied()
        .collect::<Vec<_>>();
    let id: [u8; 32] = id.try_into().unwrap();
    assert_eq!(client_order_id(&id, 17).unwrap(), "ogk-1a2b3c4d-000017");
    assert_eq!(client_order_id(&id, 17).unwrap().len(), 19);
    assert_eq!(
        client_order_id(&id, 999_999).unwrap(),
        "ogk-1a2b3c4d-999999"
    );
    assert!(client_order_id(&id, 0).is_none());
    assert!(client_order_id(&id, 1_000_000).is_none());
}

#[test]
fn round_start_ms_rules() {
    assert_eq!(round_start_ms(1), Some(1_692_803_367_000));
    assert_eq!(round_start_ms(2), Some(1_692_803_370_000));
    assert_eq!(round_start_ms(0), None);
    assert_eq!(round_start_ms(u64::MAX), None);
}

#[test]
fn query_builder_refuses_outside_alphabet() {
    assert!(Query::new().push("symbol", "BTC USDT").finish().is_none());
    assert!(Query::new().push("symbol", "BTC&x=1").finish().is_none());
    assert!(Query::new().push("sym bol", "BTCUSDT").finish().is_none());
    assert!(Query::new().push("symbol", "").finish().is_none());
    assert!(Query::new().push("symbol", "ÄBC").finish().is_none());
    assert!(cancel_payload(Symbol::BtcUsdt, "ogk-x%2F", 1).is_none());
    assert!(new_order_payload(
        Symbol::EthUsdt,
        Side::Buy,
        Tif::Gtc,
        1,
        1,
        "ogk-a-000001",
        1
    )
    .is_none());
}

#[test]
fn sign_refuses_a_wrong_public_key() {
    let s = [3u8; 32];
    let wrong = public_key(&[4u8; 32]);
    assert_eq!(
        sign(&s, &wrong, "a=b").unwrap_err(),
        order_core::Reason::InternalError
    );
    // A public key that does not decode.
    let mut bad = [0xffu8; 32];
    bad[31] = 0x7f;
    assert!(sign(&s, &bad, "a=b").is_err());
}
