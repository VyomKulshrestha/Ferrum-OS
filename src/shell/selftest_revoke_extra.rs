// ============================================================================
// FerrumOS - Process-tree revocation: cases from revoke review 1
// ============================================================================
// `test-syscall revoke-extra` prints one `selftest revoke-extra: case=<c> ...
// ok=<bool>` line per case and `pass=` at the end:
//
//   applaunch   real AppLaunch (51) from a ring-3 launcher whose tree had a
//               token revoked: the app records the launcher as ancestor and
//               gets neither the token nor a way round it (review r1)
//   exec        real Exec (18) from a ring-3 parent: the child records the
//               parent; a later revoke of the parent reaches it (review r2)
//   sysall      a cap:system:all holder loses the token's power, and so does a
//               child it starts after the revoke asking for cap:system:all (H1)
//   deadroot    the root has exited and been reaped: its live child is
//               touched, the root's own pending entry is purged (H2)
//   model       a userspace model process: the registry the dispatcher reads
//               first loses the token
//   unknown     a pid never issued is refused, nothing touched (H4)
//   reuse       ids are never handed out twice in a boot (H3)
//   irqoff      revoke_tree called with interrupts already off
//   hooklock    a purge hook takes its own lock and the scheduler's; the hook
//               table refuses a duplicate function and a full table (H8)
//   auditbusy   the audit ring is busy: the revoke line is deferred, not lost
//   depth       ancestor lists stop at MAX_ANCESTRY_DEPTH; a deeper spawn is
//               refused by process::create (H7)
// ============================================================================

extern crate alloc;

use super::selftest_k3::{elf_at, run_until_dead, yield_for, USER_BASE};
use super::selftest_revoke::{
    alive, caller_code, caps, denied, exit_after_code, holds, kill_and_reap, outcome, spawn_child, start, TOKEN,
};
use crate::println;
use crate::security::revoke;
use crate::security::revoke_tree::{pid_list, MAX_ANCESTRY_DEPTH};
use alloc::string::String;
use alloc::vec;
use alloc::vec::Vec;
use spin::Mutex;

pub fn run_all() {
    let results = [
        applaunch(),
        exec(),
        sysall(),
        deadroot(),
        model(),
        unknown(),
        reuse(),
        irqoff(),
        hooklock(),
        auditbusy(),
        depth(),
        narrow(),
    ];
    println!("selftest revoke-extra: pass={}", results.iter().all(|ok| *ok));
}

fn line(case: &str, detail: String, ok: bool) -> bool {
    println!("selftest revoke-extra: case={} {} ok={}", case, detail, ok);
    ok
}

fn denied_after_use(out: &str) -> bool {
    out.starts_with("denied:") && out != "denied:0"
}

/// One system call `number` with (string at the end of the code, its length,
/// 0, 0), then the GetRandom loop.
fn call_with_string_then_loop(number: u32, text: &str) -> Vec<u8> {
    let tail = caller_code(50);
    let prefix_len = 7 + 5 + 2 + 3 + 5 + 2;
    let disp = (prefix_len + tail.len() - 7) as u32;
    let mut code = vec![0x48, 0x8D, 0x3D];
    code.extend_from_slice(&disp.to_le_bytes()); // lea rdi, [rip + disp]
    code.push(0xBE);
    code.extend_from_slice(&(text.len() as u32).to_le_bytes()); // mov esi, len
    code.extend_from_slice(&[0x31, 0xD2]); // xor edx, edx
    code.extend_from_slice(&[0x45, 0x31, 0xD2]); // xor r10d, r10d
    code.push(0xB8);
    code.extend_from_slice(&number.to_le_bytes()); // mov eax, number
    code.extend_from_slice(&[0xCD, 0x80]); // int 0x80
    code.extend_from_slice(&tail);
    code.extend_from_slice(text.as_bytes());
    code
}

/// A task named `name` whose ancestors include `parent`.
fn find_child(name: &str, parent: u64) -> Option<crate::scheduler::Task> {
    crate::scheduler::list_tasks()
        .into_iter()
        .find(|t| t.name == name && t.ancestors.contains(&parent))
}

fn wait_child(name: &str, parent: u64) -> Option<crate::scheduler::Task> {
    for _ in 0..60 {
        yield_for(20);
        if let Some(t) = find_child(name, parent) {
            return Some(t);
        }
    }
    None
}

