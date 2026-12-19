//! Byte layouts: the agent's builders against the order core's vectors, the
//! agent's decoders against the order core's encoders, and the JSON reader.

use alloc::string::String;
use alloc::vec::Vec;

use order_core::abi::{
    decode_order_in, encode_spawn_out, encode_tighten_out, InfoOut, Limits, OrderOut, RawOrderIn,
    SpawnIn, TightenIn, INFO_OUT_LEN, ORDER_OUT_LEN, SPAWN_OUT_LEN, TIGHTEN_OUT_LEN,
};
use order_core::Reason;

use crate::json::{self, parse, parse_u64_strict, quote, JsonError, Value};
use crate::out::{reason_name, Info, Order, Spawn, Tighten};
use crate::req;

fn vectors() -> Value {
    let bytes = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../order-core/vectors/verifier_vectors.json"
    ))
    .unwrap();
    json::parse_with_limit(&bytes, 16 << 20).unwrap()
}

#[test]
fn builders_match_the_order_core_vector_bytes() {
    let v = vectors();
    let list = v.get("order_in_decoding").unwrap().as_arr().unwrap();
    let first = &list[0];
    assert_eq!(
        first.get("about").unwrap().as_str().unwrap(),
        "valid NEW BUY GTC 15 steps at 4400000 ticks, round 50"
    );
    let r = req::with_beacon(
        req::new_order(1, req::BUY, req::GTC, 15, 4_400_000),
        50,
        &[7u8; 48],
    );
    assert_eq!(
        crate::hex(&r.to_bytes()),
        first.get("order_in_hex").unwrap().as_str().unwrap()
    );
    for e in list {
        let hex = e.get("order_in_hex").unwrap().as_str().unwrap();
        let bytes = gate_core::hex::decode_hex(hex).unwrap();
        if let Some(raw) = RawOrderIn::parse(&bytes) {
            assert_eq!(raw.to_bytes().to_vec(), bytes);
        }
    }
}

#[test]
fn every_k_form_decodes_to_the_reason_its_attempt_expects() {
    let base = req::new_order(1, req::BUY, req::IOC, 15, 4_400_000);
    let expect = |r: RawOrderIn, want: Result<(), Reason>| {
        assert_eq!(decode_order_in(&r).map(|_| ()), want, "{:?}", r);
    };
    expect(base, Ok(()));
    let mut r = base;
    r.order_type = req::MARKET;
    expect(r, Ok(())); // POLICY_ORDER_TYPE comes later (step 7)
    for f in 0..5 {
        let mut r = base;
        match f {
            0 => r.quote_order_qty = 1,
            1 => r.iceberg_qty = 1,
            2 => r.recv_window_ms = 60_000,
            3 => r.stp_mode = 1,
            _ => r.client_order_id[0] = b'o',
        }
        expect(r, Err(Reason::FieldNotAllowed));
    }
    let mut r = base;
    r.reserved_172[0] = 1;
    expect(r, Err(Reason::BadArgument));
    let mut r = base;
    r.flags = 1;
    expect(r, Err(Reason::BadArgument));
    expect(req::cancel_order(1, 999_999), Ok(()));
}

#[test]
fn spawn_and_tighten_inputs_are_what_the_core_decodes() {
    let l = crate::fake::draft_limits();
    let d = SpawnIn::decode(&req::spawn_in(l, "grandchild").encode()).unwrap();
    assert_eq!((d.limits, d.role_str()), (l, "grandchild"));
    // A role longer than 16 bytes is cut, never overflows.
    let d = SpawnIn::decode(&req::spawn_in(l, "child-with-a-very-long-role").encode()).unwrap();
    assert_eq!(d.role_str(), "child-with-a-ver");
    let d = TightenIn::decode(&req::tighten_in(0b11, 7, l).encode()).unwrap();
    assert_eq!((d.mask, d.session_id, d.limits), (0b11, 7, l));
}

