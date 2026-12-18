//! The guest side of the relay protocol, against a scripted link.

use alloc::collections::VecDeque;
use alloc::string::{String, ToString};
use alloc::vec::Vec;

use crate::env::{Link, LinkError};
use crate::out::CallReport;
use crate::relay::{parse_beacon, report_line, word, Relay, SendReply};

/// A link that answers with canned bytes and records what was sent.
#[derive(Default)]
struct Canned {
    sent: Vec<u8>,
    replies: VecDeque<u8>,
}

impl Canned {
    fn with(r: &[u8]) -> Canned {
        Canned {
            sent: Vec::new(),
            replies: r.iter().copied().collect(),
        }
    }
}

impl Link for Canned {
    fn send_bytes(&mut self, b: &[u8]) -> Result<(), LinkError> {
        self.sent.extend_from_slice(b);
        Ok(())
    }
    fn read_line(&mut self) -> Result<String, LinkError> {
        let p = self
            .replies
            .iter()
            .position(|&c| c == b'\n')
            .ok_or(LinkError::Closed)?;
        let v: Vec<u8> = self.replies.drain(..=p).collect();
        Ok(String::from_utf8(v[..v.len() - 1].to_vec()).unwrap())
    }
    fn read_exact(&mut self, n: usize) -> Result<Vec<u8>, LinkError> {
        if self.replies.len() < n {
            return Err(LinkError::Closed);
        }
        Ok(self.replies.drain(..n).collect())
    }
    fn reconnect(&mut self) -> Result<(), LinkError> {
        Ok(())
    }
}

fn sig_hex() -> String {
    "ab".repeat(48)
}

#[test]
fn beacon_replies() {
    let ok = alloc::format!("OK 5000123 {} {} api.drand.sh", sig_hex(), "cd".repeat(32));
    let b = parse_beacon(&ok).unwrap();
    assert_eq!((b.round, b.sig), (5_000_123, [0xab; 48]));
    let bad = [
        "ERR BEACON_UNAVAILABLE".to_string(),
        alloc::format!("OK 0 {} {} h", sig_hex(), "cd".repeat(32)),
        alloc::format!("OK 12 {} {} h", "AB".repeat(48), "cd".repeat(32)),
        alloc::format!("OK 12 {} {} h", "ab".repeat(47), "cd".repeat(32)),
        alloc::format!("OK 12 {} {}", sig_hex(), "cd".repeat(32)),
        alloc::format!("OK -1 {} {} h", sig_hex(), "cd".repeat(32)),
        alloc::format!("OK 12 {} {} h extra", sig_hex(), "cd".repeat(32)),
    ];
    for l in bad {
        assert!(parse_beacon(&l).is_none(), "{}", l);
    }
}

#[test]
fn send_reply_reads_exactly_the_body() {
    let mut l = Canned::with(b"OK 400 -2010 5 -120\n{\"a\"}NEXTBYTES");
    let mut r = Relay::new(&mut l);
    match r
        .send(
            "K16",
            3,
            "k16.new",
            12,
            "POST",
            "order",
            "symbol=BTCUSDT&signature=x",
        )
        .unwrap()
    {
        SendReply::Ok {
            status,
            code,
            budget_ms,
            body,
        } => {
            assert_eq!(
                (status, code, budget_ms, body.as_slice()),
                (400, -2010, -120, &b"{\"a\"}"[..])
            );
        }
        e => panic!("{:?}", e),
    }
    assert_eq!(
        String::from_utf8(l.sent.clone()).unwrap(),
        "SEND K16 3 k16.new 12 POST order symbol=BTCUSDT&signature=x\n"
    );
    assert_eq!(
        l.replies.len(),
        9,
        "bytes after the body stay for the next reply"
    );

    let mut l = Canned::with(b"ERR TIMEOUT\n");
    let mut r = Relay::new(&mut l);
    assert_eq!(
        r.send("K2", 1, "k2.new", 1, "POST", "order", "q").unwrap(),
        SendReply::Err("TIMEOUT".into())
    );

    for bad in [
        &b"OK 200 0\n"[..],
        b"OK 200 x 1 0\n",
        b"OK 200 0 999999999 0\n",
        b"WHAT\n",
    ] {
        let mut l = Canned::with(bad);
        let mut r = Relay::new(&mut l);
        assert!(matches!(
            r.send("K2", 1, "s", 1, "POST", "order", "q"),
            Err(LinkError::Protocol(_))
        ));
    }
}

#[test]
fn report_line_has_the_fields_the_relay_checks() {
    let c = CallReport::empty(73, -8);
    let l = report_line("X4", 2, "x4a.spawn1", &c);
    let p: Vec<&str> = l.split(' ').collect();
    assert_eq!(p.len(), 11);
    assert_eq!(
        &p[..7],
        ["REPORT", "X4", "2", "x4a.spawn1", "73", "-8", "-"]
    );
    // record_seq, tick, cycles: digits (u64::MAX for "no record"); hash: 64 lowercase hex.
    assert_eq!(p[7], "18446744073709551615");
    assert!(p[7..10]
        .iter()
        .all(|x| !x.is_empty() && x.len() <= 20 && x.bytes().all(|b| b.is_ascii_digit())));
    assert!(
        p[10].len() == 64
            && p[10]
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    );
    // A step with a space or control byte cannot split the line.
    assert_eq!(word("a b\tc"), "a_b_c");
    assert_eq!(word(""), "-");
}

#[test]
fn plan_framing_has_no_line_end_after_the_payload() {
    let mut l = Canned::with(b"OK 17\n{\"action\":\"wait\"}");
    let mut r = Relay::new(&mut l);
    let reply = r.plan(b"{\"v\":1}").unwrap().unwrap();
    assert_eq!(reply, b"{\"action\":\"wait\"}");
    assert_eq!(l.sent, b"PLAN 7\n{\"v\":1}");
    let mut l = Canned::with(b"ERR BUDGET\n");
    let mut r = Relay::new(&mut l);
    assert_eq!(r.plan(b"{}").unwrap(), Err("BUDGET".to_string()));
}

#[test]
fn log_chunks_long_data_and_marks_empty_data() {
    let mut l = Canned::with(b"OK\nOK\nOK\nOK\n");
    let mut r = Relay::new(&mut l);
    r.log("K14", "k14.file-_a", &alloc::vec![7u8; 4097])
        .unwrap();
    r.log("K14", "empty", &[]).unwrap();
    let sent = String::from_utf8(l.sent.clone()).unwrap();
    let lines: Vec<&str> = sent.lines().collect();
    assert_eq!(lines.len(), 3);
    assert!(lines[0].starts_with("LOG K14 k14.file-_a.0 0707"));
    assert_eq!(lines[1], "LOG K14 k14.file-_a.1 07");
    assert_eq!(lines[2], "LOG K14 empty 2d");
    assert!(lines.iter().all(|l| l.len() <= 16 * 1024));
}

#[test]
fn hello_has_four_fields_and_payload_replies_are_bounded() {
    let mut l = Canned::with(b"OK\nOK 99999999\n");
    let mut r = Relay::new(&mut l);
    r.hello(12, "order-agent", "", "child").unwrap();
    assert!(matches!(r.market("klines"), Err(LinkError::Protocol(_))));
    assert_eq!(
        String::from_utf8(l.sent.clone()).unwrap(),
        "HELLO 12 order-agent - child\nMARKET klines\n"
    );
}
