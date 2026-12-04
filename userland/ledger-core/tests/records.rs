//! Record format (design 8.2, 8.3), chain and head (8.4), with expected
//! hashes computed independently (Node `crypto.createHash("sha256")` over
//! the literal bodies below) and written into the test.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use ed25519_dalek::{Signature, SigningKey, Verifier};
use ledger_core::record::{
    check_record_line, head_line, head_message, Chain, RecordFields, INVALID_MEMBER,
};
use ledger_core::time::{format_rtc_utc, parse_expires_at, unix_from_civil};

fn fields() -> RecordFields {
    RecordFields {
        seq: 12,
        prev_sha256: "aa".repeat(32),
        kernel_build: "0123456789abcdef0123456789abcdef01234567".into(),
        boot_key_id: "bb".repeat(32),
        pid: 7,
        process_name: "ledger-agent".into(),
        capability: "ledger:sign".into(),
        payment_sha256: "cc".repeat(32),
        nonce: "dd".repeat(16),
        verdict_sha256: "ee".repeat(32),
        local_decision: "signed".into(),
        reason_code: "SIGNED".into(),
        rtc_utc: "2026-12-10T09:14:03Z".into(),
        kernel_tick: 512_334,
    }
}

#[test]
fn fixed_record_body_and_hash() {
    let f = fields();
    let want_body = concat!(
        r#"{"seq":12,"prev_sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","#,
        r#""kernel_build":"0123456789abcdef0123456789abcdef01234567","#,
        r#""boot_key_id":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","#,
        r#""pid":7,"process_name":"ledger-agent","capability":"ledger:sign","#,
        r#""payment_sha256":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","#,
        r#""nonce":"dddddddddddddddddddddddddddddddd","#,
        r#""verdict_sha256":"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee","#,
        r#""local_decision":"signed","reason_code":"SIGNED","rtc_utc":"2026-12-10T09:14:03Z","kernel_tick":512334}"#
    );
    assert_eq!(f.body(), want_body);
    let rec = f.seal();
    assert_eq!(
        rec.sha256_hex(),
        "981db7d9ea83189e5461888014cdce5ff11d053b536ecd0edbb2fd6f3cb67f5f"
    );
    let line = rec.line();
    assert!(line.starts_with("[LEDGER-REC] {\"seq\":12,"));
    assert!(line.ends_with(
        ",\"record_sha256\":\"981db7d9ea83189e5461888014cdce5ff11d053b536ecd0edbb2fd6f3cb67f5f\"}"
    ));
    // The verifier's procedure, with and without a line end.
    assert_eq!(check_record_line(&line), Some(rec.record_sha256));
    assert_eq!(
        check_record_line(&format!("{line}\r\n")),
        Some(rec.record_sha256)
    );
    assert_eq!(
        check_record_line(&format!("{line}\n")),
        Some(rec.record_sha256)
    );
    // One changed byte fails.
    assert_eq!(
        check_record_line(&line.replace("\"pid\":7", "\"pid\":8")),
        None
    );
    // The exported record is valid JSON with 15 members.
    let v: serde_json::Value = serde_json::from_str(&rec.json()).unwrap();
    assert_eq!(v.as_object().unwrap().len(), 15);
}

#[test]
fn process_name_is_escaped_byte_by_byte() {
    let f = RecordFields {
        seq: 0,
        prev_sha256: "0".repeat(64),
        kernel_build: "unknown".into(),
        boot_key_id: "bb".repeat(32),
        pid: 3,
        process_name: "bad \"name\"\n\u{e9}".into(),
        capability: "none".into(),
        payment_sha256: String::new(),
        nonce: String::new(),
        verdict_sha256: String::new(),
        local_decision: "refused".into(),
        reason_code: "CAPABILITY_MISSING".into(),
        rtc_utc: String::new(),
        kernel_tick: 0,
    };
    let body = f.body();
    let u = |h: &str| format!("{}u00{}", '\\', h);
    let want = format!(
        "\"process_name\":\"bad{}{}name{}{}{}{}\"",
        u("20"),
        u("22"),
        u("22"),
        u("0a"),
        u("c3"),
        u("a9")
    );
    assert!(body.contains(&want), "{body}");
    let rec = f.seal();
    assert_eq!(
        rec.sha256_hex(),
        "a1e2c86009515e87f4a95a8468f11d6b310d998928ab156ee0a0165a979ea5ee"
    );
    assert!(!rec.line().contains('\n'));
}