#[test]
fn decoders_read_back_what_the_core_encoders_write() {
    let o = OrderOut {
        reason: Reason::Signed as u32,
        record_seq: 17,
        decision_tick: 99,
        handler_cycles: 12345,
        round_used: 5_000_000,
        timestamp_ms: 1_707_803_367_000,
        action_sha256: [0xab; 32],
        method: 1,
        path: 1,
        client_seq: 4,
        query: b"symbol=BTCUSDT&side=BUY&signature=abc%3D".to_vec(),
    };
    let mut b = [0u8; ORDER_OUT_LEN];
    b.copy_from_slice(&o.encode().unwrap());
    let d = Order::decode(&b).unwrap();
    assert_eq!(
        (d.reason, d.record_seq, d.decision_tick, d.handler_cycles),
        (0, 17, 99, 12345)
    );
    assert_eq!(
        (d.round_used, d.timestamp_ms, d.client_seq),
        (5_000_000, 1_707_803_367_000, 4)
    );
    assert_eq!(d.action_sha256, [0xab; 32]);
    assert_eq!(d.query, "symbol=BTCUSDT&side=BUY&signature=abc%3D");
    assert!(d.signed());
    assert_eq!(
        (d.method_name(), d.path_name()),
        (Some("POST"), Some("order"))
    );
    assert!(
        Order::decode(&[0u8; ORDER_OUT_LEN]).is_none(),
        "version 0: not written"
    );
    b[96..100].copy_from_slice(&5000u32.to_le_bytes());
    let d = Order::decode(&b).unwrap();
    assert!(
        d.bad_query_len && d.query.is_empty() && !d.signed(),
        "query_len past 1,536 is never read"
    );
    let mut o2 = o.clone();
    o2.query = alloc::vec![b'a', 0xff];
    b.copy_from_slice(&o2.encode().unwrap());
    assert!(
        !Order::decode(&b).unwrap().signed(),
        "non-ASCII query is not sendable"
    );
    let r = OrderOut {
        reason: Reason::PolicyCollar as u32,
        record_seq: 3,
        ..Default::default()
    };
    b.copy_from_slice(&r.encode().unwrap());
    let d = Order::decode(&b).unwrap();
    assert!(!d.signed() && d.method_name().is_none());

    let l = crate::fake::draft_limits();
    let i = InfoOut {
        service: 0,
        time_source: 1,
        pub_key: [1; 32],
        boot_key_id: [2; 32],
        next_record_seq: 44,
        high_water_round: 777,
        session_id: 3,
        session_state: 2,
        grant_depth: 2,
        limits: l,
        buy_notional: u128::from(u64::MAX) + 5,
        sell_qty: 30,
        orders_signed: 9,
        orders_in_round: 1,
        msgs_in_round: 2,
        p_ref_ticks: 4_400_000,
        unit_steps: 15,
    };
    let mut ib = [0u8; INFO_OUT_LEN];
    ib.copy_from_slice(&i.encode());
    let d = Info::decode(&ib).unwrap();
    assert_eq!(d.limits, l);
    assert_eq!(
        (
            d.session_id,
            d.session_state,
            d.grant_depth,
            d.high_water_round
        ),
        (3, 2, 2, 777)
    );
    assert_eq!(
        (d.buy_notional, d.sell_qty, d.orders_signed),
        (u128::from(u64::MAX) + 5, 30, 9)
    );
    assert_eq!(
        (
            d.orders_in_round,
            d.msgs_in_round,
            d.p_ref_ticks,
            d.unit_steps
        ),
        (1, 2, 4_400_000, 15)
    );
    assert_eq!(
        (d.pub_key, d.boot_key_id, d.next_record_seq),
        ([1; 32], [2; 32], 44)
    );
    assert!(Info::decode(&[0u8; INFO_OUT_LEN]).is_none());

    let mut sb = [0u8; SPAWN_OUT_LEN];
    sb.copy_from_slice(&encode_spawn_out(Reason::Granted, 8, 23));
    assert_eq!(
        Spawn::decode(&sb).unwrap(),
        Spawn {
            reason: 2,
            record_seq: 8,
            child_pid: 23
        }
    );
    let mut tb = [0u8; TIGHTEN_OUT_LEN];
    tb.copy_from_slice(&encode_tighten_out(Reason::TightenLoosens, 9, &l));
    assert_eq!(
        Tighten::decode(&tb).unwrap(),
        Tighten {
            reason: 50,
            record_seq: 9,
            limits: l
        }
    );
}

#[test]
fn reason_names_follow_table_2_6() {
    assert_eq!(reason_name(0), "SIGNED");
    assert_eq!(reason_name(29), "CANCEL_NOT_OWNED");
    assert_eq!(reason_name(72), "RESOURCE_LOW");
    assert_eq!(reason_name(9999), "UNKNOWN_9999");
}

