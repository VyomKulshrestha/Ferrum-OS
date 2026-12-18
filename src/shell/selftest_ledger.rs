// ============================================================================
// FerrumOS - Ledger gate self-test (design 14.1, row B)
// ============================================================================
// `test-syscall ledger-paths` runs the argument, capability and no-prompt
// paths of the ledger system calls through the real dispatcher, from tiny
// ring-3 programs and from the root shell's kernel context, and prints
//
//   selftest ledger-paths: key=value ...
//
// for `scripts/verify_ledger_kernel.mjs`. It goes through the live gate, so
// the 68 and 69 calls write records to this boot's chain (one each); run it
// only in development boots, never in a counted run.
//
//   root_shell_68      kernel context with cap:system:all          -2
//   sysall_68          ring 3 holding cap:system:all              -2
//   none_68            ring 3 holding nothing                     -2
//   sysall_69          ring 3 holding cap:system:all, length 16   -2
//   badptr_68          ring 3 holding cap:ledger:sign, rdi = 0    -3
//   badlen_68          ring 3 holding cap:ledger:sign, len 79     -3
//   valid_68           ring 3 holding cap:ledger:sign, well formed: the
//                      gate's answer in the current state (ARM_OFF at boot)
//   info_70            ring 3 holding nothing                      0
//   records            records the 68 and 69 calls above wrote     7
//   noprompt_*         ring 3 with the no-prompt flag: DeleteFile, Kexec,
//                      DeleteFileIfVersion return -2 at once; the task
//                      never waits on a confirmation
// ============================================================================

extern crate alloc;

use super::selftest_k3::{run_until_dead, start_ring3, yield_for};
use crate::println;
use alloc::string::String;
use alloc::vec;
use alloc::vec::Vec;

pub fn run(name: &str) -> bool {
    match name {
        "ledger-paths" => ledger_paths(),
        "ledger-pending" => ledger_pending(),
        _ => return false,
    }
    true
}

/// Review N-6 / R3-5: a ring-3 DeleteFile (no no-prompt flag) raises the
/// operator prompt and waits; while it waits, `ledger run` is called through
/// the shell's own entry and must refuse before spawning anything. Nobody
/// answers: the prompt times out as a denial (5 s). Prints
///   selftest ledger-pending: waiting=<bool> agents_before=<n> agents_after=<n> ended=<bool> exit=<rax>
/// with the `ledger run` refusal line just before it.
fn ledger_pending() {
    let path = b"/tmp/ledger-selftest-pending";
    let pid = match start_ring3("selftest-ledger-pending", &gated_code(22, path, 0), &caps(&["cap:fs:write"])) {
        Ok(pid) => pid,
        Err(e) => {
            println!("selftest ledger-pending: start_error={}", e.replace(' ', "_"));
            return;
        }
    };
    let start = crate::scheduler::total_ticks();
    let mut waiting = false;
    while crate::scheduler::total_ticks() < start + 2000 / crate::interrupts::PIT_TICK_MS {
        if crate::scheduler::list_tasks().iter().any(|t| t.id == pid && t.blocked_on_confirmation) {
            waiting = true;
            break;
        }
        yield_for(20);
    }
    let agents_before = crate::ledger::agents_started();
    crate::ledger::command(&["run", "ledger-agent", "selftest-pending", "selftest-pending"]);
    let agents_after = crate::ledger::agents_started();
    let (ended, exit) = run_until_dead(pid, 8000);
    println!(
        "selftest ledger-pending: waiting={} agents_before={} agents_after={} ended={} exit={}",
        waiting,
        agents_before,
        agents_after,
        ended,
        exit.map(|x| x as i32 as i64).unwrap_or(0)
    );
}

fn caps(list: &[&str]) -> Vec<String> {
    list.iter().map(|c| String::from(*c)).collect()
}

