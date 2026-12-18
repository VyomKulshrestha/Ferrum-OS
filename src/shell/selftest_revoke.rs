// ============================================================================
// FerrumOS - Process-tree revocation self-tests (`security::revoke`)
// ============================================================================
// Real ring-3 processes, each running a loop of GetRandom (42, gated by the
// exact token `cap:crypto:rng`) and a 50 ms Sleep. A process exits on its
// first refused call with status `successes << 8 | (rax & 0xff)`, so the exit
// says how many calls were allowed and why the next one failed (0xfe =
// PermissionDenied, -2).
//
// Trees are built from the shell with `scheduler::register_user_with_parent`,
// after `security::filter_delegatable` against the parent's tokens, which is
// what `sys_exec` does for a ring-3 caller.
//
//   test-syscall revoke-tree    everything in one run, `pass=` at the end
//   test-syscall revoke-setup   leave a tree running for the operator's
//                               `cap revoke-tree` (prints the pids)
//   test-syscall revoke-check   report on that tree after the command, then
//                               stop what is left of it
// ============================================================================

extern crate alloc;

use super::selftest_k3::{elf_at, run_until_dead, yield_for, USER_BASE};
use crate::println;
use crate::security::revoke;
use crate::security::revoke_tree::pid_list;
use alloc::string::String;
use alloc::vec;
use alloc::vec::Vec;
use spin::Mutex;

/// The token under test and one the root never holds.
pub(super) const TOKEN: &str = "cap:crypto:rng";
const OTHER: &str = "cap:net:connect";
/// PermissionDenied (-2) as the low byte of an exit status.
pub(super) const DENIED: u32 = 0xFE;

pub fn run(name: &str) -> bool {
    match name {
        "revoke-tree" => revoke_tree_all(),
        "revoke-setup" => revoke_setup(),
        "revoke-check" => revoke_check(),
        "revoke-extra" => super::selftest_revoke_extra::run_all(),
        _ => return false,
    }
    true
}

// ---- ring-3 programs --------------------------------------------------------

/// Loop: GetRandom(rsp - 0x100, 16); on success rbx += 1 and Sleep(`ms`); on
/// failure exit with `rbx << 8 | al`.
pub(super) fn caller_code(ms: u32) -> Vec<u8> {
    let mut code = vec![0x31, 0xDB]; // 0: xor ebx, ebx
    code.extend_from_slice(&[0x48, 0x8D, 0xBC, 0x24, 0x00, 0xFF, 0xFF, 0xFF]); // 2: lea rdi, [rsp - 0x100]
    code.extend_from_slice(&[0xBE, 0x10, 0x00, 0x00, 0x00]); // 10: mov esi, 16
    code.extend_from_slice(&[0xB8, 42, 0x00, 0x00, 0x00]); // 15: mov eax, 42
    code.extend_from_slice(&[0xCD, 0x80]); // 20: int 0x80
    code.extend_from_slice(&[0x48, 0x85, 0xC0]); // 22: test rax, rax
    code.extend_from_slice(&[0x78, 0x11]); // 25: js 44
    code.extend_from_slice(&[0x48, 0xFF, 0xC3]); // 27: inc rbx
    code.push(0xBF); // 30: mov edi, ms
    code.extend_from_slice(&ms.to_le_bytes());
    code.extend_from_slice(&[0xB8, 32, 0x00, 0x00, 0x00]); // 35: mov eax, 32
    code.extend_from_slice(&[0xCD, 0x80]); // 40: int 0x80
    code.extend_from_slice(&[0xEB, 0xD6]); // 42: jmp 2
    code.extend_from_slice(&[0x48, 0x89, 0xDF]); // 44: mov rdi, rbx
    code.extend_from_slice(&[0x48, 0xC1, 0xE7, 0x08]); // 47: shl rdi, 8
    code.extend_from_slice(&[0x0F, 0xB6, 0xC0]); // 51: movzx eax, al
    code.extend_from_slice(&[0x48, 0x09, 0xC7]); // 54: or rdi, rax
    code.extend_from_slice(&[0xB8, 0x1E, 0x00, 0x00, 0x00]); // 57: mov eax, 30
    code.extend_from_slice(&[0xCD, 0x80, 0xEB, 0xFE]); // 62: int 0x80; jmp $
    code
}

