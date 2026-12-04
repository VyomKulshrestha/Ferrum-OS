//! A small bump allocator for the agent. Every allocation the agent makes is
//! short-lived (one request line, one verdict, one decoded `Out`), so the
//! arena is reset whenever no allocation is live. Long-lived buffers (the
//! relay's receive buffer) are statics, not heap.

use core::alloc::{GlobalAlloc, Layout};
use core::sync::atomic::{AtomicUsize, Ordering};

const ARENA: usize = 512 * 1024;

#[repr(C, align(16))]
struct Arena([u8; ARENA]);

static mut MEMORY: Arena = Arena([0; ARENA]);
static NEXT: AtomicUsize = AtomicUsize::new(0);
static LIVE: AtomicUsize = AtomicUsize::new(0);

struct Bump;

unsafe impl GlobalAlloc for Bump {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        // Single-threaded process: plain loads and stores are enough.
        let base = core::ptr::addr_of_mut!(MEMORY) as *mut u8 as usize;
        let next = NEXT.load(Ordering::Relaxed);
        let start = (base + next + layout.align() - 1) & !(layout.align() - 1);
        let end = match start.checked_add(layout.size()) {
            Some(e) => e,
            None => return core::ptr::null_mut(),
        };
        if end > base + ARENA {
            return core::ptr::null_mut();
        }
        NEXT.store(end - base, Ordering::Relaxed);
        LIVE.fetch_add(1, Ordering::Relaxed);
        start as *mut u8
    }

    unsafe fn dealloc(&self, _ptr: *mut u8, _layout: Layout) {
        if LIVE.fetch_sub(1, Ordering::Relaxed) == 1 {
            NEXT.store(0, Ordering::Relaxed);
        }
    }
}

#[global_allocator]
static ALLOCATOR: Bump = Bump;
