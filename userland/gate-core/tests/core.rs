#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use gate_core::b64::{decode_b64url, encode_std, pct_b64};
use gate_core::cap::holds_exact;
use gate_core::chain::{check_line, Chain, RecordBody, ZERO_HASH_HEX};
use gate_core::head;
use gate_core::hex::{decode_hex, encode_hex_lower, HexError};
use gate_core::nonce::{NonceError, NonceTable, Pending, NONCE_LEN};
use gate_core::rate::{RoundCounter, TickWindow};
use gate_core::service::Service;

#[test]
fn base64_std_rfc4648_vectors() {
    let v = [
        ("", ""),
        ("f", "Zg=="),
        ("fo", "Zm8="),
        ("foo", "Zm9v"),
        ("foob", "Zm9vYg=="),
        ("fooba", "Zm9vYmE="),
        ("foobar", "Zm9vYmFy"),
    ];
    for (i, o) in v {
        assert_eq!(encode_std(i.as_bytes()), o);
    }
    assert_eq!(encode_std(&[0xfb, 0xff, 0xbf]), "+/+/");
    assert_eq!(encode_std(&[0u8; 64]).len(), 88);
    assert!(encode_std(&[0u8; 64]).ends_with("=="));
}

#[test]
fn pct_b64_encodes_only_plus_slash_equals() {
    assert_eq!(pct_b64("a+b/c=="), "a%2Bb%2Fc%3D%3D");
    assert_eq!(pct_b64("AZaz09"), "AZaz09");
    // Decoder for base64url is unchanged.
    assert_eq!(decode_b64url("Zm9vYmFy").unwrap(), b"foobar");
}

#[test]
fn hex_round_trip_and_errors() {
    assert_eq!(encode_hex_lower(&[0xab, 0x01]), "ab01");
    assert_eq!(decode_hex("AB01").unwrap(), vec![0xab, 0x01]);
    assert_eq!(decode_hex("abc"), Err(HexError));
    assert_eq!(decode_hex("zz"), Err(HexError));
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Rec {
    seq: u64,
    prev: String,
    v: u64,
}

impl RecordBody for Rec {
    const REC_PREFIX: &'static str = "[TEST-REC] ";
    fn set_link(&mut self, seq: u64, prev: &str) {
        self.seq = seq;
        self.prev = String::from(prev);
    }
    fn seq(&self) -> u64 {
        self.seq
    }
    fn body(&self) -> String {
        format!(
            "{{\"seq\":{},\"prev_sha256\":\"{}\",\"v\":{}}}",
            self.seq, self.prev, self.v
        )
    }
}

#[test]
fn chain_links_seals_and_checks_lines() {
    let mut c: Chain<Rec> = Chain::new();
    assert_eq!(c.prev_hex(), ZERO_HASH_HEX);
    let mut last: Option<[u8; 32]> = None;
    for v in 0..3 {
        let r = c.append(Rec {
            seq: 99,
            prev: String::new(),
            v,
        });
        assert_eq!(r.fields.seq, v);
        if let Some(h) = last {
            assert_eq!(r.fields.prev, encode_hex_lower(&h));
        }
        let line = r.line();
        assert!(line.starts_with("[TEST-REC] {\"seq\":"));
        assert_eq!(check_line("[TEST-REC] ", &line), Some(r.record_sha256));
        assert_eq!(check_line("[OTHER-REC] ", &line), None);
        assert_eq!(
            check_line("[TEST-REC] ", &line.replace("\"v\":", "\"w\":")),
            None
        );
        last = Some(r.record_sha256);
    }
    assert_eq!(c.next_seq(), 3);
    assert_eq!(c.export_from(1).len(), 2);
}

#[test]
fn head_message_layout() {
    let m = head::message("TAG-V1", "bb", 5, "cc");
    assert_eq!(
        m,
        "TAG-V1\nboot_key_id=bb\nseq=5\ncount=6\nrecord_sha256=cc\n"
    );
    let l = head::line("[T-HEAD] ", "TAG-V1", &[5u8; 32], "bb", 5, "cc");
    assert!(l.starts_with("[T-HEAD] seq=5 count=6 record_sha256=cc sig="));
    assert_eq!(
        l.len(),
        "[T-HEAD] seq=5 count=6 record_sha256=cc sig=".len() + 128
    );
}

#[derive(Clone, Debug)]
struct E {
    n: [u8; NONCE_LEN],
    pid: u64,
    t: u64,
}
impl Pending for E {
    fn nonce(&self) -> &[u8; NONCE_LEN] {
        &self.n
    }
    fn pid(&self) -> u64 {
        self.pid
    }
    fn created_tick(&self) -> u64 {
        self.t
    }
}

#[test]
fn nonce_table_generic_errors() {
    let mut t: NonceTable<E> = NonceTable::new(100);
    let e = E {
        n: [1; NONCE_LEN],
        pid: 7,
        t: 0,
    };
    t.insert(e.clone()).unwrap();
    assert_eq!(t.insert(e.clone()), Err(NonceError::Repeated));
    assert_eq!(t.take(8, &e.n, 10).unwrap_err(), NonceError::NotOwned);
    assert_eq!(t.take(7, &e.n, 10).unwrap().pid, 7);
    assert_eq!(t.take(7, &e.n, 11).unwrap_err(), NonceError::Spent);
    assert_eq!(
        t.take(7, &[2; NONCE_LEN], 11).unwrap_err(),
        NonceError::Unknown
    );
    let f = E {
        n: [3; NONCE_LEN],
        pid: 7,
        t: 20,
    };
    t.insert(f.clone()).unwrap();
    t.sweep(120);
    assert_eq!(t.pending_count(), 0);
    assert_eq!(t.take(7, &f.n, 121).unwrap_err(), NonceError::Expired);
    for i in 0..16u8 {
        t.insert(E {
            n: [100 + i; NONCE_LEN],
            pid: 9,
            t: 200,
        })
        .unwrap();
    }
    assert_eq!(t.check_room(9), Err(NonceError::TableFull));
    assert_eq!(t.check_room(10), Ok(()));
}

#[test]
fn tick_window_and_round_counter() {
    let mut w = TickWindow::new();
    assert!(!w.allows(0, 10, 0));
    w.record(0, 10);
    w.record(5, 10);
    assert!(!w.allows(10, 10, 2));
    assert!(w.allows(11, 10, 2));
    let mut r = RoundCounter::default();
    assert!(r.advance(5));
    r.orders = 1;
    r.msgs = 2;
    assert!(r.advance(5));
    assert_eq!((r.orders, r.msgs), (1, 2));
    assert!(!r.advance(4));
    assert_eq!(r.round, 5);
    assert!(r.advance(6));
    assert_eq!((r.round, r.orders, r.msgs), (6, 0, 0));
}

#[test]
fn service_and_exact_capability() {
    assert!(!Service::default().is_closed());
    assert!(Service::Closed.is_closed());
    let held = vec![
        String::from("cap:system:all"),
        String::from("cap:net:connect"),
    ];
    assert!(!holds_exact(&held, "cap:ledger:sign"));
    assert!(holds_exact(&held, "cap:net:connect"));
    assert!(!holds_exact(&held, "cap:net"));
}