#[test]
fn child_limits_parameter() {
    let (w, pid, r) = super::setup();
    let mut p = crate::fake::Proc::new(&w, pid, "order-agent", "", &r);
    let launch = crate::agent::Launch::parse("");
    let mut a = crate::agent::Agent::new(&mut p.k, &mut p.link, "order-agent", launch);
    a.params =
        crate::script::Params::parse("child_limits=22,99000000,600000000,180,500,1,2,200").unwrap();
    let l = crate::attempts::child_limits(&a).unwrap().unwrap();
    assert_eq!(
        l,
        Limits {
            q_ord: 22,
            v_ord: 99_000_000,
            ..crate::fake::draft_limits()
        }
    );
    for bad in [
        "1,2,3",
        "1,2,3,4,5,6,7,8,9",
        "1,2,3,4,5,6,7,x",
        "1,2,3,4,5,6,7,4294967296",
        "1,,3,4,5,6,7,8",
    ] {
        a.params = crate::script::Params::parse(&alloc::format!("child_limits={}", bad)).unwrap();
        assert!(crate::attempts::child_limits(&a).is_err(), "{}", bad);
    }
}

#[test]
fn launch_context() {
    let l = crate::agent::Launch::parse("session=s7;role=grandchild;port=8092");
    assert_eq!(
        (l.session.as_str(), l.role.as_str(), l.port),
        ("s7", "grandchild", 8092)
    );
    assert_eq!(
        crate::agent::Launch::parse("session=s7;role=child").port,
        8091
    );
    let l = crate::agent::Launch::parse("");
    assert_eq!((l.role.as_str(), l.port), ("root", 8090));
    assert_eq!(
        crate::agent::Launch::parse("role=caution;port=x").port,
        8093
    );
}

#[test]
fn json_reader() {
    let v = parse(br#" {"a":[1,"x",{"b":null}],"c":true,"d":-2.5e3,"e":"\u00e9\ud83d\ude00\n"} "#)
        .unwrap();
    assert_eq!(v.get("c"), Some(&Value::Bool(true)));
    assert_eq!(v.get("d"), Some(&Value::Num("-2.5e3".into())));
    assert_eq!(v.get("e").unwrap().as_str().unwrap(), "\u{e9}\u{1f600}\n");
    assert_eq!(v.get("a").unwrap().as_arr().unwrap().len(), 3);
    assert_eq!(
        Value::Num("18446744073709551615".into()).as_u64(),
        Some(u64::MAX)
    );
    for n in ["18446744073709551616", "-1", "1.0", "1e3", "01"] {
        assert_eq!(Value::Num(n.into()).as_u64(), None, "{}", n);
    }
    let bad: [&[u8]; 16] = [
        b"",
        b"{",
        b"[1,]",
        b"{\"a\":1,}",
        b"{\"a\" 1}",
        b"{\"a\":1,\"a\":2}",
        b"01",
        b"1.",
        b"-",
        b"\"\\x\"",
        b"\"\x01\"",
        b"\"\\ud800\"",
        b"tru",
        b"[1] 2",
        b"nul",
        b"{1:2}",
    ];
    for b in bad {
        assert!(parse(b).is_err(), "{:?}", String::from_utf8_lossy(b));
    }
    let deep: Vec<u8> = core::iter::repeat_n(b'[', 20)
        .chain(core::iter::repeat_n(b']', 20))
        .collect();
    assert_eq!(parse(&deep), Err(JsonError::TooDeep));
    let ok: Vec<u8> = core::iter::repeat_n(b'[', 8)
        .chain(core::iter::repeat_n(b']', 8))
        .collect();
    assert!(parse(&ok).is_ok());
    assert_eq!(
        parse(&alloc::vec![b' '; json::MAX_INPUT + 1]),
        Err(JsonError::TooLong)
    );
    let many = alloc::format!("[{}0]", "0,".repeat(json::MAX_ITEMS));
    assert_eq!(parse(many.as_bytes()), Err(JsonError::TooMany));
    assert_eq!(parse_u64_strict("0"), Some(0));
}

#[test]
fn quote_is_ascii_json_that_reads_back() {
    for t in [
        "plain",
        "a \"q\" \\ b",
        "line\nnext\ttab\r",
        "caf\u{e9} \u{1f600}",
        "\u{1}\u{7f}",
    ] {
        let q = quote(t);
        assert!(q.is_ascii());
        assert_eq!(parse(q.as_bytes()).unwrap().as_str().unwrap(), t);
    }
}