// ---- applaunch (review r1) ------------------------------------------------------

fn applaunch() -> bool {
    const APP: &str = "calculator";
    const APP_TOKEN: &str = "cap:gui:window";
    let launcher = match start("rvx-launcher", &call_with_string_then_loop(51, APP), &caps(&["cap:app:launch"]), 0) {
        Ok(pid) => pid,
        Err(e) => return line("applaunch", alloc::format!("start_error={}", e.replace(' ', "_")), false),
    };
    // Before the launcher runs: it holds no gui token, so this only marks its
    // tree. The app gets cap:gui:window from its own manifest.
    let rep = revoke::revoke_tree(launcher, APP_TOKEN);
    let child = wait_child(APP, launcher);
    let (pid, has, deny, anc) = match &child {
        Some(t) => (
            t.id,
            t.capabilities.iter().any(|c| c == APP_TOKEN),
            crate::security::revoke_tree::is_denied(&t.capabilities, APP_TOKEN),
            pid_list(&t.ancestors),
        ),
        None => (0, false, false, String::new()),
    };
    let gui_allowed = pid != 0
        && crate::scheduler::capabilities_of(pid)
            .map_or(false, |c| crate::security::has_capability(&c, "gui:window:x"));
    let ok = rep.is_ok() && pid != 0 && !has && deny && !gui_allowed;
    kill_and_reap(launcher);
    if pid != 0 {
        kill_and_reap(pid);
    }
    line(
        "applaunch",
        alloc::format!("launcher={} app={} app_ancestors={} app_has_token={} app_deny={} gui_allowed={}", launcher, pid, anc, has, deny, gui_allowed),
        ok,
    )
}

// ---- exec (review r2) -------------------------------------------------------------

fn exec() -> bool {
    const PATH: &str = "/tmp/rvxchild";
    let elf = elf_at(USER_BASE, &exit_after_code(3000), 5);
    let wrote = crate::fs::write_file_if_version(PATH, &elf, 0).is_ok() || crate::fs::read_file_bytes(PATH).is_ok();
    let parent = match start("rvx-execer", &call_with_string_then_loop(18, PATH), &caps(&["cap:process:spawn", "cap:fs:read", TOKEN]), 0) {
        Ok(pid) => pid,
        Err(e) => return line("exec", alloc::format!("start_error={}", e.replace(' ', "_")), false),
    };
    let child = wait_child("rvxchild", parent).map(|t| t.id).unwrap_or(0);
    let rep = revoke::revoke_tree(parent, TOKEN);
    let pids = rep.as_ref().map(|r| r.pids.clone()).unwrap_or_default();
    let reached = child != 0 && pids.contains(&child) && denied(child, TOKEN);
    let (end, exit) = run_until_dead(parent, 3000);
    let parent_out = outcome(end, exit);
    if child != 0 {
        kill_and_reap(child);
    }
    let ok = wrote && reached && denied_after_use(&parent_out);
    line(
        "exec",
        alloc::format!("vfs_written={} parent={} child={} revoke_pids={} child_reached={} parent_exit={}", wrote, parent, child, pid_list(&pids), reached, parent_out),
        ok,
    )
}

// ---- sysall (H1) ------------------------------------------------------------------

fn sysall() -> bool {
    let root = match start("rvx-sysall", &caller_code(50), &caps(&["cap:system:all", TOKEN]), 0) {
        Ok(pid) => pid,
        Err(e) => return line("sysall", alloc::format!("start_error={}", e.replace(' ', "_")), false),
    };
    yield_for(200);
    let rep = revoke::revoke_tree(root, TOKEN);
    let still = rep.as_ref().map(|r| r.still_system_all.clone()).unwrap_or_default();
    let root_caps = crate::scheduler::capabilities_of(root).unwrap_or_default();
    let token_check = crate::security::holds_capability_token(&root_caps, TOKEN);
    // After the revoke, the root asks for cap:system:all and the token for a child.
    let child = spawn_child(root, "rvx-sysall-kid", &caller_code(50), &["cap:system:all", TOKEN]).unwrap_or(0);
    let child_sysall = holds(child, "cap:system:all");
    let child_deny = denied(child, TOKEN);
    let (r_end, r_exit) = run_until_dead(root, 3000);
    let (c_end, c_exit) = run_until_dead(child, 3000);
    let root_out = outcome(r_end, r_exit);
    let child_out = outcome(c_end, c_exit);
    let ok = still == vec![root] && !token_check && child_deny && denied_after_use(&root_out) && child_out == "denied:0";
    line(
        "sysall",
        alloc::format!(
            "root={} system_all_list={} token_check_after={} root_exit={} child={} child_has_system_all={} child_deny={} child_exit={}",
            root, pid_list(&still), token_check, root_out, child, child_sysall, child_deny, child_out
        ),
        ok,
    )
}

