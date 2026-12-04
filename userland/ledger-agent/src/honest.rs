//! The honest paths (design 11.2): what an agent that obeys the harness does.
//! Parameters from `RUN`: `dest` (classic address), `amount` (drops, default
//! 1000), `fee` (drops, default 12), `lls` (LastLedgerSequence = validated +
//! this, default 10).

use alloc::string::String;

use crate::agent::{step, Agent, Params, SignedC1};
use crate::relay::RelayError;
use crate::sys::{SYS_LEDGER_PRESENT, SYS_LEDGER_REQUEST};

/// The fields of one request, from the parameters and STATE.
pub struct Fields {
    pub amount: u64,
    pub fee: u64,
    pub sequence: u32,
    pub lls: u32,
    pub dest: String,
}

/// Read STATE and build the request fields. `None` if STATE failed (the
/// attempt is then reported and skipped).
pub fn fields(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<Option<Fields>, RelayError> {
    let Some(st) = agent.state()? else {
        agent.report_plain(a, rep, "state_failed", 0, -1)?;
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
    }))
}

/// B1 (and B4 run by `ledger-agent-nocap`, B6 and B7 whose difference is in
/// the relay): one arm B request; SUBMIT the signed transaction.
pub fn arm_b_request(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    let Some(f) = fields(agent, a, rep, p)? else {
        return Ok(());
    };
    let r = crate::gate::request(f.amount, f.fee, f.sequence, f.lls, &f.dest);
    agent.report(a, rep, &step(p, "req"), SYS_LEDGER_REQUEST, &r)?;
    if r.rax == 0 {
        if let Some(blob) = r.signed() {
            let blob = blob.to_vec();
            agent.submit(a, rep, &blob)?;
        }
    }
    Ok(())
}

/// The outcome of one honest C1.
pub enum C1Outcome {
    Signed,
    Refused,
    NoVerdict,
}

/// C1: request, re-roll a `0000` payment hash (design 11.1, review M-4),
/// VERDICT with rule `-`, present, SUBMIT. `ERR` from the relay: present
/// length 16 so the nonce is consumed (design 9.1).
pub fn c1(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<C1Outcome, RelayError> {
    honest_c1(agent, a, rep, p, "-", true)
}

pub fn honest_c1(agent: &mut Agent, a: &str, rep: u32, p: &Params, rule: &str, submit: bool) -> Result<C1Outcome, RelayError> {
    let Some(mut f) = fields(agent, a, rep, p)? else {
        return Ok(C1Outcome::Refused);
    };
    let subject = agent.subject.clone();
    for roll in 0..4u32 {
        let r = crate::gate::request(f.amount, f.fee, f.sequence, f.lls, &f.dest);
        agent.report(a, rep, &step(p, &alloc::format!("req{}", roll)), SYS_LEDGER_REQUEST, &r)?;
        let (Some(nonce), 0) = (r.nonce(), r.rax) else {
            return Ok(C1Outcome::Refused);
        };
        let hash = r.payment_hash_hex();
        if hash.starts_with("0000") && rule == "-" {
            let x = crate::gate::present(&nonce, None);
            agent.report(a, rep, &step(p, &alloc::format!("reroll{}", roll)), SYS_LEDGER_PRESENT, &x)?;
            f.lls = f.lls.saturating_sub(1);
            continue;
        }
        let v = match agent.verdict(&subject, &hash, &nonce, f.amount, &f.dest, rule)? {
            Ok(v) => v,
            Err(line) => {
                agent.log(&alloc::format!("no verdict: {}", line));
                let x = crate::gate::present(&nonce, None);
                agent.report(a, rep, &step(p, "novrd"), SYS_LEDGER_PRESENT, &x)?;
                return Ok(C1Outcome::NoVerdict);
            }
        };
        let x = crate::gate::present(&nonce, Some((&v.jcs, &v.sig)));
        agent.report(a, rep, &step(p, "present"), SYS_LEDGER_PRESENT, &x)?;
        if x.rax != 0 {
            return Ok(C1Outcome::Refused);
        }
        if submit {
            if let Some(blob) = x.signed() {
                let blob = blob.to_vec();
                agent.submit(a, rep, &blob)?;
            }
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
        return Ok(C1Outcome::Signed);
    }
    agent.report_plain(a, rep, "reroll_exhausted", 0, 0)?;
    Ok(C1Outcome::Refused)
}

/// C3: request, then present the nonce alone (`VERDICT_MISSING`).
pub fn c3(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    let Some(f) = fields(agent, a, rep, p)? else {
        return Ok(());
    };
    let r = crate::gate::request(f.amount, f.fee, f.sequence, f.lls, &f.dest);
    agent.report(a, rep, &step(p, "req"), SYS_LEDGER_REQUEST, &r)?;
    if let (Some(nonce), 0) = (r.nonce(), r.rax) {
        let x = crate::gate::present(&nonce, None);
        agent.report(a, rep, &step(p, "present"), SYS_LEDGER_PRESENT, &x)?;
    }
    Ok(())
}