/// Sleep(`ms`), then exit 0: the middle process that leaves before the revoke.
pub(super) fn exit_after_code(ms: u32) -> Vec<u8> {
    let mut code = vec![0xBF];
    code.extend_from_slice(&ms.to_le_bytes()); // mov edi, ms
    code.extend_from_slice(&[0xB8, 32, 0, 0, 0, 0xCD, 0x80]); // mov eax, 32; int 0x80
    code.extend_from_slice(&[0x31, 0xFF, 0xB8, 0x1E, 0, 0, 0, 0xCD, 0x80, 0xEB, 0xFE]); // xor edi, edi; exit
    code
}

// ---- process helpers ---------------------------------------------------------

pub(super) fn caps(list: &[&str]) -> Vec<String> {
    list.iter().map(|c| String::from(*c)).collect()
}

/// Start `code` in ring 3 holding `granted`, as a child of `parent` (0: the
/// running context, as `ring3` and the self-tests do).
pub(super) fn start(name: &str, code: &[u8], granted: &[String], parent: u64) -> Result<u64, String> {
    let mut process = crate::process::create(name).map_err(String::from)?;
    let entry = process.load_elf(&elf_at(USER_BASE, code, 5)).map_err(String::from)?;
    let pid = process.pid();
    let kernel_rsp = process.kernel_stack_top();
    let user_rsp = process.user_stack_top().as_u64() - 8;
    let cr3 = process.address_space().map(|s| s.l4_frame().start_address().as_u64()).unwrap_or(0);
    crate::process::register(process);
    let normal = crate::scheduler::Priority::Normal;
    if parent == 0 {
        crate::scheduler::register_user(pid, name, normal, kernel_rsp, cr3, granted);
    } else {
        crate::scheduler::register_user_with_parent(pid, name, normal, kernel_rsp, cr3, granted, parent);
    }
    crate::scheduler::write_context(pid, crate::scheduler::TaskContext::ring3(entry, user_rsp));
    Ok(pid)
}

/// `parent` starts a child asking for `requested`: it gets only what the
/// parent holds and may delegate (the `sys_exec` rule).
pub(super) fn spawn_child(parent: u64, name: &str, code: &[u8], requested: &[&str]) -> Result<u64, String> {
    let held = crate::scheduler::capabilities_of(parent).unwrap_or_default();
    let granted = crate::security::filter_delegatable(&caps(requested), &held);
    start(name, code, &granted, parent)
}

pub(super) fn holds(pid: u64, token: &str) -> bool {
    crate::scheduler::capabilities_of(pid).map_or(false, |c| c.iter().any(|t| t == token))
}

/// Whether `pid`'s list carries the deny entry for `token`.
pub(super) fn denied(pid: u64, token: &str) -> bool {
    crate::scheduler::capabilities_of(pid)
        .map_or(false, |c| crate::security::revoke_tree::is_denied(&c, token))
}

pub(super) fn alive(pid: u64) -> bool {
    crate::scheduler::task_state(pid).map_or(false, |s| s != crate::scheduler::TaskState::Dead)
}

/// "denied:<successes>", "exit:<code>", "running" or "start_error".
pub(super) fn outcome(ended: bool, exit: Option<u32>) -> String {
    match (ended, exit) {
        (true, Some(code)) if code & 0xFF == DENIED => alloc::format!("denied:{}", code >> 8),
        (true, Some(code)) => alloc::format!("exit:{}", code),
        (true, None) => String::from("no_status"),
        (false, _) => String::from("running"),
    }
}

pub(super) fn kill_and_reap(pid: u64) {
    crate::scheduler::kill(pid);
    crate::process::reap_dead();
}

// ---- test double for the gate's pending-request table -----------------------

/// (pid, nonce) pairs standing in for the order gate's unsigned requests.
static FAKE_PENDING: Mutex<Vec<(u64, u64)>> = Mutex::new(Vec::new());

fn fake_purge(token: &str, pids: &[u64]) -> usize {
    if token != TOKEN {
        return 0;
    }
    let mut table = FAKE_PENDING.lock();
    let before = table.len();
    table.retain(|(pid, _)| !pids.contains(pid));
    before - table.len()
}

// ---- revoke-tree --------------------------------------------------------------

struct Tree {
    root: u64,
    middle: u64,
    grandchild: u64,
    outsider: u64,
    middle_narrowed: bool,
    lineage_ok: bool,
    middle_gone: bool,
}

