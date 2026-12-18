//! The beacon verification stack (order gate design 7.3, R1-18).
//!
//! One BLS check needs about 25 KB of stack, more than a process kernel stack
//! (32 KiB, shared with the system-call frame) should give up. Instead one
//! dedicated stack is mapped once at boot: 16 pages (64 KiB) taken from the
//! frame allocator, in the kernel's P4[136] slot whose P3 table every address
//! space shares, with the page directly below left unmapped as a guard. An
//! overflow writes into the guard; the CPU cannot push the page-fault frame
//! there either, so it raises a double fault, which runs on its own IST stack
//! and stops the kernel with a message (shown by `beacon guard-test`).
//!
//! `init` paints the stack with a fixed pattern, so the deepest byte ever
//! written can be read back at any time (`deepest_used`).

use core::sync::atomic::{AtomicBool, Ordering};
use x86_64::structures::paging::{
    FrameAllocator, Mapper, OffsetPageTable, Page, PageTable, PageTableFlags, PhysFrame, Size4KiB,
};
use x86_64::{PhysAddr, VirtAddr};

/// The guard page. P4 index 136 (shared with the heap at 0x4444_4444_0000
/// and the process kernel stacks at 0x4444_8000_0000), P3 index 275.
pub const GUARD_BASE: u64 = 0x4444_C000_0000;
/// Bytes of the unmapped guard below the stack.
pub const GUARD_SIZE: u64 = 4096;
/// Bytes of mapped stack.
pub const STACK_SIZE: u64 = 64 * 1024;
/// Lowest mapped address.
pub const BOTTOM: u64 = GUARD_BASE + GUARD_SIZE;
/// One past the highest mapped address; page aligned, so 16-byte aligned.
pub const TOP: u64 = BOTTOM + STACK_SIZE;

const PAINT: u64 = 0xA5A5_A5A5_A5A5_A5A5;

static READY: AtomicBool = AtomicBool::new(false);

struct Frames;

unsafe impl FrameAllocator<Size4KiB> for Frames {
    fn allocate_frame(&mut self) -> Option<PhysFrame<Size4KiB>> {
        crate::memory::allocate_frame()
    }
}

fn mapper() -> OffsetPageTable<'static> {
    let offset = crate::memory::phys_to_virt(PhysAddr::new(0));
    let l4 = unsafe {
        &mut *crate::memory::phys_to_virt(crate::memory::active_p4_phys()).as_mut_ptr::<PageTable>()
    };
    unsafe { OffsetPageTable::new(l4, offset) }
}

/// True once `init` has mapped and painted the stack.
pub fn ready() -> bool {
    READY.load(Ordering::SeqCst)
}

/// Map the stack, check that the guard is unmapped, paint the stack. Called
/// once at boot after the heap and the frame allocator exist; a second call
/// does nothing.
pub fn init() -> Result<(), &'static str> {
    if ready() {
        return Ok(());
    }
    let flags = PageTableFlags::PRESENT | PageTableFlags::WRITABLE | PageTableFlags::NO_EXECUTE;
    let first = Page::<Size4KiB>::containing_address(VirtAddr::new(BOTTOM));
    let pages = STACK_SIZE / 4096;
    let mapped = x86_64::instructions::interrupts::without_interrupts(|| -> Result<(), &'static str> {
        let mut m = mapper();
        for i in 0..pages {
            let frame = crate::memory::allocate_frame().ok_or("no free frame for the verification stack")?;
            match unsafe { m.map_to(first + i, frame, flags, &mut Frames) } {
                Ok(flush) => flush.flush(),
                Err(_) => {
                    crate::memory::deallocate_frame(frame);
                    return Err("could not map the verification stack");
                }
            }
        }
        Ok(())
    });
    mapped?;
    if crate::memory::kstack::leaf_flags(GUARD_BASE).is_some() {
        return Err("the page below the verification stack is mapped");
    }
    let mut p = BOTTOM;
    while p < TOP {
        unsafe { (p as *mut u64).write_volatile(PAINT) };
        p += 8;
    }
    READY.store(true, Ordering::SeqCst);
    Ok(())
}

/// Bytes of the stack below its top that have ever been written since `init`
/// (the deepest byte touched, measured from the top). 0 before `init`.
pub fn deepest_used() -> u64 {
    if !ready() {
        return 0;
    }
    let mut p = BOTTOM;
    while p < TOP {
        if unsafe { (p as *const u64).read_volatile() } != PAINT {
            return TOP - p;
        }
        p += 8;
    }
    0
}

/// True if the guard page is still unmapped.
pub fn guard_unmapped() -> bool {
    crate::memory::kstack::leaf_flags(GUARD_BASE).is_none()
}

/// Run `f(arg)` with `rsp` set to `top`, then return to the caller's stack.
///
/// The old `rsp` is kept in `rbx` (callee-saved, so `f` preserves it) and
/// restored before `ret`. `top` must be 16-byte aligned so `f` starts with
/// the alignment the SysV ABI gives a callee.
///
/// # Safety
/// `top` must be the top of a mapped, otherwise unused stack, and nothing
/// else may run on that stack until this returns: the caller keeps
/// interrupts off (an interrupt would otherwise be able to switch tasks while
/// `rsp` points into it).
#[unsafe(naked)]
pub unsafe extern "C" fn call_on_stack(top: u64, f: extern "C" fn(u64) -> u64, arg: u64) -> u64 {
    core::arch::naked_asm!(
        "push rbx",
        "mov rbx, rsp",
        "mov rsp, rdi",
        "mov rdi, rdx",
        "call rsi",
        "mov rsp, rbx",
        "pop rbx",
        "ret",
    )
}

/// Pushes until the stack runs into its guard (`beacon guard-test` only).
#[unsafe(naked)]
pub extern "C" fn push_forever(_arg: u64) -> u64 {
    core::arch::naked_asm!("2:", "push rax", "jmp 2b")
}