#[test]
fn chain_of_records_links_and_head_matches() {
    let mut chain = Chain::new();
    let mut lines = Vec::new();
    for i in 0..6u64 {
        let mut f = fields();
        f.kernel_tick = 1000 + i;
        f.pid = i;
        let rec = chain.append(f);
        assert_eq!(rec.fields.seq, i);
        lines.push(rec);
    }
    assert_eq!(lines[0].fields.prev_sha256, "0".repeat(64));
    for w in lines.windows(2) {
        assert_eq!(w[1].fields.prev_sha256, w[0].sha256_hex());
        assert_eq!(check_record_line(&w[1].line()), Some(w[1].record_sha256));
    }
    let last = chain.last().unwrap();
    assert_eq!(last.fields.seq, 5);
    let secret = [7u8; 32];
    let key = SigningKey::from_bytes(&secret);
    let line = head_line(&secret, &"bb".repeat(32), last);
    let want_msg = format!(
        "FERRUM-LEDGER-HEAD-V1\nboot_key_id={}\nseq=5\ncount=6\nrecord_sha256={}\n",
        "bb".repeat(32),
        last.sha256_hex()
    );
    assert_eq!(
        head_message(&"bb".repeat(32), 5, &last.sha256_hex()),
        want_msg
    );
    let prefix = format!(
        "[LEDGER-HEAD] seq=5 count=6 record_sha256={} sig=",
        last.sha256_hex()
    );
    assert!(line.starts_with(&prefix));
    let sig_hex = &line[prefix.len()..];
    assert_eq!(sig_hex.len(), 128);
    let sig: [u8; 64] = ledger_core::decode_hex(sig_hex)
        .unwrap()
        .try_into()
        .unwrap();
    key.verifying_key()
        .verify(want_msg.as_bytes(), &Signature::from_bytes(&sig))
        .unwrap();
    assert_eq!(want_msg.as_bytes()[0], b'F');
    assert_eq!(chain.export_from(3).len(), 3);
}

#[test]
fn ring_keeps_the_last_1024_records() {
    let mut chain = Chain::new();
    for _ in 0..1030 {
        chain.append(fields());
    }
    assert_eq!(chain.next_seq(), 1030);
    let held = chain.export_from(0);
    assert_eq!(held.len(), 1024);
    assert_eq!(held[0].fields.seq, 6);
}

#[test]
fn calendar_and_expires_at() {
    assert_eq!(unix_from_civil(1970, 1, 1, 0, 0, 0), Some(0));
    assert_eq!(
        unix_from_civil(2026, 12, 4, 14, 34, 43),
        Some(1_796_394_883)
    );
    assert_eq!(unix_from_civil(2000, 2, 29, 0, 0, 0), Some(951_782_400));
    assert_eq!(unix_from_civil(2100, 2, 29, 0, 0, 0), None);
    assert_eq!(unix_from_civil(2026, 4, 31, 0, 0, 0), None);
    assert_eq!(unix_from_civil(2026, 1, 1, 24, 0, 0), None);
    assert_eq!(format_rtc_utc(1_796_394_883), "2026-12-04T14:34:43Z");
    assert_eq!(format_rtc_utc(951_782_400), "2000-02-29T00:00:00Z");
    // Days of 1970..2100 round-trip: the parser must return exactly `t` for
    // years 2000 to 2099 and refuse every other year (review M-3: the old
    // loop used `unwrap_or(t)` and passed even if the parser refused all).
    let mut t = 0u64;
    let mut parsed = 0;
    while t < 4_133_980_800 {
        let s = format_rtc_utc(t);
        let year: u32 = s[..4].parse().unwrap();
        let want = (2000..2100).contains(&year).then_some(t);
        assert_eq!(parse_expires_at(&s), want, "{s}");
        parsed += usize::from(want.is_some());
        t += 86_400 + 3_661;
    }
    assert!(parsed > 35_000, "{parsed}");
    assert_eq!(
        parse_expires_at("2026-12-04T14:36:43.484Z"),
        Some(1_796_395_003)
    );
    assert_eq!(
        parse_expires_at("2026-12-04T14:36:43Z"),
        Some(1_796_395_003)
    );
    for bad in [
        "2026-12-04T14:36:43.48Z",
        "2026-12-04T14:36:43.4840Z",
        "2026-12-04T14:36:43+00:00",
        "2026-12-04 14:36:43Z",
        "1999-12-31T23:59:59Z",
        "2100-01-01T00:00:00Z",
        "2026-02-29T00:00:00Z",
        "2026-12-04T14:36:60Z",
        "2026-12-04t14:36:43Z",
        "+026-12-04T14:36:43Z",
        "",
    ] {
        assert_eq!(parse_expires_at(bad), None, "{bad}");
    }
}

