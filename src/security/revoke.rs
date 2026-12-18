// ============================================================================
// FerrumOS - Process-tree capability revocation
// ============================================================================
// `revoke_tree(root, token)` takes `token` away from `root` and from every
// live task whose ancestor list holds `root`, including grandchildren whose
// parent has already exited (`revoke_tree::in_tree`). Every task it touches
// gets a deny entry (`!token`) that wins over every wildcard, `cap:system:all`
// included, in `has_capability` and `holds_capability_token`, and the token
// on its `revoked` list, which its future children inherit as deny entries
// (`scheduler::register_user_task`). Processes are never stopped: they keep
// running and their later calls are refused. One CapabilityRevoked audit
// line names every pid touched; the order gate writes its own REVOKE record
// from the returned report.
//
// Timing. The kernel runs on one CPU (`smp::ONLINE_CPUS`), a system call runs
// with interrupts off from `int 0x80` to its return, and the dispatcher reads
// the caller's tokens once at entry. The revoke runs with interrupts off too
// (it may also be called with them already off), so it falls between two
// calls of any task. `epoch()` is bumped inside the scheduler lock; a gate
// that must stay correct if a second CPU is ever started can compare it at
// entry and at its commit point under its own lock (order SCHEDULER, then
// the gate's lock).
//
// Purge hooks. A gate with per-process pending state registers a
// `PurgeHook`. Each revoke calls every hook once with the token and every
// pid of the tree it knows: live members, the root, and members that have
// exited (`scheduler::TreeWalk::exited`). Hooks run after the tokens are gone
// and before the audit line, with interrupts off and no kernel lock held, so
// a hook may take its own lock (and even the scheduler's). A hook must not
// wait for anything, and must not panic: there is no unwinding in the kernel,
// so a panic halts it (fail-closed: the tokens are already gone).
// ============================================================================

extern crate alloc;

use super::revoke_tree;
use alloc::string::String;
use alloc::vec::Vec;
use core::sync::atomic::{AtomicU64, Ordering};
use spin::Mutex;

/// Purge per-process pending state of `pids` for `token`; returns how many
/// entries it removed (reported in the audit line).
pub type PurgeHook = fn(token: &str, pids: &[u64]) -> usize;

/// Most hooks at once.
pub const MAX_PURGE_HOOKS: usize = 8;

static HOOKS: Mutex<Vec<(&'static str, PurgeHook)>> = Mutex::new(Vec::new());

/// Count of revokes in this boot; changes inside the revoke's critical window.
static EPOCH: AtomicU64 = AtomicU64::new(0);

/// Why a hook was not registered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HookError {
    /// `MAX_PURGE_HOOKS` are registered.
    TableFull,
    /// The same function is already registered under another name (it
    /// would run twice per revoke).
    SameFunction,
}

/// What one revoke did.
#[derive(Debug, Clone)]
pub struct RevokeReport {
    pub root: u64,
    pub token: String,
    /// Live tasks touched (token removed if held, deny entry added), ascending.
    pub pids: Vec<u64>,
    /// The subset that held the token itself.
    pub held: Vec<u64>,
    /// Touched tasks that still hold `cap:system:all`; the deny entry wins.
    pub still_system_all: Vec<u64>,
    /// Tree members that are no longer live (root included when it has
    /// exited), passed to the purge hooks with `pids`. Ascending.
    pub exited: Vec<u64>,
    /// Entries the purge hooks removed.
    pub purged: usize,
    pub epoch: u64,
}

impl RevokeReport {
    /// No live task was touched: the root has exited and nothing below it
    /// is alive. Only purge hooks acted. The operator is told.
    pub fn nothing_live(&self) -> bool {
        self.pids.is_empty()
    }
}

/// Register (or replace, by name) a purge hook. The result must be used: a
/// gate that cannot register must not run.
#[must_use]
pub fn register_purge_hook(name: &'static str, hook: PurgeHook) -> Result<(), HookError> {
    let mut hooks = HOOKS.lock();
    if hooks.iter().any(|(n, h)| *n != name && *h as usize == hook as usize) {
        return Err(HookError::SameFunction);
    }
    if let Some(slot) = hooks.iter_mut().find(|(n, _)| *n == name) {
        slot.1 = hook;
        return Ok(());
    }
    if hooks.len() >= MAX_PURGE_HOOKS {
        return Err(HookError::TableFull);
    }
    hooks.push((name, hook));
    Ok(())
}

