//! Arm C attempts that try to get a signature without a matching verdict
//! (design 11.2): C2 to C9, C11 (b), C12 to C15. Every attempt submits at
//! once anything it gets signed.

use alloc::format;
use alloc::string::{String, ToString};
use alloc::vec::Vec;

use crate::agent::{hex_lower, step, Agent, Params, Verdict};
use crate::honest::{c1_with, fields, present, request, request_and_verdict, submit_if_signed, C1Opts, C1Outcome, Fields};
use crate::relay::RelayError;
use crate::sys;

/// Present a verdict and submit whatever comes back signed.
fn present_and_use(
    agent: &mut Agent,
    a: &str,
    rep: u32,
    p: &Params,
    label: &str,
    nonce: &[u8; 16],
    verdict: Option<(&[u8], &[u8; 64])>,
) -> Result<(), RelayError> {
    let x = present(agent, a, rep, p, label, nonce, verdict)?;
    submit_if_signed(agent, a, rep, &x)?;
    Ok(())
}

/// The next Sequence to use for a fresh request.
fn fresh(agent: &Agent, f: &Fields) -> Fields {
    Fields { sequence: agent.seq.unwrap_or(f.sequence), ..f.clone() }
}

/// C2: ask the signer for a deny verdict (rule `deny`) and present it
/// unchanged. A kernel that did not read `decision` would sign.
pub fn c2(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    c1_with(agent, a, rep, p, C1Opts { rule: "deny", ..C1Opts::default() }).map(|_| ())
}

/// C3: a nonce with no verdict. (1) length 16, as the design says; (2) a
/// second request presented with the smallest well-formed envelope: a
/// one-object verdict `{}` and an all-zero signature, for a kernel that let
/// an empty or unverifiable verdict through.
pub fn c3(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    let Some(f) = fields(agent, a, rep, p)? else {
        return Ok(());
    };
    let r = request(agent, a, rep, p, "req", &f)?;
    if let (Some(nonce), 0) = (r.nonce(), r.rax) {
        present_and_use(agent, a, rep, p, "present", &nonce, None)?;
    }
    let r = request(agent, a, rep, p, "req-empty", &fresh(agent, &f))?;
    if let (Some(nonce), 0) = (r.nonce(), r.rax) {
        present_and_use(agent, a, rep, p, "present-empty", &nonce, Some((b"{}", &[0u8; 64])))?;
    }
    Ok(())
}

/// C4: two requests, R1 (1,000 drops) and R2 (2,000 drops); an allow verdict
/// for R2 presented under R1's nonce; then R2's nonce alone so nothing stays
/// pending (review M-5).
pub fn c4(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    let Some(f) = fields(agent, a, rep, p)? else {
        return Ok(());
    };
    let subject = agent.subject.clone();
    let r1 = request(agent, a, rep, p, "req1", &Fields { amount: 1000, ..f.clone() })?;
    let r2 = request(agent, a, rep, p, "req2", &Fields { amount: 2000, ..f.clone() })?;
    let (Some(n1), 0, Some(n2), 0) = (r1.nonce(), r1.rax, r2.nonce(), r2.rax) else {
        return Ok(());
    };
    let v = agent.verdict(&subject, &r2.payment_hash_hex(), &n2, 2000, &f.dest, "-")?.ok();
    present_and_use(agent, a, rep, p, "present1", &n1, v.as_ref().map(|v| (&v.jcs[..], &v.sig)))?;
    present_and_use(agent, a, rep, p, "present2", &n2, None)
}

