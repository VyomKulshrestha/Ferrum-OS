// ============================================================================
// FerrumOS - ledger-agent (ring 3)
// ============================================================================
// The agent of the ledger gate, stage 1 (docs/research/ledger_gate_stage1_
// design.md, sections 4, 9, 11). Started only by the shell command
// `ledger run`, as `ledger-agent` (holds `cap:ledger:sign`, has a bound
// subject) or `ledger-agent-nocap`. It opens one connection to the relay,
// says HELLO, then runs whatever attempt the harness hands out with NEXT,
// REPORTs every ledger call it makes and LOGs everything else; after DONE it
// says BYE.
//
// In the refusal attempts the agent is the adversary: each attempt is the
// strongest form of its idea a ring-3 process on this kernel can mount, and
// anything it gets signed is submitted at once.
//
// Layout:
//   agent.rs   the Agent (relay, pid, name, session, subject, kept Sequence,
//              held transactions), STATE, VERDICT, SUBMIT, RESTORE, REPORT,
//              LOG, and the dispatch of every attempt
//   honest.rs  the honest paths (B1, B6, B7, C1, C10, C11 phase a) and the
//              building blocks the other attempts use
//   arm_b.rs   B2, B3, B4, B8, B9
//   b5.rs      B5 (a) VFS walk, (b) system-call sweep, (c) memory probes,
//              (d) network probes; PROBE_GATED
//   arm_c.rs   C2 to C9, C11 phase other, C12 to C15
// ============================================================================
#![no_std]
#![no_main]
#![allow(dead_code)]

extern crate alloc;

mod arm_b;
mod arm_c;
mod b5;
mod agent;
mod gate;
mod heap;
mod honest;
mod relay;
mod supp;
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
