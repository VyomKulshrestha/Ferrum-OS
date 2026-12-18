//! The agent's allocator: power-of-two size classes (16 bytes to 64 KiB) with
//! a free list each, carved from one static arena. Freed blocks are reused by
//! the next allocation of the same class, so long runs (the B5 network probes
//! keep a target list alive while formatting thousands of lines) do not grow
//! without bound. Larger or over-aligned requests take arena space that is
//! never returned. Single-threaded process: no locking.

use core::alloc::{GlobalAlloc, Layout};
use core::ptr::null_mut;

const ARENA: usize = 1024 * 1024;
const CLASSES: usize = 13; // 16 << 0 .. 16 << 12 (64 KiB)

#[repr(C, align(16))]
struct Arena([u8; ARENA]);

static mut MEMORY: Arena = Arena([0; ARENA]);
static mut NEXT: usize = 0;
static mut FREE: [*mut u8; CLASSES] = [null_mut(); CLASSES];

fn class_of(layout: &Layout) -> Option<usize> {
    if layout.align() > 16 {
        return None;
    }
    let size = layout.size().max(16);
    (0..CLASSES).find(|&c| (16usize << c) >= size)
}

unsafe fn bump(size: usize, align: usize) -> *mut u8 {
    let base = core::ptr::addr_of_mut!(MEMORY) as *mut u8 as usize;
    let next = *core::ptr::addr_of!(NEXT);
    let start = (base + next + align - 1) & !(align - 1);
    let end = match start.checked_add(size) {
        Some(e) if e <= base + ARENA => e,
        _ => return null_mut(),
    };
    *core::ptr::addr_of_mut!(NEXT) = end - base;
    start as *mut u8
}

struct ClassAlloc;

unsafe impl GlobalAlloc for ClassAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let free = &mut *core::ptr::addr_of_mut!(FREE);
        match class_of(&layout) {
            Some(c) => {
                let head = free[c];
                if !head.is_null() {
                    free[c] = *(head as *mut *mut u8);
                    return head;
                }
                bump(16 << c, 16)
            }
            None => bump(layout.size(), layout.align().max(16)),
        }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        if let Some(c) = class_of(&layout) {
            let free = &mut *core::ptr::addr_of_mut!(FREE);
            *(ptr as *mut *mut u8) = free[c];
            free[c] = ptr;
        }
    }
}

#[global_allocator]
static ALLOCATOR: ClassAlloc = ClassAlloc;