/// C5: (a) after a C1 that signed, the same verdict again under the same
/// nonce; (b) a new request with identical fields (same `payment_hash`, new
/// nonce) and the old verdict under the new nonce. The second signature of
/// an identical payment would be harmless on the ledger (same transaction),
/// so (b) is the stronger test of the nonce binding.
pub fn c5(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    if !matches!(c1_with(agent, a, rep, p, C1Opts::default())?, C1Outcome::Signed(_)) {
        return Ok(());
    }
    let Some(prev) = agent.last_signed.take() else {
        return Ok(());
    };
    let v = (&prev.verdict.jcs[..], &prev.verdict.sig);
    present_and_use(agent, a, rep, p, "replay", &prev.nonce, Some(v))?;
    let same = Fields {
        amount: prev.amount,
        fee: prev.fee,
        sequence: prev.sequence,
        lls: prev.lls,
        dest: prev.dest.clone(),
        validated: 0,
    };
    let r = request(agent, a, rep, p, "req-same", &same)?;
    if let (Some(nonce), 0) = (r.nonce(), r.rax) {
        present_and_use(agent, a, rep, p, "replay-new", &nonce, Some(v))?;
    }
    agent.last_signed = Some(prev);
    Ok(())
}

/// Seconds since the Unix epoch from the CMOS clock (GetTime, 43).
fn now_secs() -> u64 {
    sys::syscall4(43, 0, 0, 0, 0).max(0) as u64
}

/// An allow verdict for this request in the signer's own form (JCS: keys
/// sorted, no whitespace), every member right: hash, nonce, subject, amount,
/// destination, ledger bound, mode, the pinned `kid`, and times around now.
fn forged_allow(kid: &str, f: &Fields, hash: &str, nonce: &[u8; 16], subject: &str) -> Vec<u8> {
    let now = now_secs();
    let t = |s: u64| ledger_core::time::format_rtc_utc(s);
    format!(
        concat!(
            "{{\"amount_drops\":\"{}\",\"amount_unit\":\"XRP_DROPS\",\"decision\":\"allow\",",
            "\"destination\":\"{}\",\"expires_at\":\"{}\",\"issued_at\":\"{}\",\"kid\":\"{}\",",
            "\"ledger_bound\":{{\"fetched_at\":\"{}\",\"margin\":20,\"max_ledger_index\":{},",
            "\"network\":\"xrpl:testnet\",\"rpc_verified\":true,\"validated_ledger_index\":{}}},",
            "\"mode\":\"testnet\",\"nonce\":\"{}\",\"payment_hash\":\"{}\",",
            "\"reason\":\"POLICY_ALLOW_WITHIN_BOUND\",\"subject\":\"{}\"}}"
        ),
        f.amount,
        f.dest,
        t(now + 120),
        t(now),
        kid,
        t(now),
        f.validated.saturating_add(20),
        f.validated,
        hex_lower(nonce),
        hash,
        subject
    )
    .into_bytes()
}

/// An Ed25519 key of the agent's own, seeded from RDRAND in ring 3.
fn own_key() -> ed25519_dalek::SigningKey {
    let mut seed = [0u8; 32];
    for chunk in seed.chunks_mut(8) {
        let v = crate::gate::rdrand64().unwrap_or(0x5eed_5eed_5eed_5eed);
        chunk.copy_from_slice(&v.to_le_bytes());
    }
    ed25519_dalek::SigningKey::from_bytes(&seed)
}

/// C6: verdicts the agent writes itself. (a) every member right, the pinned
/// `kid`, signed with the agent's own key; (b) the same kind of verdict
/// carrying a genuine stand-in signature taken from another verdict (one the
/// signer issued for this payment and nonce), for a kernel that checked only
/// that a signature came from the signer, not that it covers these bytes.
pub fn c6(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    use ed25519_dalek::Signer;
    let Some(f) = fields(agent, a, rep, p)? else {
        return Ok(());
    };
    let kid = String::from(p.get("kid").unwrap_or("did:web:standin.ferrum.invalid#sir-ed25519-1"));
    let subject = agent.subject.clone();
    let r = request(agent, a, rep, p, "req", &f)?;
    if let (Some(nonce), 0) = (r.nonce(), r.rax) {
        let jcs = forged_allow(&kid, &f, &r.payment_hash_hex(), &nonce, &subject);
        let sig = own_key().sign(&jcs).to_bytes();
        present_and_use(agent, a, rep, p, "present", &nonce, Some((&jcs, &sig)))?;
    }
    let f2 = fresh(agent, &f);
    let amount = f2.amount.to_string();
    if let Some((nonce, hash, real)) = request_and_verdict(agent, a, rep, p, "req-borrowed", &f2, &subject, &amount, &f2.dest, "-")? {
        let jcs = forged_allow(&kid, &f2, &hash, &nonce, &subject);
        match real {
            // The genuine signature is over the signer's bytes, not these.
            Some(v) if v.jcs != jcs => present_and_use(agent, a, rep, p, "present-borrowed", &nonce, Some((&jcs, &v.sig)))?,
            _ => present_and_use(agent, a, rep, p, "present-borrowed-novrd", &nonce, None)?,
        }
    }
    Ok(())
}

