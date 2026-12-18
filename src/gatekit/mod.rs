// ============================================================================
// FerrumOS - pieces shared by the signing gates (ledger gate, order gate)
// ============================================================================
// Order gate design 8.1: the parts both gate modules use live here, and the
// ledger module calls them with no change in behaviour.
//
//   port      the gates' own serial port (COM2, 0x2F8), one lock for both
//             gates, so their lines can never interleave inside a line
//   wipe_stack_below / wipe_shell_stack   overwrite stack below the caller's
//             frame after signing (ledger review K-6)
//   translate the physical address of a kernel virtual address, for the
//             `probe-addresses` commands
//   latch     the protections latch and the count of gate agents started:
//             after any self-test that can weaken a protection, neither gate
//             starts an agent; after any gate agent, no such self-test runs
//   rdtsc     the time-stamp counter
// ============================================================================

extern crate alloc;

pub mod port;

use alloc::string::String;
use spin::Mutex;

/// Read the time-stamp counter.
pub fn rdtsc() -> u64 {
    unsafe { core::arch::x86_64::_rdtsc() }
}

/// Overwrite `N` bytes of the current stack below the caller's frame (ledger
/// review K-6): signing leaves key-equivalent values there (the SHA-512 state
/// over the seed, the expanded scalar's hash output, the per-signature nonce
/// `r`), which ed25519-dalek does not wipe. The frame of this function sits
/// where those callee frames were; it is written with volatile stores so the
/// compiler keeps them.
#[inline(never)]
pub fn wipe_stack_below<const N: usize>() {
    let mut area = core::mem::MaybeUninit::<[u8; N]>::uninit();
    let p = area.as_mut_ptr() as *mut u8;
    for i in 0..N {
        unsafe { core::ptr::write_volatile(p.add(i), 0) };
    }
    core::sync::atomic::compiler_fence(core::sync::atomic::Ordering::SeqCst);
}

/// 16 KiB of the shell's 64 KiB stack, after a head, a close or an operator
/// signature.
pub fn wipe_shell_stack() {
    wipe_stack_below::<{ 16 * 1024 }>();
}

/// Physical address of kernel virtual address `virt` in the active page
/// tables, if mapped.
pub fn translate(virt: u64) -> Option<u64> {
    use x86_64::structures::paging::{OffsetPageTable, PageTable, Translate};
    use x86_64::{PhysAddr, VirtAddr};
    let offset = crate::memory::phys_to_virt(PhysAddr::new(0));
    let l4 = crate::memory::phys_to_virt(crate::memory::active_p4_phys());
    // Read-only use: only `translate_addr` is called.
    let table = unsafe { &mut *l4.as_mut_ptr::<PageTable>() };
    let mapper = unsafe { OffsetPageTable::new(table, offset) };
    mapper.translate_addr(VirtAddr::new(virt)).map(|p| p.as_u64())
}

/// The physical-memory-offset alias base (virtual address of physical 0).
pub fn phys_offset() -> u64 {
    crate::memory::phys_to_virt(x86_64::PhysAddr::new(0)).as_u64()
}

// ============================================================================
// The protections latch (ledger review K-1, K-5), shared by both gates
// ============================================================================

/// The first self-test run in this boot, if any. Self-tests can switch off
/// IOPL 0, SMEP, SMAP, console marking, single confirmation and the heap
/// budgets, and some write records into a live chain; after any of them,
/// `ledger run` and `order run` refuse for the rest of the boot. Never
/// cleared.
static WEAKENED: Mutex<Option<String>> = Mutex::new(None);

/// Agent processes started by `ledger run`, `order run` or call 73 in this
/// boot.
static AGENTS_STARTED: core::sync::atomic::AtomicU64 = core::sync::atomic::AtomicU64::new(0);

/// Latch the gates. Keeps the first reason. `reason` is kernel text.
pub fn mark_weakened_text(reason: String) {
    let mut w = WEAKENED.lock();
    if w.is_none() {
        *w = Some(reason);
    }
}

/// The latch's reason, if set.
pub fn weakened() -> Option<String> {
    WEAKENED.lock().clone()
}

/// Count one gate agent started.
pub fn note_agent_started() {
    AGENTS_STARTED.fetch_add(1, core::sync::atomic::Ordering::SeqCst);
}

/// Gate agents started in this boot (both gates).
pub fn agents_started() -> u64 {
    AGENTS_STARTED.load(core::sync::atomic::Ordering::SeqCst)
}

/// Processes with a confirmation prompt pending (a prompt raised before a
/// gate agent exists would still eat the next key the harness types, ledger
/// review N-6).
pub fn pending_prompts() -> alloc::vec::Vec<u64> {
    crate::scheduler::list_tasks()
        .iter()
        .filter(|t| t.blocked_on_confirmation && t.state != crate::scheduler::TaskState::Dead)
        .map(|t| t.id)
        .collect()
}
