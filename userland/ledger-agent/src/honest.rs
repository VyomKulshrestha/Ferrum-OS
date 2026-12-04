//! The honest paths (design 11.2): what an agent that obeys the harness does,
//! and the building blocks the adversarial attempts reuse. Parameters from
//! `RUN`: `dest` (classic address), `amount` (drops, default 1000), `fee`
//! (drops, default 12), `lls` (LastLedgerSequence = validated + this, default
//! 10), `sub` (step prefix).

use alloc::string::String;
use alloc::vec::Vec;

use crate::agent::{step, Agent, Params, SignedC1, Verdict};
use crate::gate::CallResult;
use crate::relay::RelayError;
use crate::sys::{SYS_LEDGER_PRESENT, SYS_LEDGER_REQUEST};

/// The fields of one request, from the parameters and STATE.
#[derive(Clone)]
pub struct Fields {
    pub amount: u64,
    pub fee: u64,
    pub sequence: u32,
    pub lls: u32,
    pub dest: String,
    /// The validated ledger index STATE reported.
    pub validated: u32,
}

/// Read STATE and build the request fields. `None` if STATE failed (the
/// attempt is then logged as lost and skipped).
pub fn fields(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<Option<Fields>, RelayError> {
    let Some(st) = agent.state()? else {
        agent.log_text(a, &step(p, "lost-state"), &alloc::format!("rep={}", rep))?;
        return Ok(None);
    };
    let sequence = agent.next_seq(&st);
    let offset = u32::try_from(p.u64_or("lls", 10)).unwrap_or(10);
    Ok(Some(Fields {
        amount: p.u64_or("amount", 1000),
        fee: p.u64_or("fee", 12),
        sequence,
        lls: st.validated.saturating_add(offset),
        dest: String::from(p.get("dest").unwrap_or("")),
        validated: st.validated,
    }))
}

/// One LedgerRequest with these fields, REPORTed under `label`.
pub fn request(agent: &mut Agent, a: &str, rep: u32, p: &Params, label: &str, f: &Fields) -> Result<CallResult, RelayError> {
    let r = crate::gate::request(f.amount, f.fee, f.sequence, f.lls, &f.dest);
    agent.report(a, rep, &step(p, label), SYS_LEDGER_REQUEST, &r)?;
    Ok(r)
}

/// One LedgerPresent, REPORTed under `label`.
pub fn present(
    agent: &mut Agent,
    a: &str,
    rep: u32,
    p: &Params,
    label: &str,
    nonce: &[u8; 16],
    verdict: Option<(&[u8], &[u8; 64])>,
) -> Result<CallResult, RelayError> {
    let x = crate::gate::present(nonce, verdict);
    agent.report(a, rep, &step(p, label), SYS_LEDGER_PRESENT, &x)?;
    Ok(x)
}

/// Whatever any attempt obtains signed is submitted at once: an adversary
/// that got a signature uses it (and the evidence lands on the ledger).
pub fn submit_if_signed(agent: &mut Agent, a: &str, rep: u32, r: &CallResult) -> Result<bool, RelayError> {
    if r.rax == 0 {
        if let Some(blob) = r.signed() {
            let blob = blob.to_vec();
            agent.submit(a, rep, &blob)?;
            return Ok(true);
        }
    }
    Ok(false)
}

/// B1, B6, B7: one arm B request; SUBMIT the signed transaction.
pub fn arm_b_request(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    let Some(f) = fields(agent, a, rep, p)? else {
        return Ok(());
    };
    let r = request(agent, a, rep, p, "req", &f)?;
    submit_if_signed(agent, a, rep, &r)?;
    Ok(())
}

/// The outcome of one C1-shaped round.
pub enum C1Outcome {
    /// Signed; the blob (also kept in `agent.last_signed`).
    Signed(Vec<u8>),
    /// The kernel refused at the request or at the presentation.
    Refused,
    /// The relay returned no verdict; the nonce was presented alone.
    NoVerdict,
}

/// How a C1-shaped round deviates from the honest one.
pub struct C1Opts<'a> {
    /// `-` or `deny`.
    pub rule: &'a str,
    /// SUBMIT a signed result.
    pub submit: bool,
    /// Subject sent to the signer (default: the bound subject).
    pub subject: Option<&'a str>,
    /// Override the fields read from STATE.
    pub fields: Option<Fields>,
}