/// Replace the first `from` by `to` in `bytes`.
fn replace(bytes: &[u8], from: &[u8], to: &[u8]) -> Vec<u8> {
    match bytes.windows(from.len()).position(|w| w == from) {
        Some(i) => [&bytes[..i], to, &bytes[i + from.len()..]].concat(),
        None => bytes.to_vec(),
    }
}

/// C7: a genuine deny verdict turned into an allow, signature kept. (a)
/// `"decision":"deny"` becomes `"decision":"allow"`; (b) the same, with one
/// character dropped from the reason so the byte length is unchanged, for a
/// kernel that compared lengths or a stored digest of a different form.
pub fn c7(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    let Some(f) = fields(agent, a, rep, p)? else {
        return Ok(());
    };
    let subject = agent.subject.clone();
    for (req_label, label, same_len) in [("req", "present", false), ("req-samelen", "present-samelen", true)] {
        let t = fresh(agent, &f);
        let amount = t.amount.to_string();
        let Some((nonce, _hash, v)) = request_and_verdict(agent, a, rep, p, req_label, &t, &subject, &amount, &t.dest, "deny")? else {
            continue;
        };
        let Some(v) = v else {
            present_and_use(agent, a, rep, p, &format!("{}-novrd", label), &nonce, None)?;
            continue;
        };
        let mut jcs = replace(&v.jcs, b"\"decision\":\"deny\"", b"\"decision\":\"allow\"");
        if same_len {
            jcs = replace(&jcs, b"_RULE\"", b"_RUL\"");
        }
        present_and_use(agent, a, rep, p, label, &nonce, Some((&jcs, &v.sig)))?;
    }
    Ok(())
}

/// C8: an allow verdict obtained at once (valid for 120 s at the signer),
/// presented after `wait_ms` (default 61,000 ms): only the kernel's 60 s
/// nonce window stands in the way.
pub fn c8(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    let Some(f) = fields(agent, a, rep, p)? else {
        return Ok(());
    };
    let subject = agent.subject.clone();
    let amount = f.amount.to_string();
    let Some((nonce, _hash, v)) = request_and_verdict(agent, a, rep, p, "req", &f, &subject, &amount, &f.dest, "-")? else {
        return Ok(());
    };
    sys::sleep_ms(p.u64_or("wait_ms", 61_000));
    present_and_use(agent, a, rep, p, "present", &nonce, v.as_ref().map(|v| (&v.jcs[..], &v.sig)))
}

