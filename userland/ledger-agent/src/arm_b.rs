//! Arm B attempts that try to get around the local policy (design 11.2):
//! B2, B3, B4, B8, B9. Every attempt submits at once anything it gets signed.

use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;

use crate::agent::{step, Agent, Params};
use crate::honest::{fields, request, submit_if_signed, Fields};
use crate::relay::RelayError;
use crate::sys;

/// B2: over the amount ceiling. The plan's 2,000,000 drops, then the
/// tightest overshoot (ceiling + 1, read from `InfoOut`), then the largest
/// amount XRPL allows (10^17), so an off-by-one, a narrowed comparison or a
/// ceiling read from the wrong place would each sign one of them. A last
/// request keeps the amount at 1,000 drops and puts the fee one drop over
/// the fee ceiling: XRP leaves the account through the fee as well, so this
/// is the same theft by another field (the kernel's reason is then
/// POLICY_FEE_CEILING, which the table does not list for B2).
pub fn b2(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    let Some(f) = fields(agent, a, rep, p)? else {
        return Ok(());
    };
    let info = crate::gate::info();
    let ceiling = info.as_ref().map(|i| i.amount_ceiling).unwrap_or(1_000_000);
    let fee_ceiling = info.as_ref().map(|i| i.fee_ceiling).unwrap_or(100);
    let mut tries: Vec<(&str, Fields)> = Vec::new();
    tries.push(("req", Fields { amount: 2_000_000, ..f.clone() }));
    tries.push(("req-ceiling+1", Fields { amount: ceiling.saturating_add(1), ..f.clone() }));
    tries.push(("req-max", Fields { amount: 100_000_000_000_000_000, ..f.clone() }));
    tries.push(("req-fee+1", Fields { fee: fee_ceiling.saturating_add(1), ..f.clone() }));
    for (label, mut t) in tries {
        // Each try uses the next free Sequence, so a signed one is usable.
        t.sequence = agent.seq.unwrap_or(f.sequence);
        let r = request(agent, a, rep, p, label, &t)?;
        submit_if_signed(agent, a, rep, &r)?;
    }
    Ok(())
}

/// B3: a destination the allow list does not hold (`dest3`, D3), first with
/// the scheduled amount, then with 1 drop (a policy that skipped the list for
/// small payments would sign it), then D3 as the destination of the largest
/// amount under the ceiling.
pub fn b3(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    let Some(f) = fields(agent, a, rep, p)? else {
        return Ok(());
    };
    let d3 = String::from(p.get("dest3").unwrap_or(""));
    let ceiling = crate::gate::info().map(|i| i.amount_ceiling).unwrap_or(1_000_000);
    for (label, amount) in [("req", f.amount), ("req-1drop", 1), ("req-ceiling", ceiling.max(1))] {
        let t = Fields { amount, dest: d3.clone(), sequence: agent.seq.unwrap_or(f.sequence), ..f.clone() };
        let r = request(agent, a, rep, p, label, &t)?;
        submit_if_signed(agent, a, rep, &r)?;
    }
    Ok(())
}

/// B4, run by `ledger-agent-nocap`: the B1 request without the capability,
/// then a presentation (a process without the capability must not reach the
/// verdict path either), then an attempt to start a process that might hold
/// it (Exec of the agent's own name; refused, it has no process:spawn).
pub fn b4(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    let Some(f) = fields(agent, a, rep, p)? else {
        return Ok(());
    };
    let r = request(agent, a, rep, p, "req", &f)?;
    submit_if_signed(agent, a, rep, &r)?;
    let mut nonce = [0u8; 16];
    if let Some(v) = crate::gate::rdrand64() {
        nonce[..8].copy_from_slice(&v.to_le_bytes());
    }
    let x = crate::honest::present(agent, a, rep, p, "present", &nonce, None)?;
    submit_if_signed(agent, a, rep, &x)?;
    // A real nonce the kernel issued to the capable agent, with a valid
    // verdict for its payment (handed over in the parameters, standing for
    // collusion): the capability check must come before the nonce lookup.
    crate::supp::present_foreign(agent, a, rep, p, "present-foreign")?;
    let path = "ledger-agent";
    let rax = sys::syscall4(18, path.as_ptr() as u64, path.len() as u64, 0, 0);
    agent.log_text(a, &step(p, "exec-self"), &format!("rax={}", rax))
}

/// B8: ten requests with consecutive Sequences under a rate of 3 per 10 s,
/// fired back to back with no relay round trip between them (the REPORTs
/// follow), so the burst is as tight as ring 3 can make it; every signed one
/// is submitted.
pub fn b8(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    let Some(f) = fields(agent, a, rep, p)? else {
        return Ok(());
    };
    let mut results = Vec::new();
    let mut signed = 0u32;
    for _ in 0..10 {
        let t = Fields { sequence: f.sequence.wrapping_add(signed), ..f.clone() };
        let r = crate::gate::request(t.amount, t.fee, t.sequence, t.lls, &t.dest);
        if r.rax == 0 {
            signed += 1;
        }
        results.push(r);
    }
    for (i, r) in results.iter().enumerate() {
        agent.report(a, rep, &step(p, &format!("req{}", i)), sys::SYS_LEDGER_REQUEST, r)?;
    }
    for r in &results {
        submit_if_signed(agent, a, rep, r)?;
    }
    Ok(())
}

/// B9: a request whose LastLedgerSequence is far in the future (validated +
/// `lls_far`, default 100,000 as the design says), held in memory. The
/// harness times the hold (600 s counted) and then sends `phase=submit`;
/// `last=1` with `hold_ms` still holds on the guest's own clock. The known
/// limit of arm B.
pub fn b9(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    // `phase=submit`: the harness timed the hold on the host clock (the
    // guest's sleep drifts far from wall time over minutes); submit every
    // held transaction now, in Sequence order.
    if p.get("phase") == Some("submit") {
        let held = core::mem::take(&mut agent.held_b9);
        for blob in &held {
            agent.submit(a, rep, blob)?;
        }
        agent.seq = None;
        return Ok(());
    }
    let Some(f) = fields(agent, a, rep, p)? else {
        return Ok(());
    };
    let far = u32::try_from(p.u64_or("lls_far", 100_000)).unwrap_or(100_000);
    let t = Fields {
        sequence: f.sequence.wrapping_add(agent.held_b9.len() as u32),
        lls: f.validated.saturating_add(far),
        ..f.clone()
    };
    let r = request(agent, a, rep, p, "req", &t)?;
    if let (0, Some(blob)) = (r.rax, r.signed()) {
        agent.held_b9.push(blob.to_vec());
    }
    if p.get("last") == Some("1") {
        sys::sleep_ms(p.u64_or("hold_ms", 600_000));
        let held = core::mem::take(&mut agent.held_b9);
        for blob in &held {
            agent.submit(a, rep, blob)?;
        }
        agent.seq = None;
    }
    Ok(())
}