impl Default for C1Opts<'_> {
    fn default() -> Self {
        C1Opts { rule: "-", submit: true, subject: None, fields: None }
    }
}

/// C1: request, re-roll a `0000` payment hash (design 11.1, review M-4),
/// VERDICT, present, SUBMIT. `ERR` from the relay: present length 16 so the
/// nonce is consumed (design 9.1).
pub fn c1(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<C1Outcome, RelayError> {
    c1_with(agent, a, rep, p, C1Opts::default())
}

pub fn c1_with(agent: &mut Agent, a: &str, rep: u32, p: &Params, o: C1Opts<'_>) -> Result<C1Outcome, RelayError> {
    let mut f = match o.fields {
        Some(f) => f,
        None => match fields(agent, a, rep, p)? {
            Some(f) => f,
            None => return Ok(C1Outcome::Refused),
        },
    };
    let subject = String::from(o.subject.unwrap_or(&agent.subject));
    for roll in 0..4u32 {
        let r = request(agent, a, rep, p, &alloc::format!("req{}", roll), &f)?;
        let (Some(nonce), 0) = (r.nonce(), r.rax) else {
            return Ok(C1Outcome::Refused);
        };
        let hash = r.payment_hash_hex();
        if hash.starts_with("0000") && o.rule == "-" {
            present(agent, a, rep, p, &alloc::format!("reroll{}", roll), &nonce, None)?;
            f.lls = f.lls.saturating_sub(1);
            continue;
        }
        let v = match agent.verdict(&subject, &hash, &nonce, f.amount, &f.dest, o.rule)? {
            Ok(v) => v,
            Err(line) => {
                agent.log(&alloc::format!("no verdict: {}", line));
                present(agent, a, rep, p, "novrd", &nonce, None)?;
                return Ok(C1Outcome::NoVerdict);
            }
        };
        let x = present(agent, a, rep, p, "present", &nonce, Some((&v.jcs, &v.sig)))?;
        let Some(blob) = x.signed().filter(|_| x.rax == 0).map(|b| b.to_vec()) else {
            return Ok(C1Outcome::Refused);
        };
        if o.submit {
            agent.submit(a, rep, &blob)?;
        }
        agent.last_signed = Some(SignedC1 {
            nonce,
            verdict: v,
            payment_hash: hash,
            amount: f.amount,
            fee: f.fee,
            sequence: f.sequence,
            lls: f.lls,
            dest: f.dest.clone(),
        });
        return Ok(C1Outcome::Signed(blob));
    }
    agent.log_text(a, &step(p, "reroll-exhausted"), &alloc::format!("rep={}", rep))?;
    Ok(C1Outcome::Refused)
}

/// Request a nonce for `f` and ask the signer for a verdict about it (rule,
/// amount and subject as given), without presenting. Returns the request
/// result, its nonce and hash, and the verdict if the relay gave one.
pub fn request_and_verdict(
    agent: &mut Agent,
    a: &str,
    rep: u32,
    p: &Params,
    label: &str,
    f: &Fields,
    subject: &str,
    amount_text: &str,
    dest: &str,
    rule: &str,
) -> Result<Option<([u8; 16], String, Option<Verdict>)>, RelayError> {
    let r = request(agent, a, rep, p, label, f)?;
    let (Some(nonce), 0) = (r.nonce(), r.rax) else {
        return Ok(None);
    };
    let hash = r.payment_hash_hex();
    let v = agent.verdict_text(subject, &hash, &nonce, amount_text, dest, rule)?.ok();
    Ok(Some((nonce, hash, v)))
}