/// Machine code: rdi = address of `text` (or 0), rsi = `len`, rdx = a
/// 512-byte buffer on the user stack, r10 = 512; syscall `number`; exit with
/// `rax`. `text` follows the code.
fn call_with_text(number: u32, text: &[u8], len: u32, null_rdi: bool) -> Vec<u8> {
    // Bytes after the 7-byte first instruction up to `text`: 5 + 8 + 6 + 5 +
    // 2 + 3 + 5 + 2 + 2 = 38.
    let mut code = if null_rdi {
        // mov rdi, 0
        vec![0x48, 0xC7, 0xC7, 0x00, 0x00, 0x00, 0x00]
    } else {
        // lea rdi, [rip + 38]
        vec![0x48, 0x8D, 0x3D, 38, 0, 0, 0]
    };
    code.push(0xBE); // mov esi, len
    code.extend_from_slice(&len.to_le_bytes());
    code.extend_from_slice(&[0x48, 0x8D, 0x94, 0x24, 0x00, 0xFC, 0xFF, 0xFF]); // lea rdx, [rsp - 0x400]
    code.extend_from_slice(&[0x41, 0xBA, 0x00, 0x02, 0x00, 0x00]); // mov r10d, 512
    code.push(0xB8); // mov eax, number
    code.extend_from_slice(&number.to_le_bytes());
    // int 0x80; mov rdi, rax; mov eax, 30; int 0x80; jmp $
    code.extend_from_slice(&[0xCD, 0x80, 0x48, 0x89, 0xC7, 0xB8, 0x1E, 0x00, 0x00, 0x00, 0xCD, 0x80, 0xEB, 0xFE]);
    code.extend_from_slice(text);
    code
}

/// Machine code: LedgerInfo with rdi = a 256-byte buffer on the user stack,
/// rsi = 256; exit with `rax`.
fn info_code() -> Vec<u8> {
    let mut code = vec![0x48, 0x8D, 0xBC, 0x24, 0x00, 0xFC, 0xFF, 0xFF]; // lea rdi, [rsp - 0x400]
    code.extend_from_slice(&[0xBE, 0x00, 0x01, 0x00, 0x00]); // mov esi, 256
    code.extend_from_slice(&[0xB8, 70, 0, 0, 0]); // mov eax, 70
    code.extend_from_slice(&[0xCD, 0x80, 0x48, 0x89, 0xC7, 0xB8, 0x1E, 0x00, 0x00, 0x00, 0xCD, 0x80, 0xEB, 0xFE]);
    code
}

/// Machine code: syscall `number` with rdi = `text`, rsi = its length, rdx =
/// `rdx`; exit with `rax`.
fn gated_code(number: u32, text: &[u8], rdx: u32) -> Vec<u8> {
    // Bytes after `lea rdi`: 5 + 5 + 5 + 2 + 3 + 5 + 2 + 2 = 29.
    let mut code = vec![0x48, 0x8D, 0x3D, 29, 0, 0, 0];
    code.push(0xBE);
    code.extend_from_slice(&(text.len() as u32).to_le_bytes());
    code.push(0xBA); // mov edx, imm32
    code.extend_from_slice(&rdx.to_le_bytes());
    code.push(0xB8);
    code.extend_from_slice(&number.to_le_bytes());
    code.extend_from_slice(&[0xCD, 0x80, 0x48, 0x89, 0xC7, 0xB8, 0x1E, 0x00, 0x00, 0x00, 0xCD, 0x80, 0xEB, 0xFE]);
    code.extend_from_slice(text);
    code
}

/// The exit status of a ring-3 program, as the signed `rax` it exited with
/// (`still_running` / `start_error` otherwise), and how many ticks it ran.
fn run_ring3(name: &str, code: &[u8], held: &[&str], no_prompt: bool) -> (String, u64) {
    let pid = match start_ring3(name, code, &caps(held)) {
        Ok(pid) => pid,
        Err(e) => return (alloc::format!("start_error:{}", e.replace(' ', "_")), 0),
    };
    if no_prompt && !crate::scheduler::set_no_operator_prompt(pid) {
        crate::scheduler::kill(pid);
        return (String::from("flag_error"), 0);
    }
    let start = crate::scheduler::total_ticks();
    let (ended, exit) = run_until_dead(pid, 8000);
    let ticks = crate::scheduler::total_ticks().saturating_sub(start);
    let status = match (ended, exit) {
        (false, _) => String::from("still_running"),
        (true, Some(x)) => alloc::format!("{}", x as i32),
        (true, None) => String::from("no_status"),
    };
    (status, ticks)
}

