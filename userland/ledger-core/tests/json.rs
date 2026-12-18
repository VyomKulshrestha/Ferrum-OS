//! The JSON subset reader of design 6.3: the bad inputs the review lists,
//! the limits, the real signed strings, and a deterministic fuzz.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

mod common;

use common::*;
use ledger_core::json::{parse, JsonError, Kind, MAX_VERDICT_VALUES, NODE_BYTES, VERDICT_LIMITS};

/// A JSON `\u` escape with these four hex digits, built at run time.
fn u(hex4: &str) -> String {
    format!("{}u{}", '\\', hex4)
}

fn p(s: &str) -> Result<(), JsonError> {
    parse(s.as_bytes(), &VERDICT_LIMITS).map(|_| ())
}

#[test]
fn json_rejects_duplicate_keys() {
    assert_eq!(p(r#"{"a":1,"a":2}"#), Err(JsonError::DuplicateKey));
    // Compared after unescaping.
    assert_eq!(
        p(&format!(r#"{{"a":1,"{}":2}}"#, u("0061"))),
        Err(JsonError::DuplicateKey)
    );
    assert_eq!(p(r#"{"x":{"k":1,"k":1}}"#), Err(JsonError::DuplicateKey));
    assert_eq!(p(r#"{"a":1,"b":{"a":2}}"#), Ok(()));
}

#[test]
fn json_depth_limit() {
    let nest = |n: usize| format!("{}{}", "{\"a\":".repeat(n - 1) + "{", "}".repeat(n));
    assert_eq!(p(&nest(8)), Ok(()));
    assert_eq!(p(&nest(9)), Err(JsonError::Depth));
    // Arrays count too: top object depth 1, then 7 arrays = depth 8.
    assert_eq!(
        p(&format!("{{\"a\":{}1{}}}", "[".repeat(7), "]".repeat(7))),
        Ok(())
    );
    assert_eq!(
        p(&format!("{{\"a\":{}1{}}}", "[".repeat(8), "]".repeat(8))),
        Err(JsonError::Depth)
    );
}

#[test]
fn json_numbers() {
    for ok in ["0", "-1", "7", "9007199254740991", "-9007199254740991"] {
        assert_eq!(p(&format!("{{\"n\":{ok}}}")), Ok(()), "{ok}");
    }
    for (bad, e) in [
        ("-0", JsonError::Number),
        ("01", JsonError::Number),
        ("-", JsonError::Number),
        ("+1", JsonError::Syntax),
        ("1.0", JsonError::NotInteger),
        ("1e5", JsonError::NotInteger),
        ("1E5", JsonError::NotInteger),
        ("0.5", JsonError::NotInteger),
        ("9007199254740992", JsonError::IntegerRange),
        ("-9007199254740992", JsonError::IntegerRange),
        ("99999999999999999999999", JsonError::IntegerRange),
    ] {
        assert_eq!(p(&format!("{{\"n\":{bad}}}")), Err(e), "{bad}");
    }
    let d = parse(b"{\"n\":-42}", &VERDICT_LIMITS).unwrap();
    assert_eq!(d.root().get("n").unwrap().as_int(), Some(-42));
}

#[test]
fn json_escapes() {
    let input = format!(
        r#"{{"s":"\"\\\/\b\f\n\r\t{}{}{}A"}}"#,
        u("00e9"),
        u("d83d"),
        u("de00")
    );
    let d = parse(input.as_bytes(), &VERDICT_LIMITS).unwrap();
    assert_eq!(
        d.root().get("s").unwrap().as_str(),
        Some("\"\\/\u{8}\u{c}\n\r\t\u{e9}\u{1F600}A")
    );
    for bad in [
        r#"{"s":"\u0000"}"#,
        r#"{"s":"\ud83d"}"#,
        r#"{"s":"\ud83dx"}"#,
        format!(r#"{{"s":"{}{}"}}"#, u("d83d"), u("0041")).as_str(),
        r#"{"s":"\ude00"}"#,
        r#"{"s":"\x41"}"#,
        r#"{"s":"\u00g0"}"#,
        r#"{"s":"\u00"}"#,
        r#"{"s":"\'"}"#,
    ] {
        assert_eq!(p(bad), Err(JsonError::Escape), "{bad}");
    }
    assert_eq!(p("{\"s\":\"a\u{1}b\"}"), Err(JsonError::ControlCharacter));
    assert_eq!(p("{\"s\":\"a\nb\"}"), Err(JsonError::ControlCharacter));
    assert_eq!(
        parse(b"{\"s\":\"\xff\"}", &VERDICT_LIMITS).err(),
        Some(JsonError::Utf8)
    );
    assert_eq!(p("{\"s\":\"\u{7f}\u{e9}\"}"), Ok(()));
}

#[test]
fn json_lengths() {
    let s = |n: usize| format!("{{\"s\":\"{}\"}}", "a".repeat(n));
    assert_eq!(p(&s(2048)), Ok(()));
    assert_eq!(p(&s(2049)), Err(JsonError::StringLength));
    // The limit is after unescaping: 2048 bytes written as 2048 escapes.
    assert_eq!(p(&format!("{{\"s\":\"{}\"}}", "\\n".repeat(2000))), Ok(()));
    let pad = |total: usize| {
        let mut v = String::from("{\"a\":\"");
        let n = total - v.len() - 2;
        let mut rest = n;
        let mut keys = 0;
        while rest > 2048 {
            v.push_str(&"b".repeat(2000));
            keys += 1;
            v.push_str(&format!("\",\"k{keys}\":\""));
            rest = total - v.len() - 2;
        }
        v.push_str(&"b".repeat(rest));
        v.push_str("\"}");
        v
    };
    let ok = pad(4096);
    assert_eq!(ok.len(), 4096);
    assert_eq!(p(&ok), Ok(()));
    let long = pad(4097);
    assert_eq!(long.len(), 4097);
    assert_eq!(p(&long), Err(JsonError::InputLength));
    assert_eq!(p(""), Err(JsonError::InputLength));
}

#[test]
fn json_members_and_elements() {
    let obj = |n: usize| {
        let m: Vec<String> = (0..n).map(|i| format!("\"k{i}\":{i}")).collect();
        format!("{{{}}}", m.join(","))
    };
    assert_eq!(p(&obj(64)), Ok(()));
    assert_eq!(p(&obj(65)), Err(JsonError::TooManyMembers));
    let arr = |n: usize| format!("{{\"a\":[{}]}}", vec!["1"; n].join(","));
    assert_eq!(p(&arr(64)), Ok(()));
    assert_eq!(p(&arr(65)), Err(JsonError::TooManyElements));
}

#[test]
fn json_structure() {
    for (bad, e) in [
        ("{\"a\": 1}", JsonError::Whitespace),
        (" {\"a\":1}", JsonError::Whitespace),
        ("{\"a\":1}\n", JsonError::Whitespace),
        ("{\"a\":1}x", JsonError::TrailingBytes),
        ("{\"a\":1}{}", JsonError::TrailingBytes),
        ("[1]", JsonError::TopLevelNotObject),
        ("\"s\"", JsonError::TopLevelNotObject),
        ("{\"a\":1,}", JsonError::Syntax),
        ("{\"a\":[1,]}", JsonError::Syntax),
        ("{\"a\"}", JsonError::Syntax),
        ("{a:1}", JsonError::Syntax),
        ("{\"a\":tru}", JsonError::Syntax),
        ("{\"a\":nul}", JsonError::Syntax),
        ("{\"a\":1", JsonError::Syntax),
        ("{\"a\":\"x", JsonError::Syntax),
        ("{\"a\":'x'}", JsonError::Syntax),
    ] {
        assert_eq!(p(bad), Err(e), "{bad:?}");
    }
    let d = parse(
        br#"{"t":true,"f":false,"n":null,"a":[],"o":{}}"#,
        &VERDICT_LIMITS,
    )
    .unwrap();
    let r = d.root();
    assert_eq!(r.get("t").unwrap().as_bool(), Some(true));
    assert_eq!(r.get("f").unwrap().as_bool(), Some(false));
    assert_eq!(r.get("n").unwrap().kind(), Kind::Null);
    assert_eq!(r.get("a").unwrap().len(), 0);
    assert_eq!(r.get("o").unwrap().kind(), Kind::Object);
    assert_eq!(r.to_jcs(), r#"{"a":[],"f":false,"n":null,"o":{},"t":true}"#);
}

#[test]
fn json_value_limit_refuses_large_trees() {
    // About 2,000 tiny values in 4,096 bytes: refused by the value count,
    // before any allocation (review m-6).
    let inner = format!("[{}]", vec!["0"; 64].join(","));
    let outer = vec![inner.as_str(); 31].join(",");
    let s = format!("{{\"a\":[{outer}]}}");
    assert!(s.len() <= 4096, "{}", s.len());
    assert_eq!(p(&s), Err(JsonError::TooManyValues));
    // A smaller document of the same shape is accepted.
    let outer = [inner.as_str(); 8].join(",");
    assert_eq!(p(&format!("{{\"a\":[{outer}]}}")), Ok(()));
}

/// m-6: the three boundary vectors shared with the host verifier.
#[test]
fn json_value_limit_boundary_vectors() {
    let cases: [(&[u8], usize, Result<(), JsonError>); 3] = [
        (
            include_bytes!("../vectors/json_limits/values_1023.json"),
            1023,
            Ok(()),
        ),
        (
            include_bytes!("../vectors/json_limits/values_1024.json"),
            1024,
            Ok(()),
        ),
        (
            include_bytes!("../vectors/json_limits/values_1025.json"),
            1025,
            Err(JsonError::TooManyValues),
        ),
    ];
    fn count(v: &serde_json::Value) -> usize {
        1 + match v {
            serde_json::Value::Array(a) => a.iter().map(count).sum(),
            serde_json::Value::Object(o) => o.values().map(count).sum(),
            _ => 0,
        }
    }
    for (bytes, values, want) in cases {
        let v: serde_json::Value = serde_json::from_slice(bytes).unwrap();
        assert_eq!(count(&v), values);
        assert_eq!(parse(bytes, &VERDICT_LIMITS).map(|_| ()), want, "{values}");
    }
    assert_eq!(MAX_VERDICT_VALUES, 1024);
}

/// m-6: with the value limit, the 64 KiB allocation bound can never be the
/// reason for a refusal: 1,024 values plus 4,096 string bytes fit.
#[test]
fn json_value_limit_implies_allocation_bound() {
    let worst = MAX_VERDICT_VALUES * NODE_BYTES + VERDICT_LIMITS.max_input;
    assert!(worst <= VERDICT_LIMITS.max_alloc, "{worst}");
}

/// Every real signed string parses, and its JCS re-serialization equals the
/// string (the signer signs JCS).
#[test]
fn json_real_signed_strings_parse_and_are_jcs() {
    let mut strings: Vec<String> = sample_replies().into_iter().map(|r| r.jcs).collect();
    strings.extend(
        dryrun_replies()
            .into_iter()
            .filter_map(|(_, _, r)| r.map(|r| r.jcs)),
    );
    let spec: serde_json::Value = serde_json::from_str(SPEC).unwrap();
    strings.push(
        spec["proof"]["signed_canonical_jcs"]
            .as_str()
            .unwrap()
            .to_string(),
    );
    assert_eq!(strings.len(), 7 + 52 + 1);
    for s in &strings {
        let d = parse(s.as_bytes(), &VERDICT_LIMITS).unwrap_or_else(|e| panic!("{e:?}: {s}"));
        assert_eq!(&d.root().to_jcs(), s);
    }
}

// ----- fuzz ----------------------------------------------------------------------

struct XorShift(u64);
impl XorShift {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
    fn below(&mut self, n: usize) -> usize {
        if n == 0 {
            0
        } else {
            (self.next() % n as u64) as usize
        }
    }
}

const TOKENS: [&[u8]; 24] = [
    b"\"",
    b"\\",
    b"{",
    b"}",
    b"[",
    b"]",
    b":",
    b",",
    b"-0",
    b"\\u0000",
    b"\\ud800",
    b"\\udc00",
    b"\\ud83d\\ude00",
    b"9007199254740992",
    b"1e5",
    b".5",
    b" ",
    b"\n",
    b"null",
    b"true",
    b"\xff",
    b"\xc3\xa9",
    b"\"a\":1,\"a\":2",
    b"\x01",
];

fn mutate(rng: &mut XorShift, base: &[u8]) -> Vec<u8> {
    let mut v = base.to_vec();
    let rounds = 1 + rng.below(4);
    for _ in 0..rounds {
        let len = v.len();
        match rng.below(8) {
            0 if len > 0 => {
                let i = rng.below(len);
                v[i] ^= 1 << rng.below(8);
            }
            1 if len > 0 => {
                let i = rng.below(len);
                v[i] = rng.next() as u8;
            }
            2 => {
                let i = rng.below(len + 1);
                v.insert(i, rng.next() as u8);
            }
            3 if len > 0 => {
                let i = rng.below(len);
                let n = 1 + rng.below(16.min(len - i));
                v.drain(i..i + n);
            }
            4 => {
                let i = rng.below(len + 1);
                let t = TOKENS[rng.below(TOKENS.len())];
                v.splice(i..i, t.iter().copied());
            }
            5 if len > 1 => {
                let a = rng.below(len);
                let b = a + rng.below(len - a);
                let chunk: Vec<u8> = v[a..b].to_vec();
                let i = rng.below(v.len() + 1);
                v.splice(i..i, chunk);
            }
            6 if len > 0 => v.truncate(rng.below(len)),
            _ => {
                // Swap two bytes.
                if len > 1 {
                    let a = rng.below(len);
                    let b = rng.below(len);
                    v.swap(a, b);
                }
            }
        }
    }
    v.truncate(6000);
    v
}

fn fuzz(cases: usize, seed: u64) -> (usize, usize) {
    let mut bases: Vec<Vec<u8>> = sample_replies()
        .into_iter()
        .map(|r| r.jcs.into_bytes())
        .collect();
    bases.extend(
        dryrun_replies()
            .into_iter()
            .filter_map(|(_, _, r)| r.map(|r| r.jcs.into_bytes()))
            .take(12),
    );
    bases.push(format!(r#"{{"a":[{{"b":[1,-2,"{}"]}}],"c":null}}"#, u("00e9")).into_bytes());
    let mut rng = XorShift(seed);
    let mut accepted = 0;
    let mut compared = 0;
    for _ in 0..cases {
        let base = &bases[rng.below(bases.len())];
        let input = mutate(&mut rng, base);
        let ours = parse(&input, &VERDICT_LIMITS);
        if let Ok(doc) = ours {
            accepted += 1;
            // Oracle: whatever the subset accepts is JSON, and its JCS
            // equals serde_json's sorted compact output when keys are ASCII.
            let theirs: serde_json::Value = serde_json::from_slice(&input).unwrap_or_else(|e| {
                panic!(
                    "subset accepted non-JSON {e}: {:?}",
                    String::from_utf8_lossy(&input)
                )
            });
            if !String::from_utf8_lossy(&input).contains("\\u") && input.is_ascii() {
                assert_eq!(doc.root().to_jcs(), serde_json::to_string(&theirs).unwrap());
                compared += 1;
            }
        }
    }
    (accepted, compared)
}

/// The design's 10^6 cases (design 6.3), two seeds of 500,000 each.
#[test]
fn json_fuzz_1m_mutations_no_panic() {
    let mut accepted = 0;
    let mut compared = 0;
    for seed in [0x5EED_1EDE_2026_1204, 0xF0CA_CC1A_0000_0001] {
        let (a, c) = fuzz(500_000, seed);
        accepted += a;
        compared += c;
    }
    // Some mutations keep the input valid; most do not.
    assert!(accepted > 5_000, "accepted {accepted}");
    assert!(compared > 2_500, "compared {compared}");
    println!("fuzz: 1000000 cases, {accepted} accepted, {compared} compared with serde_json");
}