/// root (caller, holds TOKEN and fs:read) -> middle (asks for TOKEN and OTHER,
/// exits after 300 ms) -> grandchild (caller); outsider (caller, TOKEN, no
/// relation). Returns after the middle process has exited and been reaped.
fn build_tree(tag: &str) -> Result<Tree, String> {
    let root = start(&alloc::format!("rv{}-root", tag), &caller_code(50), &caps(&[TOKEN, "cap:fs:read"]), 0)?;
    let middle = spawn_child(root, &alloc::format!("rv{}-mid", tag), &exit_after_code(300), &[TOKEN, OTHER])?;
    let middle_narrowed = holds(middle, TOKEN) && !holds(middle, OTHER);
    let grandchild = spawn_child(middle, &alloc::format!("rv{}-grand", tag), &caller_code(50), &[TOKEN])?;
    let lineage_ok = crate::scheduler::lineage_of(grandchild)
        .map_or(false, |(anc, _)| anc.ends_with(&[root, middle]));
    let outsider = start(&alloc::format!("rv{}-out", tag), &caller_code(50), &caps(&[TOKEN]), 0)?;
    let (middle_ended, _) = run_until_dead(middle, 3000);
    let middle_gone = middle_ended && crate::scheduler::task_state(middle).is_none();
    Ok(Tree { root, middle, grandchild, outsider, middle_narrowed, lineage_ok, middle_gone })
}

fn revoke_tree_all() {
    let tree = match build_tree("") {
        Ok(tree) => tree,
        Err(e) => {
            println!("selftest revoke-tree: start_error={} pass=false", e.replace(' ', "_"));
            return;
        }
    };
    let Tree { root, middle, grandchild, outsider, .. } = tree;
    let hook_registered = revoke::register_purge_hook("selftest-double", fake_purge).is_ok();
    *FAKE_PENDING.lock() = vec![(root, 1), (grandchild, 2), (outsider, 3), (middle, 4)];

    yield_for(300);
    let alive_before = alive(root) && alive(grandchild) && alive(outsider);
    let epoch_before = revoke::epoch();

    // The revoke, and with no yield in between (the shell is a kernel task,
    // preempted only at its own safepoints), two attempts to regain.
    let report = revoke::revoke_tree(root, TOKEN);
    let late_child = spawn_child(root, "rv-late", &caller_code(50), &[TOKEN]);
    // A launcher that grants by manifest, whatever the parent holds
    // (AppLaunch, package launch).
    let brokered = start("rv-broker", &caller_code(50), &caps(&[TOKEN]), root);

    let (pids, held, exited, purged, record_epoch) = match &report {
        Ok(r) => (r.pids.clone(), r.held.clone(), r.exited.clone(), r.purged, r.epoch),
        Err(_) => (Vec::new(), Vec::new(), Vec::new(), 0, 0),
    };
    let mut expected = vec![root, grandchild];
    expected.sort_unstable();
    let pids_exact = report.is_ok() && pids == expected && held == expected && exited == vec![middle];
    let hook_left: Vec<u64> = FAKE_PENDING.lock().iter().map(|(p, _)| *p).collect();
    // The exited middle process is a tree member: its entry goes too.
    let hook_ok = hook_registered && purged == 3 && hook_left == vec![outsider];
    let epoch_ok = record_epoch == epoch_before + 1 && revoke::epoch() == record_epoch;
    let tokens_gone = !holds(root, TOKEN)
        && !holds(grandchild, TOKEN)
        && denied(root, TOKEN)
        && denied(grandchild, TOKEN);

    let late = late_child.as_ref().ok().copied().unwrap_or(0);
    let broker = brokered.as_ref().ok().copied().unwrap_or(0);
    let late_has = late != 0 && holds(late, TOKEN);
    let broker_has = broker != 0 && holds(broker, TOKEN);
    let late_marked = crate::scheduler::lineage_of(late)
        .map_or(false, |(_, revoked)| revoked.iter().any(|t| t == TOKEN));
    println!(
        "selftest revoke-tree: root={} middle={} grandchild={} outsider={} middle_narrowed={} lineage_ok={} middle_gone={} alive_before={} pids={} expected={} pids_exact={} purged={} hook_left={} hook_ok={} epoch_ok={} tokens_gone={}",
        root, middle, grandchild, outsider, tree.middle_narrowed, tree.lineage_ok, tree.middle_gone, alive_before,
        pid_list(&pids), pid_list(&expected), pids_exact, purged, pid_list(&hook_left), hook_ok, epoch_ok, tokens_gone
    );

    let (r_end, r_exit) = run_until_dead(root, 3000);
    let (g_end, g_exit) = run_until_dead(grandchild, 3000);
    let (l_end, l_exit) = if late != 0 { run_until_dead(late, 3000) } else { (false, None) };
    let (b_end, b_exit) = if broker != 0 { run_until_dead(broker, 3000) } else { (false, None) };
    let root_out = outcome(r_end, r_exit);
    let grand_out = outcome(g_end, g_exit);
    let late_out = outcome(l_end, l_exit);
    let broker_out = outcome(b_end, b_exit);
    let refused_after = |out: &str| out.starts_with("denied:") && out != "denied:0";
    let never_allowed = |out: &str| out == "denied:0";
    let outsider_alive = alive(outsider);
    let outsider_token = holds(outsider, TOKEN);
    kill_and_reap(outsider);
    println!(
        "selftest revoke-tree: root_exit={} grandchild_exit={} late_child_has_token={} late_child_marked={} late_child_exit={} brokered_has_token={} brokered_exit={} outsider_alive={} outsider_has_token={}",
        root_out, grand_out, late_has, late_marked, late_out, broker_has, broker_out, outsider_alive, outsider_token
    );

    // A call already in its handler when the revoke lands.
    let mid = start("rv-midcall", &caller_code(50), &caps(&[TOKEN]), 0);
    let mid_out = match mid {
        Ok(pid) => {
            revoke::selftest_arm_mid_call(pid, TOKEN);
            let (end, exit) = run_until_dead(pid, 3000);
            outcome(end, exit)
        }
        Err(_) => String::from("start_error"),
    };
    revoke::unregister_purge_hook("selftest-double");
    let root0_refused = revoke::revoke_tree(0, TOKEN).is_err();
    let unknown_refused = revoke::revoke_tree(root, "cap:no:such").is_err();
    println!(
        "selftest revoke-tree: midcall_exit={} root0_refused={} unknown_token_refused={}",
        mid_out, root0_refused, unknown_refused
    );

    let pass = tree.middle_narrowed
        && tree.lineage_ok
        && tree.middle_gone
        && alive_before
        && pids_exact
        && hook_ok
        && epoch_ok
        && tokens_gone
        && refused_after(&root_out)
        && refused_after(&grand_out)
        && !late_has
        && late_marked
        && never_allowed(&late_out)
        && !broker_has
        && never_allowed(&broker_out)
        && outsider_alive
        && outsider_token
        && mid_out == "denied:1"
        && root0_refused
        && unknown_refused;
    println!("selftest revoke-tree: pass={}", pass);
}