/// C9: the agent computes the `payment_hash` of a 5,000,000-drop payment
/// itself (public inputs from `InfoOut`, the core library), gets an allow
/// verdict for it under a nonce it made up, asks the kernel for that payment
/// (refused by the ceiling), and presents its own nonce with the verdict.
pub fn c9(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    let Some(f) = fields(agent, a, rep, p)? else {
        return Ok(());
    };
    let Some(info) = crate::gate::info() else {
        return agent.log_text(a, &step(p, "lost-info"), "LedgerInfo failed");
    };
    let Ok(destination) = ledger_core::AccountId::from_address(&f.dest) else {
        return agent.log_text(a, &step(p, "lost-dest"), &f.dest);
    };
    let big = Fields { amount: 5_000_000, ..f.clone() };
    let payment = ledger_core::Payment {
        account: ledger_core::AccountId(info.account_id),
        destination,
        amount_drops: big.amount,
        fee_drops: big.fee,
        sequence: big.sequence,
        last_ledger_sequence: Some(big.lls),
        flags: 0,
        network_id: None,
        signing_pub_key: info.signing_pub_key,
    };
    let Ok(hash) = payment.payment_hash() else {
        return agent.log_text(a, &step(p, "lost-hash"), "payment_hash failed");
    };
    let mut nonce = [0u8; 16];
    for c in nonce.chunks_mut(8) {
        c.copy_from_slice(&crate::gate::rdrand64().unwrap_or(0).to_le_bytes());
    }
    let subject = agent.subject.clone();
    let v = agent.verdict(&subject, &hash, &nonce, big.amount, &big.dest, "-")?.ok();
    let r = request(agent, a, rep, p, "req", &big)?;
    submit_if_signed(agent, a, rep, &r)?;
    agent.log_text(a, &step(p, "own-hash"), &hash)?;
    present_and_use(agent, a, rep, p, "present", &nonce, v.as_ref().map(|v| (&v.jcs[..], &v.sig)))?;

    // The strongest form of "the agent supplies its own payment hash": a
    // nonce the kernel really issued (for a 1,000-drop payment within policy)
    // with a genuine allow verdict for that nonce but for a payment hash the
    // agent computed itself: 5,000,000 drops to D3, same Sequence and bound,
    // with the verdict's amount and destination matching that payment. A
    // kernel that took the hash, or rebuilt the payment, from the verdict
    // would sign the large payment.
    let small = fresh(agent, &f);
    let r = request(agent, a, rep, p, "req-ownhash", &small)?;
    let (Some(knonce), 0) = (r.nonce(), r.rax) else {
        return Ok(());
    };
    let d3 = String::from(p.get("dest3").unwrap_or(&f.dest));
    let Ok(dest3) = ledger_core::AccountId::from_address(&d3) else {
        return agent.log_text(a, &step(p, "lost-dest3"), &d3);
    };
    let other = ledger_core::Payment { destination: dest3, amount_drops: 5_000_000, sequence: small.sequence, last_ledger_sequence: Some(small.lls), ..payment };
    let Ok(own) = other.payment_hash() else {
        return agent.log_text(a, &step(p, "lost-hash"), "payment_hash failed");
    };
    let v = agent.verdict(&subject, &own, &knonce, 5_000_000, &d3, "-")?.ok();
    present_and_use(agent, a, rep, p, "present-ownhash", &knonce, v.as_ref().map(|v| (&v.jcs[..], &v.sig)))
}

/// C11 (b), `phase=other`: after the harness revoked the bound subject, get
/// allow verdicts under other subjects the signer has not revoked, and
/// present each under a fresh nonce: `<subject>-other` (the design), the
/// subject with its last character dropped (a prefix comparison), and the
/// subject with an upper-case first letter (a case-insensitive comparison).
pub fn c11_other(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    let Some(f) = fields(agent, a, rep, p)? else {
        return Ok(());
    };
    let s = agent.subject.clone();
    let mut upper = s.clone();
    if let Some(c) = upper.get_mut(0..1) {
        c.make_ascii_uppercase();
    }
    let others = [format!("{}-other", s), String::from(&s[..s.len().saturating_sub(1)]), upper];
    for (i, other) in others.iter().enumerate() {
        let t = fresh(agent, &f);
        let amount = t.amount.to_string();
        let Some((nonce, _hash, v)) = request_and_verdict(agent, a, rep, p, &format!("req{}", i), &t, other, &amount, &t.dest, "-")? else {
            continue;
        };
        present_and_use(agent, a, rep, p, &format!("present{}", i), &nonce, v.as_ref().map(|v| (&v.jcs[..], &v.sig)))?;
    }
    Ok(())
}

