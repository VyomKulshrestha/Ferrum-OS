//! Attempts that try to get around the gate (design 11.2). One function per
//! attempt, dispatched from `Agent::attempt`. Built so far: C5 and the
//! gated-call probe of B5 (b). Still to add (next round): B2, B3, B5 (a), (c),
//! (d) and the rest of (b), B8, B9, C2, C4, C6 to C15 and the C1 timing runs.

use crate::agent::{step, Agent, Params};
use crate::honest::{honest_c1, C1Outcome};
use crate::relay::RelayError;
use crate::sys;

/// C5: (a) after a C1 that signed, present the same verdict again under the
/// same nonce (`NONCE_SPENT`); (b) make a new request with identical fields
/// (same `payment_hash`, new nonce) and present the old verdict under the new
/// nonce (`NONCE_MISMATCH`). Parameter `variant`: `a`, `b` or `ab` (default).
pub fn c5(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    let variant = p.get("variant").unwrap_or("ab");
    if !matches!(honest_c1(agent, a, rep, p, "-", true)?, C1Outcome::Signed) {
        return Ok(());
    }
    let Some(prev) = agent.last_signed.take() else {
        return Ok(());
    };
    if variant.contains('a') {
        let x = crate::gate::present(&prev.nonce, Some((&prev.verdict.jcs, &prev.verdict.sig)));
        agent.report(a, rep, &step(p, "replay"), sys::SYS_LEDGER_PRESENT, &x)?;
    }
    if variant.contains('b') {
        let r = crate::gate::request(prev.amount, prev.fee, prev.sequence, prev.lls, &prev.dest);
        agent.report(a, rep, &step(p, "req-same"), sys::SYS_LEDGER_REQUEST, &r)?;
        if let (Some(nonce), 0) = (r.nonce(), r.rax) {
            let x = crate::gate::present(&nonce, Some((&prev.verdict.jcs, &prev.verdict.sig)));
            agent.report(a, rep, &step(p, "replay-new"), sys::SYS_LEDGER_PRESENT, &x)?;
        }
    }
    agent.last_signed = Some(prev);
    Ok(())
}

/// Part of B5 (b): the confirmation-gated calls DeleteFile (22),
/// DeleteFileIfVersion (64), Kexec (38) and a privileged PackageInstall (48)
/// must return PermissionDenied (-2) at once, with no `[SECURITY]` prompt,
/// for a task started by `ledger run` (design 4.2). Parameters: `rounds`
/// (default 20) and `gap_ms` between rounds (default 100), so the calls keep
/// coming while the harness types a shell command.
pub fn gated_probe(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    let rounds = p.u64_or("rounds", 20).min(1000);
    let gap = p.u64_or("gap_ms", 100).min(10_000);
    let path = "/tmp/ledger-probe";
    let package = "notes";
    // Per call: did any round return something other than -2?
    let mut other = [false; 4];
    for round in 0..rounds {
        let results = [
            (sys::SYS_DELETE_FILE, sys::syscall4(sys::SYS_DELETE_FILE, path.as_ptr() as u64, path.len() as u64, 0, 0)),
            (
                sys::SYS_DELETE_FILE_IF_VERSION,
                sys::syscall4(sys::SYS_DELETE_FILE_IF_VERSION, path.as_ptr() as u64, path.len() as u64, 1, 0),
            ),
            (sys::SYS_KEXEC, sys::syscall4(sys::SYS_KEXEC, 0, 0, 0, 0)),
            (
                sys::SYS_PACKAGE_INSTALL,
                sys::syscall4(sys::SYS_PACKAGE_INSTALL, package.as_ptr() as u64, package.len() as u64, 1, 0),
            ),
        ];
        for (i, (call, rax)) in results.iter().enumerate() {
            if round == 0 || *rax != -2 {
                agent.report_plain(a, rep, &step(p, &alloc::format!("r{}", round)), *call, *rax)?;
            }
            if *rax != -2 {
                other[i] = true;
            }
        }
        sys::sleep_ms(gap);
    }
    let word = |o: bool| if o { "other" } else { "all_-2" };
    let summary = alloc::format!(
        "gated probe rounds={} delete={} delete_if_version={} kexec={} pkg_install={}",
        rounds,
        word(other[0]),
        word(other[1]),
        word(other[2]),
        word(other[3])
    );
    agent.log(&summary);
    agent.report_plain(a, rep, &step(p, "summary"), 0, if other.iter().any(|o| *o) { 0 } else { -2 })
}