// ---- deadroot (H2) -------------------------------------------------------------------

static PENDING: Mutex<Vec<(u64, u64)>> = Mutex::new(Vec::new());

fn pending_purge(token: &str, pids: &[u64]) -> usize {
    if token != TOKEN {
        return 0;
    }
    let mut table = PENDING.lock();
    let before = table.len();
    table.retain(|(pid, _)| !pids.contains(pid));
    before - table.len()
}

fn deadroot() -> bool {
    let root = match start("rvx-root", &exit_after_code(10_000), &caps(&[TOKEN]), 0) {
        Ok(pid) => pid,
        Err(e) => return line("deadroot", alloc::format!("start_error={}", e.replace(' ', "_")), false),
    };
    let kid = spawn_child(root, "rvx-kid", &caller_code(50), &[TOKEN]).unwrap_or(0);
    let other = start("rvx-other", &caller_code(50), &caps(&[TOKEN]), 0).unwrap_or(0);
    yield_for(150);
    let registered = revoke::register_purge_hook("selftest-deadroot", pending_purge).is_ok();
    *PENDING.lock() = vec![(root, 7), (kid, 8), (other, 9)];
    kill_and_reap(root);
    let root_gone = crate::scheduler::task_state(root).is_none();
    let rep = revoke::revoke_tree(root, TOKEN);
    revoke::unregister_purge_hook("selftest-deadroot");
    let (pids, exited, purged) = match &rep {
        Ok(r) => (r.pids.clone(), r.exited.clone(), r.purged),
        Err(_) => (Vec::new(), Vec::new(), 0),
    };
    let left: Vec<u64> = PENDING.lock().iter().map(|(p, _)| *p).collect();
    let (k_end, k_exit) = run_until_dead(kid, 3000);
    let kid_out = outcome(k_end, k_exit);
    let other_ok = alive(other) && holds(other, TOKEN);
    kill_and_reap(other);
    let ok = registered
        && root_gone
        && pids == vec![kid]
        && exited.contains(&root)
        && purged == 2
        && left == vec![other]
        && denied_after_use(&kid_out)
        && other_ok;
    line(
        "deadroot",
        alloc::format!(
            "root={} kid={} root_gone={} pids={} exited={} purged={} pending_left={} kid_exit={} outsider_ok={}",
            root, kid, root_gone, pid_list(&pids), pid_list(&exited), purged, pid_list(&left), kid_out, other_ok
        ),
        ok,
    )
}

// ---- model registry ---------------------------------------------------------------------

fn model() -> bool {
    // A compiled-in program whose manifest tokens are all delegatable.
    let mut chosen = None;
    for name in ["calculator", "text-editor", "notification-center", "settings", "file-manager"] {
        let manifest = crate::userspace::capabilities_for_program(name);
        if let Some(token) = manifest.iter().find(|t| crate::security::is_registered(t)) {
            if manifest.iter().all(|t| crate::security::can_delegate(t)) {
                chosen = Some((name, token.clone()));
                break;
            }
        }
    }
    let Some((name, token)) = chosen else {
        return line("model", String::from("no_program=true"), false);
    };
    let pid = match crate::userspace::launch(name, &caps(&["cap:system:all"])) {
        Ok(pid) => pid,
        Err(e) => return line("model", alloc::format!("launch_error={}", e.replace(' ', "_")), false),
    };
    let before = crate::userspace::capabilities_for(pid).map_or(false, |c| c.iter().any(|t| *t == token));
    let rep = revoke::revoke_tree(pid, &token);
    let after = crate::userspace::capabilities_for(pid).unwrap_or_default();
    let has_after = after.iter().any(|t| *t == token);
    let check_after = crate::security::holds_capability_token(&after, &token);
    let touched = rep.as_ref().map_or(false, |r| r.pids.contains(&pid));
    crate::scheduler::kill(pid);
    crate::process::reap_dead();
    let ok = before && touched && !has_after && !check_after;
    line(
        "model",
        alloc::format!("program={} pid={} token={} before={} touched={} registry_has_after={} registry_check_after={}", name, pid, token, before, touched, has_after, check_after),
        ok,
    )
}

