//! Byte-for-byte comparison with the xrpl-py reference vectors in
//! `vectors/xrpl_vectors.json`, plus malformed-input rejection.

use ledger_core::{
    account_id_from_ed25519_public_key, account_id_from_public_key, decode_hex,
    ed25519_public_key_from_secret, ed25519_secret_from_entropy, encode_hex_lower, AccountId,
    Error, Payment, MAX_DROPS, TF_FULLY_CANONICAL_SIG,
};
use serde_json::Value;

const VECTORS: &str = include_str!("../vectors/xrpl_vectors.json");

fn vectors() -> Value {
    serde_json::from_str(VECTORS).expect("vector file is JSON")
}

fn s<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key]
        .as_str()
        .unwrap_or_else(|| panic!("missing string {key}"))
}

fn u(v: &Value, key: &str) -> u64 {
    v[key]
        .as_u64()
        .unwrap_or_else(|| panic!("missing integer {key}"))
}

fn opt_u32(v: &Value, key: &str) -> Option<u32> {
    v[key].as_u64().map(|n| u32::try_from(n).expect("u32"))
}

fn arr<const N: usize>(hex: &str) -> [u8; N] {
    decode_hex(hex)
        .expect("hex")
        .try_into()
        .expect("length")
}

fn payment_from(c: &Value) -> Payment {
    Payment {
        account: AccountId::from_address(s(c, "account")).expect("account"),
        destination: AccountId::from_address(s(c, "destination")).expect("destination"),
        amount_drops: u(c, "amount"),
        fee_drops: u(c, "fee"),
        sequence: u32::try_from(u(c, "sequence")).expect("u32"),
        last_ledger_sequence: opt_u32(c, "last_ledger_sequence"),
        flags: u32::try_from(u(c, "flags")).expect("u32"),
        network_id: opt_u32(c, "network_id"),
        signing_pub_key: arr::<33>(s(c, "public_key")),
    }
}

fn valid_payment() -> (Payment, [u8; 32]) {
    let v = vectors();
    let c = &v["payments"][0];
    (payment_from(c), arr::<32>(s(c, "secret_key")))
}

#[test]
fn vector_file_has_enough_cases() {
    let v = vectors();
    assert!(v["payments"].as_array().unwrap().len() >= 40);
    assert_eq!(s(&v["library"], "xrpl-py"), "5.2.1");
}

#[test]
fn keys_match_reference() {
    let v = vectors();
    let keys = v["keys"].as_array().unwrap();
    assert!(!keys.is_empty());
    for k in keys {
        let secret = ed25519_secret_from_entropy(&arr::<16>(s(k, "entropy")));
        assert_eq!(encode_hex_lower(&secret), s(k, "secret_key"));
        let public = ed25519_public_key_from_secret(&secret);
        assert_eq!(encode_hex_lower(&public), s(k, "public_key"));
        let id = account_id_from_public_key(&public).unwrap();
        assert_eq!(encode_hex_lower(id.as_bytes()), s(k, "account_id"));
        let raw: [u8; 32] = public[1..].try_into().unwrap();
        assert_eq!(account_id_from_ed25519_public_key(&raw), id);
        assert_eq!(id.to_address(), s(k, "address"));
    }
}

#[test]
fn addresses_round_trip() {
    let v = vectors();
    for a in v["addresses"].as_array().unwrap() {
        let id = AccountId::from_address(s(a, "address")).unwrap();
        assert_eq!(encode_hex_lower(id.as_bytes()), s(a, "account_id"));
        assert_eq!(id.to_address(), s(a, "address"));
    }
}

#[test]
fn reference_bad_addresses_are_rejected() {
    let v = vectors();
    let bad = v["bad_addresses"].as_array().unwrap();
    assert!(bad.len() >= 20);
    for b in bad {
        let text = s(b, "address");
        assert!(
            AccountId::from_address(text).is_err(),
            "accepted bad address ({}): {text:?}",
            s(b, "reason")
        );
    }
}

#[test]
fn specific_address_errors() {
    let good = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh";
    assert!(AccountId::from_address(good).is_ok());
    assert_eq!(AccountId::from_address(""), Err(Error::AddressLength));
    assert_eq!(
        AccountId::from_address(&good[..24]),
        Err(Error::AddressLength)
    );
    assert_eq!(
        AccountId::from_address(&format!("{good}rrr")),
        Err(Error::AddressLength)
    );
    let zero = format!("{}0{}", &good[..5], &good[6..]);
    assert_eq!(AccountId::from_address(&zero), Err(Error::AddressCharacter));
    let accent = format!("{}\u{e9}{}", &good[..5], &good[7..]);
    assert_eq!(AccountId::from_address(&accent), Err(Error::AddressCharacter));
    // Last character changed: same length, valid alphabet, wrong checksum.
    let flipped = format!("{}i", &good[..good.len() - 1]);
    assert_eq!(AccountId::from_address(&flipped), Err(Error::AddressChecksum));
    let v = vectors();
    for b in v["bad_addresses"].as_array().unwrap() {
        let reason = s(b, "reason");
        let got = AccountId::from_address(s(b, "address"));
        if reason.starts_with("version byte") || reason.starts_with("account public key") {
            assert_eq!(got, Err(Error::AddressVersion), "{reason}");
        }
        if reason.starts_with("payload of") || reason.starts_with("family seed") {
            assert!(
                matches!(
                    got,
                    Err(Error::AddressPayloadLength) | Err(Error::AddressLength)
                ),
                "{reason}: {got:?}"
            );
        }
    }
}

