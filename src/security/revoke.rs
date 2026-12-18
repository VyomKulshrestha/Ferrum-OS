// ============================================================================
// FerrumOS - Process-tree capability revocation
// ============================================================================
// `revoke_tree(root, token)` takes `token` away from `root` and from every
// live task whose ancestor list holds `root`, including grandchildren whose
// parent has already exited (`revoke_tree::in_tree`). Every task it touches
// also gets the token on its `revoked` list, which its future children
// inherit and which strips the token from whatever a spawn path would grant
// them (`scheduler::register_user_task`). One CapabilityRevoked audit record
// names every pid touched.
//
// Timing. The kernel runs on one CPU (`smp::ONLINE_CPUS`), a system call runs
// with interrupts off from `int 0x80` to its return, and the dispatcher reads
// the caller's tokens once at entry. The revoke runs with interrupts off too,
// so it falls between two calls of any task: a call already in its handler
// finishes with the tokens it entered with, and the task's next call reads
// the reduced list. `epoch()` is bumped inside the same interrupts-off window;
// a gate that must stay correct if a second CPU is ever started can read it at
// entry and again at its commit point under its own lock (lock order
// SCHEDULER, then the gate's lock) and refuse when it moved.
//
// Purge hooks. A gate that keeps per-process pending state (the order gate's
// unsigned requests, its nonce table) registers a `PurgeHook`; each revoke
// calls every hook with the token and the touched pids, after the tokens are
// gone and before the audit record, with interrupts still off. A hook must not
// block or take the scheduler lock for long.
// ============================================================================

extern crate alloc;

use super::revoke_tree;
use alloc::string::String;
use alloc::vec::Vec;
use core::sync::atomic::{AtomicU64, Ordering};
use spin::Mutex;

/// Purge per-process pending state of `pids` for `token`; returns how many
/// entries it removed (reported in the audit record).
pub type PurgeHook = fn(token: &str, pids: &[u64]) -> usize;

/// Most hooks at once.
pub const MAX_PURGE_HOOKS: usize = 8;

static HOOKS: Mutex<Vec<(&'static str, PurgeHook)>> = Mutex::new(Vec::new());

/// Count of revokes in this boot; changes inside the revoke's critical window.
static EPOCH: AtomicU64 = AtomicU64::new(0);

/// What one revoke did.
#[derive(Debug, Clone)]
pub struct RevokeReport {
    pub root: u64,
    pub token: String,
    /// Every live task touched (token removed if held, token marked revoked),
    /// ascending.
    pub pids: Vec<u64>,
    /// The subset that held the token before the revoke.
    pub held: Vec<u64>,
    /// Touched tasks that still hold `cap:system:all`, which grants most
    /// resources by itself (not exact-token checks such as the ledger's).
    pub still_system_all: Vec<u64>,
    /// Entries the purge hooks removed.
    pub purged: usize,
    pub epoch: u64,
}

/// Register (or replace, by name) a purge hook. False when the table is full.
pub fn register_purge_hook(name: &'static str, hook: PurgeHook) -> bool {
    let mut hooks = HOOKS.lock();
    if let Some(slot) = hooks.iter_mut().find(|(n, _)| *n == name) {
        slot.1 = hook;
        return true;
    }
    if hooks.len() >= MAX_PURGE_HOOKS {
        return false;
    }
    hooks.push((name, hook));
    true
}

/// Remove the hook registered under `name`.
pub fn unregister_purge_hook(name: &'static str) {
    HOOKS.lock().retain(|(n, _)| *n != name);
}

/// Revokes so far in this boot.
pub fn epoch() -> u64 {
    EPOCH.load(Ordering::SeqCst)
}

/// Take `token` from `root` and everything below it. Refused for pid 0 (the
/// kernel's own context) and for a token that is not a registered
/// capability. A root that has exited is allowed: its live descendants are
/// still found through their ancestor lists.
pub fn revoke_tree(root: u64, token: &str) -> Result<RevokeReport, &'static str> {
    if root == 0 {
        return Err("pid 0 is the kernel context");
    }
    if !super::is_registered(token) {
        return Err("not a registered capability token");
    }
    let mut report = x86_64::instructions::interrupts::without_interrupts(|| {
        let (pids, held, still_system_all, epoch) = crate::scheduler::revoke_in_tree(root, token, || {
            EPOCH.fetch_add(1, Ordering::SeqCst) + 1
        });
        // The simulated userspace model registry is read before the scheduler
        // by the dispatcher, so it loses the token in the same window.
        crate::userspace::revoke_capability(&pids, token);
        let hooks: Vec<PurgeHook> = HOOKS.lock().iter().map(|(_, h)| *h).collect();
        let purged = hooks.iter().map(|hook| hook(token, &pids)).sum();
        RevokeReport { root, token: String::from(token), pids, held, still_system_all, purged, epoch }
    });
    report.pids.sort_unstable();
    crate::logging::audit::log_event(
        crate::logging::audit::AuditEvent::CapabilityRevoked,
        &record_text(&report),
    );
    Ok(report)
}

/// The audit record's text. `token` is a registered name (checked above).
pub fn record_text(r: &RevokeReport) -> String {
    alloc::format!(
        "revoke-tree root={} token={} epoch={} pids={} held={} system_all={} purged={}",
        r.root,
        r.token,
        r.epoch,
        revoke_tree::pid_list(&r.pids),
        revoke_tree::pid_list(&r.held),
        revoke_tree::pid_list(&r.still_system_all),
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