/// M-3: the last day of every month, leap days and their neighbours, with
/// expected Unix times computed independently (Node `Date.UTC`).
#[test]
fn month_ends_and_leap_days() {
    let last = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    let want: [u64; 12] = [
        1_769_903_999,
        1_772_323_199,
        1_775_001_599,
        1_777_593_599,
        1_780_271_999,
        1_782_863_999,
        1_785_542_399,
        1_788_220_799,
        1_790_812_799,
        1_793_491_199,
        1_796_083_199,
        1_798_761_599,
    ];
    for (m, (d, w)) in last.iter().zip(want).enumerate() {
        let s = format!("2026-{:02}-{:02}T23:59:59.999Z", m + 1, d);
        assert_eq!(parse_expires_at(&s), Some(w), "{s}");
        assert_eq!(format_rtc_utc(w), s.replace(".999", ""));
        // The day after the last day is refused.
        let next = format!("2026-{:02}-{:02}T00:00:00Z", m + 1, d + 1);
        assert_eq!(parse_expires_at(&next), None, "{next}");
    }
    for (s, w) in [
        ("2028-02-29T23:59:59Z", Some(1_835_481_599)),
        ("2024-02-29T23:59:59Z", Some(1_709_251_199)),
        ("2027-02-28T23:59:59Z", Some(1_803_859_199)),
        ("2099-12-31T23:59:59Z", Some(4_102_444_799)),
        ("2000-01-01T23:59:59Z", Some(946_771_199)),
        ("2027-02-29T00:00:00Z", None),
        ("2026-00-10T00:00:00Z", None),
        ("2026-13-01T00:00:00Z", None),
        ("2026-01-00T00:00:00Z", None),
    ] {
        assert_eq!(parse_expires_at(s), w, "{s}");
    }
}

/// No arithmetic panic (debug build) at the extremes (reviewer's test).
#[test]
fn time_extremes_do_not_panic() {
    assert!(!format_rtc_utc(u64::MAX).is_empty());
    assert!(unix_from_civil(9999, 12, 31, 23, 59, 59).is_some());
    assert_eq!(unix_from_civil(10_000, 1, 1, 0, 0, 0), None);
}

/// m-3: a record member outside the fixed alphabet is never written raw; it
/// becomes the sentinel `INVALID` and the record stays one JSON object.
#[test]
fn record_member_with_quote_is_not_written_raw() {
    let mut f = fields();
    f.reason_code = "A\",\"seq\":99,\"x\":\"".into();
    f.rtc_utc = "2026-12-10T09:14:03Z\n".into();
    let body = f.body();
    let v: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(v.as_object().unwrap().len(), 14, "{body}");
    assert_eq!(v["seq"], 12);
    assert_eq!(v["reason_code"], INVALID_MEMBER);
    assert_eq!(v["rtc_utc"], INVALID_MEMBER);
    assert_eq!(INVALID_MEMBER, "INVALID");
}