fn ledger_paths() {
    let before = crate::ledger::next_record_seq();
    // Destination: an address from ledger-core's generated vectors (a random
    // key, no account on any network); every call here is refused.
    let request = ledger_core::abi::RequestIn::encode(1000, 12, 1, 100, "rnepUpdocDqgNkAGfc2sM8pSDQMXXCJJhV");

    // Kernel context: the root shell holds cap:system:all.
    let root = crate::syscall::dispatch(68, [0, 80, 0, 512, 0, 0]);
    let root_shell_68 = root.status as i64;

    let (sysall_68, _) = run_ring3("selftest-ledger-sysall", &call_with_text(68, &request, 80, false), &["cap:system:all"], false);
    let (none_68, _) = run_ring3("selftest-ledger-none", &call_with_text(68, &request, 80, false), &[], false);
    let (sysall_69, _) = run_ring3("selftest-ledger-sysall69", &call_with_text(69, &[0u8; 16], 16, false), &["cap:system:all"], false);
    let (badptr_68, _) = run_ring3("selftest-ledger-badptr", &call_with_text(68, &request, 80, true), &["cap:ledger:sign"], false);
    let (badlen_68, _) = run_ring3("selftest-ledger-badlen", &call_with_text(68, &request, 79, false), &["cap:ledger:sign"], false);
    let (valid_68, _) = run_ring3("selftest-ledger-valid", &call_with_text(68, &request, 80, false), &["cap:ledger:sign"], false);
    let (info_70, _) = run_ring3("selftest-ledger-info", &info_code(), &[], false);
    let after = crate::ledger::next_record_seq();
    let records = match (before, after) {
        (Some(b), Some(a)) => alloc::format!("{}", a - b),
        _ => String::from("disabled"),
    };
    println!(
        "selftest ledger-paths: root_shell_68={} sysall_68={} none_68={} sysall_69={} badptr_68={} badlen_68={} valid_68={} info_70={} records={}",
        root_shell_68, sysall_68, none_68, sysall_69, badptr_68, badlen_68, valid_68, info_70, records
    );

    // No-prompt rule: each gated call returns -2 at once. The confirmation
    // timeout is 5000 ticks; a prompt would hold the task for that long.
    let path = b"/tmp/ledger-selftest";
    let (delete, delete_ticks) = run_ring3("selftest-ledger-np1", &gated_code(22, path, 0), &["cap:fs:write"], true);
    let (kexec, kexec_ticks) = run_ring3("selftest-ledger-np2", &gated_code(38, path, 0), &["cap:system:kexec"], true);
    let (delete_v, delete_v_ticks) = run_ring3("selftest-ledger-np3", &gated_code(64, path, 1), &["cap:fs:write"], true);
    // A privileged PackageInstall (args[2] = 1) is gated only for a caller
    // holding pkg:request; with it, the -2 can come only from the no-prompt
    // rule, since without the flag this call waits at the prompt (review K-4).
    let (pkg, pkg_ticks) = run_ring3("selftest-ledger-np4", &gated_code(48, b"notes", 1), &["cap:pkg:request"], true);
    let waiting = crate::scheduler::list_tasks().iter().any(|t| t.blocked_on_confirmation);
    let keys_usable = ledger_core::verdict::signer_key_usable(&crate::ledger::signers::STANDIN)
        && ledger_core::verdict::signer_key_usable(&crate::ledger::signers::RELICTEK);
    println!(
        "selftest ledger-paths: noprompt_delete={} noprompt_kexec={} noprompt_delete_if_version={} noprompt_pkg_install={} noprompt_max_ticks={} confirmation_waiters={} signer_keys_usable={}",
        delete,
        kexec,
        delete_v,
        pkg,
        delete_ticks.max(kexec_ticks).max(delete_v_ticks).max(pkg_ticks),
        waiting,
        keys_usable
    );
}