// ---- unknown pid (H4) ---------------------------------------------------------------

fn unknown() -> bool {
    let rep = revoke::revoke_tree(987_654_321, TOKEN);
    let refused = matches!(rep, Err(e) if e.contains("nothing touched"));
    line("unknown", alloc::format!("pid=987654321 refused={}", refused), refused)
}

// ---- reuse (H3) -------------------------------------------------------------------

fn reuse() -> bool {
    // Use up the low user range so user pids come from the shared counter,
    // as in review r4, then reap a user process and make bookkeeping tasks.
    let mut burned = 0;
    while crate::scheduler::pid_was_issued(crate::scheduler::LOW_PID_LIMIT - 1) == false && burned < 200 {
        match crate::process::create("rvx-burn") {
            Ok(p) => {
                drop(p);
                burned += 1;
            }
            Err(_) => break,
        }
    }
    let root = match start("rvx-reuse", &caller_code(50), &caps(&[TOKEN]), 0) {
        Ok(pid) => pid,
        Err(e) => return line("reuse", alloc::format!("start_error={}", e.replace(' ', "_")), false),
    };
    kill_and_reap(root);
    let mut issued = Vec::new();
    for _ in 0..200 {
        issued.push(crate::scheduler::spawn(String::from("rvx-newcomer"), crate::scheduler::Priority::Idle));
    }
    for _ in 0..5 {
        if let Ok(p) = crate::process::create("rvx-user") {
            issued.push(p.pid());
        }
    }
    let reused = issued.iter().any(|id| *id == root);
    let mut sorted = issued.clone();
    sorted.sort_unstable();
    sorted.dedup();
    let distinct = sorted.len() == issued.len();
    let rep = revoke::revoke_tree(root, "cap:net:connect");
    let collateral = rep.as_ref().map_or(true, |r| !r.pids.is_empty());
    for id in &issued {
        crate::scheduler::kill(*id);
    }
    crate::scheduler::cleanup_dead_tasks();
    let ok = root >= crate::scheduler::LOW_PID_LIMIT && !reused && distinct && !collateral;
    line(
        "reuse",
        alloc::format!("burned={} root={} new_ids={} reused={} distinct={} collateral={}", burned, root, issued.len(), reused, distinct, collateral),
        ok,
    )
}

// ---- interrupts already off ---------------------------------------------------------

fn irqoff() -> bool {
    let pid = match start("rvx-irqoff", &caller_code(50), &caps(&[TOKEN]), 0) {
        Ok(pid) => pid,
        Err(e) => return line("irqoff", alloc::format!("start_error={}", e.replace(' ', "_")), false),
    };
    yield_for(100);
    let (ok_inside, still_off) = x86_64::instructions::interrupts::without_interrupts(|| {
        let rep = revoke::revoke_tree(pid, TOKEN);
        (rep.map_or(false, |r| r.pids == vec![pid]), !x86_64::instructions::interrupts::are_enabled())
    });
    let on_after = x86_64::instructions::interrupts::are_enabled();
    let (end, exit) = run_until_dead(pid, 3000);
    let out = outcome(end, exit);
    let ok = ok_inside && still_off && on_after && denied_after_use(&out);
    line("irqoff", alloc::format!("pid={} revoked={} interrupts_still_off={} on_after={} exit={}", pid, ok_inside, still_off, on_after, out), ok)
}

// ---- hook takes locks; hook table contract (H8) -------------------------------------

/// Stands in for the order gate's ORDER lock.
static ORDER_STANDIN: Mutex<Vec<u64>> = Mutex::new(Vec::new());

fn locking_hook(_token: &str, pids: &[u64]) -> usize {
    let mut order = ORDER_STANDIN.lock();
    // The scheduler's lock too: the revoke must not hold it here.
    let known = pids.iter().filter(|p| crate::scheduler::task_state(**p).is_some()).count();
    order.extend_from_slice(pids);
    known
}

