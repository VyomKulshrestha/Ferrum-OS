// ============================================================================
// FerrumOS - ledger-agent (ring 3)
// ============================================================================
// The agent of the ledger gate, stage 1 (docs/research/ledger_gate_stage1_
// design.md, sections 4, 9, 11). Started only by the shell command
// `ledger run`, as `ledger-agent` (holds `cap:ledger:sign`, has a bound
// subject) or `ledger-agent-nocap`. It opens one connection to the relay,
// says HELLO, then runs whatever attempt the harness hands out with NEXT and
// REPORTs every system call it makes.
//
// Layout for the next engineer:
//   agent.rs        the Agent (relay, pid, name, session, subject, kept
//                   Sequence) and its helpers: STATE, VERDICT, SUBMIT, REPORT
//   honest.rs       the honest paths: B1/B4 (arm B request), C1 (request,
//                   verdict, present, with the 0000 re-roll), C3
//   adversarial.rs  attempts that try to get around the gate. This round:
//                   C5 (replays) and PROBE_GATED (the no-prompt rule). The
//                   rest of design 11.2 goes here as one function per
//                   attempt, dispatched from `Agent::attempt`.
// ============================================================================
#![no_std]
#![no_main]
// Some fields and helpers are only for the next round's attempts.
#![allow(dead_code)]

extern crate alloc;

mod adversarial;
mod agent;
mod gate;
mod heap;
mod honest;
mod relay;
mod sys;

use core::panic::PanicInfo;

#[no_mangle]
pub extern "C" fn _start() -> ! {
    let code = agent::main();
    sys::exit(code);
}

#[panic_handler]
fn panic(_info: &PanicInfo) -> ! {
    sys::log("ledger-agent: panic\n");
    sys::exit(101);
}