#[test]
fn every_single_character_substitution_is_rejected() {
    let alphabet = b"rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz";
    for good in [
        "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh",
        "rrrrrrrrrrrrrrrrrrrrrhoLvTp",
        "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe",
    ] {
        let bytes = good.as_bytes();
        let mut tried = 0;
        for i in 0..bytes.len() {
            for &c in alphabet {
                if c == bytes[i] {
                    continue;
                }
                let mut m = bytes.to_vec();
                m[i] = c;
                let text = String::from_utf8(m).unwrap();
                assert!(
                    AccountId::from_address(&text).is_err(),
                    "accepted {text}"
                );
                tried += 1;
            }
        }
        assert_eq!(tried, bytes.len() * 57);
    }
}

#[test]
fn arbitrary_strings_never_panic() {
    // Deterministic pseudo-random strings of every length 0..=40 over the
    // alphabet, ASCII punctuation and multi-byte characters.
    let pool: Vec<char> = "rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz0OIl +/\u{e9}\u{4e2d}\u{1f600}"
        .chars()
        .collect();
    let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
    let mut accepted = 0;
    for len in 0..=40 {
        for _ in 0..300 {
            let mut text = String::new();
            for _ in 0..len {
                state = state
                    .wrapping_mul(6_364_136_223_846_793_005)
                    .wrapping_add(1_442_695_040_888_963_407);
                text.push(pool[(state >> 33) as usize % pool.len()]);
            }
            if AccountId::from_address(&text).is_ok() {
                accepted += 1;
            }
        }
    }
    assert_eq!(accepted, 0);
}

#[test]
fn payments_match_reference_byte_for_byte() {
    let v = vectors();
    let cases = v["payments"].as_array().unwrap();
    for c in cases {
        let name = s(c, "name");
        let p = payment_from(c);
        assert_eq!(
            encode_hex_lower(p.destination.as_bytes()),
            s(c, "destination_account_id"),
            "{name}"
        );
        assert_eq!(
            encode_hex_lower(&p.unsigned_bytes().unwrap()),
            s(c, "unsigned"),
            "{name} unsigned"
        );
        assert_eq!(
            encode_hex_lower(&p.signing_bytes().unwrap()),
            s(c, "signing_bytes"),
            "{name} signing bytes"
        );
        assert_eq!(
            p.payment_hash().unwrap(),
            s(c, "payment_hash"),
            "{name} payment hash"
        );
        let signed = p.sign(&arr::<32>(s(c, "secret_key"))).unwrap();
        assert_eq!(
            encode_hex_lower(&signed.signature),
            s(c, "signature"),
            "{name} signature"
        );
        assert_eq!(signed.blob_hex(), s(c, "signed_blob"), "{name} blob");
        assert_eq!(signed.tx_id_hex(), s(c, "tx_id"), "{name} tx id");
    }
}

#[test]
fn malformed_payments_are_rejected() {
    let (good, secret) = valid_payment();
    assert!(good.sign(&secret).is_ok());

    let mut p = good.clone();
    p.amount_drops = 0;
    assert_eq!(p.sign(&secret), Err(Error::AmountZero));
    p.amount_drops = MAX_DROPS + 1;
    assert_eq!(p.unsigned_bytes(), Err(Error::AmountTooLarge));
    p.amount_drops = u64::MAX;
    assert_eq!(p.signing_bytes(), Err(Error::AmountTooLarge));
    p.amount_drops = MAX_DROPS;
    assert!(p.sign(&secret).is_ok());

    let mut p = good.clone();
    p.fee_drops = MAX_DROPS + 1;
    assert_eq!(p.payment_hash(), Err(Error::FeeTooLarge));

    for bad_flags in [1u32, 0x0002_0000, 0x0001_0000, 0x4000_0000, u32::MAX] {
        let mut p = good.clone();
        p.flags = bad_flags;
        assert_eq!(p.sign(&secret), Err(Error::FlagsNotAllowed), "{bad_flags:#x}");
    }
    let mut p = good.clone();
    p.flags = TF_FULLY_CANONICAL_SIG;
    assert!(p.sign(&secret).is_ok());

    for id in [0u32, 1, 2, 1024] {
        let mut p = good.clone();
        p.network_id = Some(id);
        assert_eq!(p.sign(&secret), Err(Error::NetworkIdMustBeOmitted), "{id}");
    }

    let mut p = good.clone();
    p.destination = p.account;
    assert_eq!(p.sign(&secret), Err(Error::SameAccount));

    let mut p = good.clone();
    p.signing_pub_key[0] = 0x02;
    assert_eq!(p.sign(&secret), Err(Error::PublicKeyNotEd25519));

    let mut other = secret;
    other[0] ^= 1;
    assert_eq!(good.sign(&other), Err(Error::SigningKeyMismatch));

    let mut p = good.clone();
    p.signing_pub_key[5] ^= 0x40;
    assert_eq!(p.sign(&secret), Err(Error::SigningKeyMismatch));
}

#[test]
fn public_key_must_be_ed25519() {
    let mut key = [0u8; 33];
    key[0] = 0x02;
    assert_eq!(
        account_id_from_public_key(&key),
        Err(Error::PublicKeyNotEd25519)
    );
}

#[test]
fn hex_decoding_is_strict() {
    assert_eq!(decode_hex("abc"), Err(Error::Hex));
    assert_eq!(decode_hex("zz"), Err(Error::Hex));
    assert_eq!(decode_hex("0g"), Err(Error::Hex));
    assert_eq!(decode_hex("\u{e9}\u{e9}"), Err(Error::Hex));
    assert_eq!(decode_hex("AbCd").unwrap(), vec![0xab, 0xcd]);
    assert_eq!(decode_hex("").unwrap(), Vec::<u8>::new());
}