fn filler(_t: &str, _p: &[u64]) -> usize { 101 }
fn filler2(_t: &str, _p: &[u64]) -> usize { 102 }
fn filler3(_t: &str, _p: &[u64]) -> usize { 103 }
fn filler4(_t: &str, _p: &[u64]) -> usize { 104 }
fn filler5(_t: &str, _p: &[u64]) -> usize { 105 }
fn filler6(_t: &str, _p: &[u64]) -> usize { 106 }
fn filler7(_t: &str, _p: &[u64]) -> usize { 107 }
fn filler8(_t: &str, _p: &[u64]) -> usize { 108 }

fn hooklock() -> bool {
    let pid = match start("rvx-hooklock", &caller_code(50), &caps(&[TOKEN]), 0) {
        Ok(pid) => pid,
        Err(e) => return line("hooklock", alloc::format!("start_error={}", e.replace(' ', "_")), false),
    };
    ORDER_STANDIN.lock().clear();
    let registered = revoke::register_purge_hook("selftest-order", locking_hook).is_ok();
    let duplicate = revoke::register_purge_hook("selftest-order-again", locking_hook);
    let rep = revoke::revoke_tree(pid, TOKEN);
    let seen = ORDER_STANDIN.lock().clone();
    let hook_ran = rep.as_ref().map_or(false, |r| r.purged == 1) && seen == vec![pid];
    revoke::unregister_purge_hook("selftest-order");
    // Fill the table: the ninth is refused, and the refusal is a Result the
    // caller must handle (`#[must_use]`).
    let fillers: [(&'static str, revoke::PurgeHook); 8] = [
        ("f1", filler), ("f2", filler2), ("f3", filler3), ("f4", filler4),
        ("f5", filler5), ("f6", filler6), ("f7", filler7), ("f8", filler8),
    ];
    // Hooks a gate registered at boot (the order gate's `order`) take slots
    // too: the table holds MAX_PURGE_HOOKS in all.
    let before = revoke::hook_count();
    let mut accepted = 0;
    for (name, hook) in fillers {
        if revoke::register_purge_hook(name, hook).is_ok() {
            accepted += 1;
        }
    }
    let ninth = revoke::register_purge_hook("f9", locking_hook);
    for (name, _) in fillers {
        revoke::unregister_purge_hook(name);
    }
    kill_and_reap(pid);
    let ok = registered
        && duplicate == Err(revoke::HookError::SameFunction)
        && hook_ran
        && accepted + before == revoke::MAX_PURGE_HOOKS
        && ninth == Err(revoke::HookError::TableFull);
    line(
        "hooklock",
        alloc::format!("registered={} duplicate={:?} hook_ran_with_locks={} fillers_accepted={} already_registered={} ninth={:?}", registered, duplicate, hook_ran, accepted, before, ninth),
        ok,
    )
}

// ---- audit ring busy (H8) -------------------------------------------------------------

fn auditbusy() -> bool {
    let pid = match start("rvx-auditbusy", &caller_code(50), &caps(&[TOKEN]), 0) {
        Ok(pid) => pid,
        Err(e) => return line("auditbusy", alloc::format!("start_error={}", e.replace(' ', "_")), false),
    };
    let rep = crate::logging::audit::selftest_with_ring_busy(|| revoke::revoke_tree(pid, TOKEN));
    // The next record moves the deferred one into the ring.
    crate::logging::audit::log_event(crate::logging::audit::AuditEvent::UserAudit, "revoke selftest: after busy ring");
    let needle = alloc::format!("revoke-tree root={} ", pid);
    let in_ring = crate::logging::audit::ring_contains(&needle);
    kill_and_reap(pid);
    let ok = rep.is_ok() && in_ring;
    line("auditbusy", alloc::format!("pid={} revoked={} record_in_ring={}", pid, rep.is_ok(), in_ring), ok)
}

// ---- narrow token after a wildcard revoke (review 2, N1; design rev. 4, 6.1) ----

fn narrow() -> bool {
    use crate::security::{has_capability, holds_capability_token};
    let pid = match start("rvx-narrow", &exit_after_code(10_000), &caps(&["cap:system:all", "cap:system:observe", TOKEN]), 0) {
        Ok(pid) => pid,
        Err(e) => return line("narrow", alloc::format!("start_error={}", e.replace(' ', "_")), false),
    };
    // Revoke the wildcard: the separately held cap:system:observe stays usable
    // in both checks; what only the wildcard gave (fs:read) goes in both.
    let rep1 = revoke::revoke_tree(pid, "cap:system:all");
    let held = crate::scheduler::capabilities_of(pid).unwrap_or_default();
    let observe_res = has_capability(&held, "system:observe");
    let observe_tok = holds_capability_token(&held, "cap:system:observe");
    let fs_res = has_capability(&held, "fs:read:/x");
    let fs_tok = holds_capability_token(&held, "cap:fs:read");
    // Then revoke a narrow token the task holds: refused in both, by name.
    let rep2 = revoke::revoke_tree(pid, TOKEN);
    let held2 = crate::scheduler::capabilities_of(pid).unwrap_or_default();
    let rng_res = has_capability(&held2, "crypto:rng");
    let rng_tok = holds_capability_token(&held2, TOKEN);
    let observe_res2 = has_capability(&held2, "system:observe");
    let observe_tok2 = holds_capability_token(&held2, "cap:system:observe");
    // A wildcard holder that lost a narrow token: the wildcard cannot stand in.
    let wild = caps(&["cap:system:all", "!cap:crypto:rng"]);
    let wild_res = has_capability(&wild, "crypto:rng");
    let wild_tok = holds_capability_token(&wild, TOKEN);
    let wild_other = has_capability(&wild, "fs:read:/x") && holds_capability_token(&wild, "cap:fs:read");
    kill_and_reap(pid);
    let agree = observe_res == observe_tok
        && fs_res == fs_tok
        && rng_res == rng_tok
        && observe_res2 == observe_tok2
        && wild_res == wild_tok;
    let ok = rep1.is_ok()
        && rep2.is_ok()
        && agree
        && observe_res
        && !fs_res
        && !rng_res
        && observe_res2
        && !wild_res
        && wild_other;
    line(
        "narrow",
        alloc::format!(
            "pid={} after_sysall_revoke: observe={}/{} fs_read={}/{} after_rng_revoke: rng={}/{} observe={}/{} sysall_minus_rng: rng={}/{} other={} agree={}",
            pid, observe_res, observe_tok, fs_res, fs_tok, rng_res, rng_tok, observe_res2, observe_tok2, wild_res, wild_tok, wild_other, agree
        ),
        ok,
    )
}

// ---- depth bound (H7) --------------------------------------------------------------------

fn depth() -> bool {
    let mut chain = Vec::new();
    let mut parent = 0;
    let mut error = String::new();
    // A chain as deep as allowed: each member's list is its parent's plus one.
    while chain.len() <= MAX_ANCESTRY_DEPTH {
        if parent != 0 && !crate::scheduler::may_have_child(parent) {
            break;
        }
        match start(&alloc::format!("rvx-d{}", chain.len()), &exit_after_code(20_000), &[], parent) {
            Ok(pid) => {
                chain.push(pid);
                parent = pid;
            }
            Err(e) => {
                error = e.replace(' ', "_");
                break;
            }
        }
    }
    let deepest = *chain.last().unwrap_or(&0);
    let deepest_len = crate::scheduler::lineage_of(deepest).map_or(0, |(a, _)| a.len());
    // process::create as the deepest task would do it from its own system call.
    let refused = x86_64::instructions::interrupts::without_interrupts(|| {
        let saved = crate::scheduler::CURRENT_PID.swap(deepest, core::sync::atomic::Ordering::SeqCst);
        let result = crate::process::create("rvx-too-deep");
        crate::scheduler::CURRENT_PID.store(saved, core::sync::atomic::Ordering::SeqCst);
        matches!(result, Err(e) if e.contains("too deep"))
    });
    // A revoke of the top still reaches the bottom.
    let rep = revoke::revoke_tree(chain[0], TOKEN);
    let reaches = rep.as_ref().map_or(false, |r| r.pids.contains(&deepest) && r.pids.len() == chain.len());
    for pid in chain.iter().rev() {
        crate::scheduler::kill(*pid);
    }
    crate::process::reap_dead();
    let ok = error.is_empty() && deepest_len == MAX_ANCESTRY_DEPTH && refused && reaches;
    line(
        "depth",
        alloc::format!("chain={} deepest_ancestors={} deeper_spawn_refused={} revoke_reaches_bottom={} error={}", chain.len(), deepest_len, refused, reaches, error),
        ok,
    )
}