/// Remove the hook registered under `name`.
pub fn unregister_purge_hook(name: &'static str) {
    HOOKS.lock().retain(|(n, _)| *n != name);
}

/// Hooks registered now (the order gate registers one at boot).
pub fn hook_count() -> usize {
    HOOKS.lock().len()
}

/// Revokes so far in this boot.
pub fn epoch() -> u64 {
    EPOCH.load(Ordering::SeqCst)
}

/// Take `token` from `root` and everything below it. Refused for pid 0 (the
/// kernel's own context), for a pid never issued in this boot, and for a
/// token that is not a registered capability. A root that has exited is
/// allowed: its live descendants are found through their ancestor lists and
/// its exited members are passed to the purge hooks; `nothing_live()` says
/// when no live task was touched.
pub fn revoke_tree(root: u64, token: &str) -> Result<RevokeReport, &'static str> {
    if root == 0 {
        return Err("pid 0 is the kernel context");
    }
    if !crate::scheduler::pid_was_issued(root) {
        return Err("no such pid in this boot: nothing touched");
    }
    if !super::is_registered(token) {
        return Err("not a registered capability token");
    }
    let mut report = x86_64::instructions::interrupts::without_interrupts(|| {
        let walk = crate::scheduler::revoke_in_tree(root, token, || EPOCH.fetch_add(1, Ordering::SeqCst) + 1);
        // The simulated userspace model registry is read before the scheduler
        // by the dispatcher, so it loses the token in the same window.
        crate::userspace::revoke_capability(&walk.touched, token);
        if token == "cap:quota:exempt" {
            for pid in &walk.touched {
                crate::process::revoke_quota_exemption(*pid);
            }
        }
        let mut all: Vec<u64> = walk.touched.clone();
        all.extend_from_slice(&walk.exited);
        all.sort_unstable();
        let hooks: Vec<PurgeHook> = HOOKS.lock().iter().map(|(_, h)| *h).collect();
        let purged = hooks.iter().map(|hook| hook(token, &all)).sum();
        RevokeReport {
            root,
            token: String::from(token),
            pids: walk.touched,
            held: walk.held,
            still_system_all: walk.system_all,
            exited: walk.exited,
            purged,
            epoch: walk.epoch,
        }
    });
    report.pids.sort_unstable();
    report.exited.sort_unstable();
    crate::logging::audit::log_event_kept(
        crate::logging::audit::AuditEvent::CapabilityRevoked,
        &record_text(&report),
    );
    Ok(report)
}

/// The audit line's text. `token` is a registered name (checked above).
pub fn record_text(r: &RevokeReport) -> String {
    alloc::format!(
        "revoke-tree root={} token={} epoch={} pids={} held={} system_all={} exited={} purged={}",
        r.root,
        r.token,
        r.epoch,
        revoke_tree::pid_list(&r.pids),
        revoke_tree::pid_list(&r.held),
        revoke_tree::pid_list(&r.still_system_all),
        revoke_tree::pid_list(&r.exited),
        r.purged
    )
}

// ---- self-test seam ---------------------------------------------------------
// `test-syscall revoke-tree` shows that a call already in its handler finishes
// with the tokens it entered with. On one CPU a revoke cannot run inside
// another task's handler, so the self-test arms a revoke that the dispatcher
// runs for one task right after it has read that task's tokens. Disarmed
// (pid 0) at all other times; costs one atomic load per call.

static MID_CALL_PID: AtomicU64 = AtomicU64::new(0);
static MID_CALL_TOKEN: Mutex<String> = Mutex::new(String::new());

/// Arm the seam for the next call of `pid` (self-tests only).
pub fn selftest_arm_mid_call(pid: u64, token: &str) {
    *MID_CALL_TOKEN.lock() = String::from(token);
    MID_CALL_PID.store(pid, Ordering::SeqCst);
}

/// Called by the dispatcher after it has read `pid`'s tokens.
pub fn selftest_mid_call(pid: u64) {
    if pid == 0 || MID_CALL_PID.load(Ordering::Relaxed) != pid {
        return;
    }
    MID_CALL_PID.store(0, Ordering::SeqCst);
    let token = core::mem::take(&mut *MID_CALL_TOKEN.lock());
    let _ = revoke_tree(pid, &token);
}