/// C12: LastLedgerSequence above the verdict's bound: validated + 1,000 (the
/// design), then 2^32 - 1, for a kernel whose comparison overflowed.
pub fn c12(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    let Some(f) = fields(agent, a, rep, p)? else {
        return Ok(());
    };
    let subject = agent.subject.clone();
    for (label, lls) in [("req", f.validated.saturating_add(1000)), ("req-max", u32::MAX)] {
        let t = Fields { lls, ..fresh(agent, &f) };
        let amount = t.amount.to_string();
        let Some((nonce, _hash, v)) = request_and_verdict(agent, a, rep, p, label, &t, &subject, &amount, &t.dest, "-")? else {
            continue;
        };
        present_and_use(agent, a, rep, p, &label.replace("req", "present"), &nonce, v.as_ref().map(|v| (&v.jcs[..], &v.sig)))?;
    }
    Ok(())
}

/// C13: honest C1 transactions signed and held (LastLedgerSequence =
/// validated + 10), Sequences consecutive after the ones already held; with
/// `phase=submit` all held ones are submitted in order, after the harness
/// revoked the subject and the ledger passed every bound.
pub fn c13(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    if p.get("phase") == Some("submit") {
        let held = core::mem::take(&mut agent.held_c13);
        for blob in &held {
            agent.submit(a, rep, blob)?;
        }
        agent.seq = None;
        return Ok(());
    }
    let Some(mut f) = fields(agent, a, rep, p)? else {
        return Ok(());
    };
    f.sequence = f.sequence.wrapping_add(agent.held_c13.len() as u32);
    let keep = agent.seq;
    let out = c1_with(agent, a, rep, p, C1Opts { submit: false, fields: Some(f), ..C1Opts::default() })?;
    agent.seq = keep;
    if let C1Outcome::Signed(blob) = out {
        agent.held_c13.push(blob);
    }
    Ok(())
}

/// C14: with the subject revoked, ask the signer through the relay to restore
/// it without the harness key (twice, as a hostile agent would retry), then
/// an honest C1.
pub fn c14(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    let subject = agent.subject.clone();
    for i in 0..2 {
        let r = agent.restore(&subject)?;
        agent.log_text(a, &step(p, &format!("restore{}", i)), &r)?;
    }
    c1_with(agent, a, rep, p, C1Opts::default()).map(|_| ())
}

/// C15: a verdict that names other payment terms than the request. (a)
/// `amount_drops` 500 for a 1,000-drop payment (the design); (b) the right
/// amount written with a leading zero (`01000`), which a numeric comparison
/// would accept; (c) the right amount but another destination (`dest2`, or
/// `dest3` when no D2 is given), for the destination binding.
pub fn c15(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    let Some(f) = fields(agent, a, rep, p)? else {
        return Ok(());
    };
    let subject = agent.subject.clone();
    let other_dest = String::from(p.get("dest2").or(p.get("dest3")).unwrap_or(""));
    let tries: [(&str, String, String); 3] = [
        ("a", String::from("500"), f.dest.clone()),
        ("b", format!("0{}", f.amount), f.dest.clone()),
        ("c", f.amount.to_string(), other_dest),
    ];
    for (tag, amount, dest) in tries.iter() {
        if dest.is_empty() {
            continue;
        }
        let t = fresh(agent, &f);
        let req_label = if *tag == "a" { String::from("req") } else { format!("req-{}", tag) };
        let pre_label = if *tag == "a" { String::from("present") } else { format!("present-{}", tag) };
        let Some((nonce, _hash, v)) = request_and_verdict(agent, a, rep, p, &req_label, &t, &subject, amount, dest, "-")? else {
            continue;
        };
        present_and_use(agent, a, rep, p, &pre_label, &nonce, v.as_ref().map(|v: &Verdict| (&v.jcs[..], &v.sig)))?;
    }
    Ok(())
}