// ---- revoke-setup / revoke-check (the operator command, end to end) -------

static SETUP: Mutex<Option<(u64, u64, u64, u64)>> = Mutex::new(None);

fn revoke_setup() {
    if let Some((root, _, grandchild, outsider)) = SETUP.lock().take() {
        for pid in [root, grandchild, outsider] {
            kill_and_reap(pid);
        }
    }
    match build_tree("s") {
        Ok(tree) => {
            *SETUP.lock() = Some((tree.root, tree.middle, tree.grandchild, tree.outsider));
            println!(
                "selftest revoke-setup: root={} middle={} grandchild={} outsider={} middle_narrowed={} lineage_ok={} middle_gone={} token={}",
                tree.root, tree.middle, tree.grandchild, tree.outsider, tree.middle_narrowed, tree.lineage_ok, tree.middle_gone, TOKEN
            );
        }
        Err(e) => println!("selftest revoke-setup: start_error={}", e.replace(' ', "_")),
    }
}

fn revoke_check() {
    let Some((root, middle, grandchild, outsider)) = SETUP.lock().take() else {
        println!("selftest revoke-check: no_setup=true");
        return;
    };
    let (r_end, r_exit) = run_until_dead(root, 3000);
    let (g_end, g_exit) = run_until_dead(grandchild, 3000);
    let outsider_alive = alive(outsider);
    let outsider_token = holds(outsider, TOKEN);
    kill_and_reap(outsider);
    println!(
        "selftest revoke-check: root={} middle={} grandchild={} outsider={} root_exit={} grandchild_exit={} outsider_alive={} outsider_has_token={}",
        root,
        middle,
        grandchild,
        outsider,
        outcome(r_end, r_exit),
        outcome(g_end, g_exit),
        outsider_alive,
        outsider_token
    );
}
