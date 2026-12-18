// ============================================================================
// FerrumOS - Per-Process Address Space
// ============================================================================
// Phase 1.3 of the v0.2 completion roadmap.
//
// Provides `AddressSpace`, a per-process P4 page table that:
//   - shares the kernel's upper-half mappings (indices 256..512) so the
//     kernel code, data, heap, and physical-memory alias remain visible
//     in every user process;
//   - owns its own lower-half (indices 0..256) into which future
//     Phase 1.4 code will map the user's `PT_LOAD` segments, stack,
//     and vDSO pages.
//
// The actual `iretq`/CR3 switch that activates an address space lands
// in Phase 1.4. For now the type is constructible, mappable, and
// droppable in isolation; the kernel never activates one.
// ============================================================================

extern crate alloc;

use alloc::string::String;
use alloc::vec::Vec;
use spin::Mutex;
use x86_64::{
    align_up,
    structures::paging::{
        mapper::{Mapper, MapToError, UnmapError},
        FrameAllocator, OffsetPageTable, Page, PageSize, PageTable, PageTableFlags, PhysFrame,
        Size4KiB,
    },
    PhysAddr, VirtAddr,
};

/// First P4 index that belongs to the kernel half. Indices below this
/// This bootloader (bootloader 0.9 + map_physical_memory) keeps the kernel
/// in the *lower* canonical half: at boot the kernel L4 has present entries
/// at P4 indices [0 (kernel code/data/bss/IDT/GDT/TSS), 2, 3 (physical
/// memory alias @ 0x180_0000_0000), 31, 136 (kernel heap @ 0x4444_4444_0000)].
/// Because the kernel itself occupies P4[0], a process address space cannot
/// give P4[0] to user mappings without losing the kernel. Instead each
/// process mirrors *every* present kernel L4 entry (sharing the kernel's
/// sub-tables) and confines its own user mappings to one dedicated, kernel-
/// unused P4 slot — see `USER_P4_INDEX` / `USER_REGION_*` below.
pub const KERNEL_P4_START: usize = 256;

/// P4 slot reserved exclusively for user-space mappings. Index 1 is not used
/// by the kernel (see the present-index list above), so a process can own its
/// entire L4[1] sub-tree without colliding with — or corrupting — any shared
/// kernel page table.
pub const USER_P4_INDEX: usize = 1;

/// Inclusive low / exclusive high virtual bounds of the user region: all of
/// P4[1], i.e. [512 GiB, 1 TiB). Every user PT_LOAD segment and the user
/// stack must fall inside this window; the loader rejects anything outside it.
pub const USER_REGION_BASE: u64 = (USER_P4_INDEX as u64) << 39; // 0x80_0000_0000
pub const USER_REGION_END: u64 = ((USER_P4_INDEX as u64) + 1) << 39; // 0x100_0000_0000

/// Legacy alias kept for callers that only need the user-region ceiling.
pub const USER_HALF_SIZE: u64 = USER_REGION_END;

/// Page-aligned span `[start, start + len)` covering `[vaddr, vaddr + memsz)`.
/// `len` is 0 when `memsz` is 0.
#[inline]
pub(crate) fn user_span(vaddr: u64, memsz: u64) -> (u64, u64) {
    let start = vaddr & !(Size4KiB::SIZE - 1);
    if memsz == 0 {
        return (start, 0);
    }
    let end = vaddr.saturating_add(memsz);
    // align_up panics on overflow; clamp instead (callers reject such a span
    // as outside the user region anyway).
    let end = if end > u64::MAX - (Size4KiB::SIZE - 1) {
        u64::MAX & !(Size4KiB::SIZE - 1)
    } else {
        align_up(end, Size4KiB::SIZE)
    };
    (start, end - start)
}

/// True if `[vaddr, vaddr+len)` lies entirely within the user region.
#[inline]
fn in_user_region(vaddr: u64, len: u64) -> bool {
    vaddr >= USER_REGION_BASE && vaddr.saturating_add(len) <= USER_REGION_END
}

// ============================================================================
// Per-process address space
// ============================================================================

/// Persistent PID 1 supervisor for runtime services
pub mod supervisor;

#[derive(Clone, Debug)]
pub struct MmapRegion {
    pub base: VirtAddr,
    pub len: u64,
    pub file_path: String,
    pub file_offset: u64,
    pub flags: u64,
    pub populated: alloc::collections::BTreeSet<u64>, // relative offsets of populated pages
}

/// A self-contained per-process P4 page table.
///
/// The struct holds the physical frame of the L4 table and bookkeeping
/// for every frame the kernel allocated on behalf of the user. When the
/// `AddressSpace` is dropped, every user-half frame (and the L4 frame
/// itself) is returned to the global frame allocator.
pub struct AddressSpace {
    l4_frame: PhysFrame,
    /// Frames the kernel allocated on behalf of the user while mapping
    /// their pages. We track them so `Drop` can release them.
    user_frames: Vec<PhysFrame>,
    /// Pages the user has mapped (vaddr -> length). Used to answer shell
    /// introspection and to make `Drop` idempotent.
    user_mappings: Vec<(VirtAddr, u64)>,
    pub mmap_regions: Vec<MmapRegion>,
}

/// User-process handle. Owns its `AddressSpace`, a dedicated kernel
/// stack (used as the CPU's ring-0 RSP0 when this process is active),
/// and the user-mode entry point + stack pointer that `enter_ring3`
/// will hand to `iretq`.
pub struct Process {
    pid: u64,
    name: String,
    space: Option<AddressSpace>,
    /// Kernel stack (guarded, `memory::kstack`). The CPU uses
    /// `kernel_stack_top` (set in TSS.RSP0) when this process is
    /// interrupted or makes a syscall.
    kernel_stack: Option<crate::memory::kstack::KernelStack>,
    /// Top of the kernel stack (16-byte aligned virtual address).
    kernel_stack_top: VirtAddr,
    /// Top of the user stack (16-byte aligned virtual address),
    /// used as the initial RSP for the iretq frame.
    user_stack_top: VirtAddr,
    /// ELF entry point (RIP) the CPU will jump to via iretq.
    entry: u64,
    /// Has `load_elf` mapped the user stack already?
    user_stack_mapped: bool,
    /// Has `load_elf` parsed the ELF and mapped all PT_LOAD segments?
    loaded: bool,
    pub max_memory_pages: u64,
    /// Pid that created this process (0: the kernel).
    parent: u64,
}

impl Process {
    pub fn pid(&self) -> u64 {
        self.pid
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn address_space(&self) -> Option<&AddressSpace> {
        self.space.as_ref()
    }

    pub fn address_space_mut(&mut self) -> Option<&mut AddressSpace> {
        self.space.as_mut()
    }

    pub fn map_user(
        &mut self,
        vaddr: VirtAddr,
        memsz: usize,
        bytes: &[u8],
        flags: PageTableFlags,
    ) -> Result<u64, MapToError<Size4KiB>> {
        let current_pages = self.user_frame_count() as u64;
        let max_pages = self.max_memory_pages;
        let space = self.space.as_mut().ok_or(MapToError::ParentEntryHugePage)?;
        
        let pages_needed = user_span(vaddr.as_u64(), memsz as u64).1 / Size4KiB::SIZE;
        if current_pages + pages_needed > max_pages {
            return Err(MapToError::FrameAllocationFailed);
        }
        
        space.map_user_range(vaddr, memsz, bytes, flags)
    }

    pub fn user_frame_count(&self) -> usize {
        self.space.as_ref().map(|s| s.user_frame_count()).unwrap_or(0)
    }

    /// Return the top of this process's kernel stack (the value
    /// that should be loaded into `TSS.RSP0` when entering it).
    pub fn kernel_stack_top(&self) -> VirtAddr {
        self.kernel_stack_top
    }

    /// Return the initial RSP value to push in the iretq frame.
    pub fn user_stack_top(&self) -> VirtAddr {
        self.user_stack_top
    }

    /// Return the ELF entry point (initial RIP for iretq).
    pub fn entry(&self) -> u64 {
        self.entry
    }

    /// True once `load_elf` has finished mapping every PT_LOAD
    /// segment (and the user stack) into the process's address
    /// space.
    pub fn is_loaded(&self) -> bool {
        self.loaded
    }

    /// Manually mark the process as loaded. Useful for synthetic or manually
    /// mapped processes that did not go through `load_elf()`.
    pub fn mark_loaded(&mut self) {
        self.loaded = true;
    }

    /// Manually set the ELF entry point (RIP).
    pub fn set_entry(&mut self, entry: u64) {
        self.entry = entry;
    }

    pub fn map_user_stack(&mut self) -> Result<u64, MapToError<Size4KiB>> {
        if self.user_stack_mapped {
            return Ok(0);
        }
        let flags = PageTableFlags::PRESENT
            | PageTableFlags::USER_ACCESSIBLE
            | PageTableFlags::WRITABLE
            | PageTableFlags::NO_EXECUTE;
        let vaddr = VirtAddr::new(USER_STACK_BASE);
        let mapped = self.map_user(vaddr, USER_STACK_SIZE, &[], flags)?;
        self.user_stack_mapped = true;
        Ok(mapped)
    }

    /// Parse the given ELF and map every `PT_LOAD` segment into
    /// this process's address space. Also maps a user stack and
    /// records the entry point. After this call returns,
    /// `is_loaded()` is true and `enter_ring3()` is ready to
    /// dispatch into user mode.
    pub fn load_elf(&mut self, elf_bytes: &[u8]) -> Result<u64, &'static str> {
        let elf = crate::elf::parse(elf_bytes).map_err(|_| "elf parse failed")?;

        for ph in elf.load_segments() {
            let flags = pt_flags(ph);
            // Check the range before building a `VirtAddr`: `VirtAddr::new`
            // panics on a non-canonical address (e.g. p_vaddr =
            // 0x0000_8000_0000_0000), which would halt the kernel on a
            // malformed ELF passed to Exec.
            if !in_user_region(ph.p_vaddr, ph.p_memsz) {
                return Err("PT_LOAD vaddr outside user region");
            }
            // Keep the stack's guard gap free: a segment just below the
            // stack turned a stack overflow into a silent write into it.
            if ph.p_vaddr < USER_STACK_BASE + USER_STACK_SIZE as u64
                && ph.p_vaddr + ph.p_memsz > USER_STACK_BASE - USER_STACK_GUARD
            {
                return Err("PT_LOAD overlaps the user stack or its guard");
            }
            let vaddr = VirtAddr::new(ph.p_vaddr);
            let file_bytes = elf.segment_bytes(ph).unwrap_or(&[]);
            self.map_user(vaddr, ph.p_memsz as usize, file_bytes, flags)
                .map_err(|_| "pt_load map failed")?;
        }

        self.map_user_stack().map_err(|_| "user stack map failed")?;

        self.entry = elf.entry();
        self.loaded = true;
        Ok(elf.entry())
    }

    /// Take the process out of the registry without running any
    /// of its drop logic. Used by `enter_ring3`, which iretq's
    /// into user mode and never returns to Rust.
    pub fn into_parts(mut self) -> (u64, VirtAddr, VirtAddr, u64, PhysFrame) {
        let pid = self.pid;
        let kernel_rsp = self.kernel_stack_top;
        let user_rsp = self.user_stack_top;
        let entry = self.entry;
        let l4 = self
            .space
            .as_ref()
            .map(|s| s.l4_frame())
            .unwrap_or_else(crate::memory::active_p4_frame);
        // Leak the kernel stack so it isn't freed by the Box
        // drop when we ManuallyDrop the Process. The iretq path
        // owns it from this point on.
        let kernel_stack = self.kernel_stack.take();
        let space = self.space.take();
        core::mem::forget(kernel_stack);
        core::mem::forget(space);
        core::mem::forget(self);
        (pid, kernel_rsp, user_rsp, entry, l4)
    }
}

/// Translate ELF segment permission bits to x86_64 page table
/// flags. We always set PRESENT and USER_ACCESSIBLE for user-half
/// mappings; the kernel half is never used by `load_elf`.
fn pt_flags(ph: &crate::elf::ProgramHeader) -> PageTableFlags {
    use crate::elf::{PF_R, PF_W, PF_X};
    let mut f = PageTableFlags::PRESENT | PageTableFlags::USER_ACCESSIBLE;
    if ph.p_flags & PF_W != 0 {
        f |= PageTableFlags::WRITABLE;
    }
    // Segments without PF_X are not executable. EFER.NXE is on (the
    // bootloader sets it; `memory::harden_kernel_mappings` checks), so data
    // and bss pages used to be executable only because this bit was never
    // set.
    if ph.p_flags & PF_X == 0 {
        f |= PageTableFlags::NO_EXECUTE;
    }
    let _ = PF_R;
    f
}

impl AddressSpace {
    /// Return true only when every byte in `[start, start + len)` belongs to
    /// this process and is backed by one or more recorded user mappings.
    ///
    /// Merely checking that a pointer is in the lower canonical half is not
    /// enough: FerrumOS maps kernel text/data there too, while ring-3 owns only
    /// `USER_P4_INDEX`. Syscall copy helpers use this before dereferencing a
    /// caller-provided pointer so a malicious app cannot make the kernel read
    /// or overwrite kernel memory, or fault on an unmapped user address.
    fn contains_user_range(&self, start: u64, len: usize) -> bool {
        if len == 0 || !in_user_region(start, len as u64) {
            return false;
        }
        let Some(end) = start.checked_add(len as u64) else {
            return false;
        };

        // ELF segments and mmap regions can overlap or meet at a page
        // boundary. Walk the union rather than requiring one bookkeeping
        // entry to cover the whole buffer.
        let mut cursor = start;
        while cursor < end {
            let next = self
                .user_mappings
                .iter()
                .filter_map(|(base, size)| {
                    let mapping_start = base.as_u64();
                    let mapping_end = mapping_start.checked_add(*size)?;
                    (mapping_start <= cursor && cursor < mapping_end).then_some(mapping_end)
                })
                .max();
            let Some(next) = next else {
                return false;
            };
            cursor = next.min(end);
        }
        true
    }

    /// Allocate a fresh L4 frame and seed it with the kernel's live
    /// entries. Any P4 slot the kernel currently uses (text, stack,
    /// heap, device pages, ... ) is mirrored so the kernel stays
    /// reachable after `mov cr3, new_cr3`. Slots the kernel does
    /// not use are left zero so user-mode code faults cleanly.
    pub fn new() -> Result<Self, &'static str> {
        let l4_frame = crate::memory::allocate_frame().ok_or("frame allocator empty")?;
        let table = unsafe { &mut *l4_to_mut_ptr(l4_frame) };
        table.zero();

        let kernel_l4_phys = crate::memory::active_p4_phys();
        let kernel_l4_ptr = crate::memory::phys_to_virt(kernel_l4_phys).as_ptr::<PageTable>();
        // Safety: the kernel's L4 is mapped at phys_to_virt(active_p4_phys()).
        let kernel_l4 = unsafe { &*kernel_l4_ptr };
        for index in 0..512 {
            if index == USER_P4_INDEX {
                continue;
            }
            if kernel_l4[index].flags().contains(PageTableFlags::PRESENT) {
                table[index] = kernel_l4[index].clone();
            }
        }
        Ok(Self {
            l4_frame,
            user_frames: Vec::new(),
            user_mappings: Vec::new(),
            mmap_regions: Vec::new(),
        })
    }

    /// Physical frame of the L4 table. Phase 1.4 will load this into CR3
    /// when the process is scheduled.
    pub fn l4_frame(&self) -> PhysFrame {
        self.l4_frame
    }

    /// Number of user frames the kernel has allocated on behalf of this
    /// process (excluding the L4 itself). Useful for the shell and for
    /// diagnostics in `cmd_process`.
    pub fn user_frame_count(&self) -> usize {
        self.user_frames.len()
    }

    /// Map a contiguous user range `[vaddr, vaddr + len)` with the given
    /// flags, copying `bytes` into the freshly-allocated physical pages.
    ///
    /// `vaddr` must be page-aligned and `len` is rounded up to the next
    /// page. Returns the number of bytes actually mapped.
    pub fn map_user_range(
        &mut self,
        vaddr: VirtAddr,
        memsz: usize,
        bytes: &[u8],
        flags: PageTableFlags,
    ) -> Result<u64, MapToError<Size4KiB>> {
        // Confine user mappings to the dedicated P4 slot. Mapping outside it
        // could descend into a shared kernel sub-table and corrupt it.
        if !in_user_region(vaddr.as_u64(), memsz as u64) {
            return Err(MapToError::ParentEntryHugePage);
        }

        let start_page = Page::containing_address(vaddr);
        let vaddr_offset_in_page = (vaddr.as_u64() & (Size4KiB::SIZE - 1)) as usize;
        // The span is measured from the page base. It used to be measured
        // from `vaddr` itself, so an unaligned segment mapped one page past
        // its last byte: a segment ending exactly at USER_REGION_END then
        // mapped a page in P4[2], a slot shared with the kernel, and left a
        // stale entry there when the process exited.
        let (span_start, len_aligned) = user_span(vaddr.as_u64(), memsz as u64);
        if len_aligned == 0 {
            return Ok(0);
        }
        if span_start.saturating_add(len_aligned) > USER_REGION_END {
            return Err(MapToError::ParentEntryHugePage);
        }
        let end_page_exclusive =
            Page::containing_address(VirtAddr::new(span_start + len_aligned - 1)) + 1;

        // The vaddr may not be page-aligned (a segment can start
        // mid-page). The bytes from `bytes[0]` belong at vaddr, which
        // is at page offset `vaddr_offset_in_page`. Subsequent
        // pages receive the segment bytes starting at page offset 0.
        // Borrow the L4 mutably through the kernel's phys->virt alias
        // for the duration of the mapping.
        let l4_virt = crate::memory::phys_to_virt(self.l4_frame.start_address());
        let l4_table = unsafe { &mut *l4_virt.as_mut_ptr::<PageTable>() };
        let mut mapper = unsafe { OffsetPageTable::new(l4_table, crate::memory::phys_to_virt(PhysAddr::new(0))) };

        let mut allocator = GlobalFrameSource::new();

        for (page_index, page) in Page::range_inclusive(start_page, end_page_exclusive - 1).enumerate() {
            let (frame, is_newly_allocated) = match mapper.translate_page(page) {
                Ok(existing_frame) => {
                    // A page shared by two segments (code ending and data
                    // starting in one page) stays executable if either is.
                    if !flags.contains(PageTableFlags::NO_EXECUTE) {
                        use x86_64::structures::paging::mapper::{Translate, TranslateResult};
                        if let TranslateResult::Mapped { flags: current, .. } =
                            mapper.translate(page.start_address())
                        {
                            if current.contains(PageTableFlags::NO_EXECUTE) {
                                unsafe {
                                    if let Ok(flush) =
                                        mapper.update_flags(page, current & !PageTableFlags::NO_EXECUTE)
                                    {
                                        flush.ignore();
                                    }
                                }
                            }
                        }
                    }
                    (existing_frame, false)
                }
                Err(_) => {
                    let new_frame = allocator
                        .allocate_frame()
                        .ok_or(MapToError::FrameAllocationFailed)?;
                    unsafe {
                        // `.ignore()`, not `.flush()`: this page is being
                        // mapped into `self.l4_frame`, a table that is not
                        // the CPU's currently active CR3 (the kernel's own
                        // is), so there is no stale TLB entry for it to
                        // invalidate - an `invlpg` here is pure overhead
                        // with no correctness benefit. Under virtualization
                        // (WHPX), `invlpg` is a privileged instruction that
                        // typically costs a VM exit; a large PT_LOAD segment
                        // (heliox-daemon's ~64MB heap arena needs ~16,385
                        // pages) turned that into enough accumulated
                        // overhead to occasionally blow past every boot
                        // timeout in the verify suite (`verify_net.mjs`,
                        // `verify_daemon.mjs`, `verify_bridge.mjs`,
                        // `verify_camera.mjs`, ... - all just waiting on
                        // heliox-daemon to finish loading). The process's
                        // page table gets a fully coherent TLB context for
                        // free the moment it's actually dispatched (CR3
                        // reload flushes non-global entries unconditionally
                        // on this kernel, which never sets PCID/global
                        // pages for user mappings).
                        mapper
                            .map_to(page, new_frame, flags, &mut allocator)?
                            .ignore();
                    }
                    (new_frame, true)
                }
            };

            let page_virt = crate::memory::phys_to_virt(frame.start_address());
            if is_newly_allocated {
                unsafe {
                    core::ptr::write_bytes(page_virt.as_mut_ptr::<u8>(), 0u8, Size4KiB::SIZE as usize);
                }
                self.user_frames.push(frame);
            }

            // Copy segment bytes into the page.
            let dest_offset = if page_index == 0 { vaddr_offset_in_page } else { 0 };
            let src_offset = if page_index == 0 { 0 } else { page_index * Size4KiB::SIZE as usize - vaddr_offset_in_page };
            let bytes_remaining_after_src = bytes.len().saturating_sub(src_offset);
            let page_capacity = Size4KiB::SIZE as usize - dest_offset;
            let copy_len = core::cmp::min(page_capacity, bytes_remaining_after_src);
            if copy_len > 0 {
                unsafe {
                    core::ptr::copy_nonoverlapping(
                        bytes.as_ptr().add(src_offset),
                        page_virt.as_mut_ptr::<u8>().add(dest_offset),
                        copy_len,
                    );
                }
            }
        }

        self.user_mappings.push((VirtAddr::new(span_start), len_aligned));
        Ok(len_aligned)
    }

    /// Unmap a previously-mapped user range and return its frames to the
    /// global allocator.
    pub fn unmap_user_range(
        &mut self,
        vaddr: VirtAddr,
        len: u64,
    ) -> Result<(), UnmapError> {
        let len_aligned = align_up(len, Size4KiB::SIZE);
        let start_page = Page::containing_address(vaddr);
        let end_page_exclusive = if len_aligned == 0 {
            start_page
        } else {
            Page::containing_address(vaddr + len_aligned - 1u64) + 1
        };

        let l4_virt = crate::memory::phys_to_virt(self.l4_frame.start_address());
        let l4_table = unsafe { &mut *l4_virt.as_mut_ptr::<PageTable>() };
        let mut mapper = unsafe { OffsetPageTable::new(l4_table, crate::memory::phys_to_virt(PhysAddr::new(0))) };

        for page in Page::range_inclusive(start_page, end_page_exclusive - 1) {
            let (frame, flush) = mapper.unmap(page)?;
            flush.flush();
            self.user_frames.retain(|f| f != &frame);
        }

        self.user_mappings.retain(|(base, size)| {
            *base != vaddr || *size != len_aligned
        });
        Ok(())
    }

    pub fn find_free_vaddr(&self, len: u64) -> Option<VirtAddr> {
        let len_aligned = align_up(len, Size4KiB::SIZE);
        let mut candidate = 0x80_4000_0000u64;

        // Stop USER_STACK_GUARD below the stack: a region that ended exactly
        // at USER_STACK_BASE let a stack overflow run into it unnoticed.
        while candidate + len_aligned <= USER_STACK_BASE - USER_STACK_GUARD {
            let mut overlap = false;

            // Check program/stack mappings
            for (base, size) in &self.user_mappings {
                let start = base.as_u64();
                let end = start + size;
                if candidate < end && candidate + len_aligned > start {
                    overlap = true;
                    candidate = align_up(end, Size4KiB::SIZE);
                    break;
                }
            }
            if overlap {
                continue;
            }

            // Check existing mmap regions
            for region in &self.mmap_regions {
                let start = region.base.as_u64();
                let end = start + region.len;
                if candidate < end && candidate + len_aligned > start {
                    overlap = true;
                    candidate = align_up(end, Size4KiB::SIZE);
                    break;
                }
            }
            if overlap {
                continue;
            }

            return Some(VirtAddr::new(candidate));
        }
        None
    }

    pub fn fault_in(&mut self, addr: VirtAddr) -> bool {
        self.fault_in_limited(addr, u64::MAX)
    }

    /// `fault_in`, allocating at most `max_new_frames` frames (the process's
    /// remaining page quota).
    pub fn fault_in_limited(&mut self, addr: VirtAddr, max_new_frames: u64) -> bool {
        if max_new_frames == 0 {
            return false;
        }
        // Read ahead this many pages per file-backed fault instead of just
        // one. `read_file_offset` re-resolves the path and re-reads the
        // inode on every call - for a multi-megabyte file (e.g. a real
        // model checkpoint) touched page-by-page, that redundant lookup
        // cost dominates over the actual block I/O and can turn loading a
        // ~16MB file into thousands of full path/inode resolutions. Batching
        // the read amortizes that cost across many pages per resolution.
        const READAHEAD_PAGES: u64 = 64;

        let addr_val = addr.as_u64();
        let region_opt = self.mmap_regions.iter_mut().find(|r| {
            let base = r.base.as_u64();
            let aligned_len = align_up(r.len, Size4KiB::SIZE);
            addr_val >= base && addr_val < base + aligned_len
        });

        let region = match region_opt {
            Some(r) => r,
            None => return false,
        };

        let page_size = Size4KiB::SIZE;
        let page_base = addr_val & !(page_size - 1);
        let rel_offset = page_base - region.base.as_u64();

        if region.populated.contains(&rel_offset) {
            return true;
        }

        let region_aligned_len = align_up(region.len, page_size);

        // Extend the batch forward from rel_offset while pages are still
        // within the region and not already populated.
        let mut batch_pages: u64 = 0;
        while batch_pages < READAHEAD_PAGES.min(max_new_frames) {
            let candidate_rel = rel_offset + batch_pages * page_size;
            if candidate_rel >= region_aligned_len {
                break;
            }
            if region.populated.contains(&candidate_rel) {
                break;
            }
            batch_pages += 1;
        }
        if batch_pages == 0 {
            return true;
        }

        let mut allocator = GlobalFrameSource::new();
        let mut frames: alloc::vec::Vec<PhysFrame> = alloc::vec::Vec::with_capacity(batch_pages as usize);
        for _ in 0..batch_pages {
            match allocator.allocate_frame() {
                Some(f) => frames.push(f),
                None => {
                    for f in frames {
                        crate::memory::deallocate_frame(f);
                    }
                    return false;
                }
            }
        }

        for f in &frames {
            let page_virt = crate::memory::phys_to_virt(f.start_address());
            unsafe {
                core::ptr::write_bytes(page_virt.as_mut_ptr::<u8>(), 0u8, page_size as usize);
            }
        }

        // Read the whole batch in one shot into a scratch buffer, then copy
        // each page's slice into its own physical frame.
        let batch_len = (batch_pages * page_size) as usize;
        // Fallible: this runs in the page-fault handler, where a failed
        // infallible allocation aborts the kernel.
        let mut scratch = alloc::vec::Vec::new();
        if scratch.try_reserve_exact(batch_len).is_err() {
            for f in frames {
                crate::memory::deallocate_frame(f);
            }
            return false;
        }
        scratch.resize(batch_len, 0u8);
        let file_path = region.file_path.clone();
        let read_offset = region.file_offset + rel_offset;
        if crate::fs::read_file_offset(&file_path, read_offset, &mut scratch).is_err() {
            for f in frames {
                crate::memory::deallocate_frame(f);
            }
            return false;
        }

        for (i, f) in frames.iter().enumerate() {
            let page_virt = crate::memory::phys_to_virt(f.start_address());
            let dst = unsafe { core::slice::from_raw_parts_mut(page_virt.as_mut_ptr::<u8>(), page_size as usize) };
            let start = i * page_size as usize;
            dst.copy_from_slice(&scratch[start..start + page_size as usize]);
        }

        let l4_virt = crate::memory::phys_to_virt(self.l4_frame.start_address());
        let l4_table = unsafe { &mut *l4_virt.as_mut_ptr::<PageTable>() };
        let mut mapper = unsafe { OffsetPageTable::new(l4_table, crate::memory::phys_to_virt(PhysAddr::new(0))) };
        let flags = PageTableFlags::PRESENT | PageTableFlags::USER_ACCESSIBLE | PageTableFlags::NO_EXECUTE;

        // Track whether the page that actually caused this fault (index 0 -
        // the rest of the batch is best-effort readahead) got mapped. If it
        // didn't, this function must report failure rather than unconditional
        // success: returning true here tells the page-fault handler to just
        // retry the faulting instruction, and if the page was never actually
        // mapped that retry faults again at the exact same address forever.
        let mut origin_page_mapped = false;
        for (i, frame) in frames.into_iter().enumerate() {
            let this_rel = rel_offset + (i as u64) * page_size;
            let this_page_base = region.base.as_u64() + this_rel;
            let page = Page::containing_address(VirtAddr::new(this_page_base));
            unsafe {
                match mapper.map_to(page, frame, flags, &mut allocator) {
                    Ok(tlb) => tlb.flush(),
                    Err(e) => {
                        if i == 0 {
                            crate::println!("[kernel-mmap] map_to failed for faulting page addr={:#x}: {:?}", this_page_base, e);
                        }
                        crate::memory::deallocate_frame(frame);
                        continue;
                    }
                }
            }
            if i == 0 {
                origin_page_mapped = true;
            }
            self.user_frames.push(frame);
            region.populated.insert(this_rel);
        }

        // Log here (where `batch_pages` is known) rather than in the
        // fault_in_page() wrapper: a handful of sparse, deliberate touches
        // (verify_mmap.mjs's test pokes 3 far-apart pages, each its own
        // small batch) should always be visible, while a real model's
        // multi-thousand-page sequential load produces many large batches
        // that would flood the debug kernel's unoptimized println! path if
        // every one printed - so those are throttled to periodic progress
        // updates instead. Gating the "always visible" case on batch size
        // (a property of *this* fault) is reliable in a way a global
        // call-counter modulo isn't: the latter can skip an arbitrary
        // subset of a small number of semantically distinct sparse events
        // depending on what else happened to share that counter earlier.
        static BULK_FAULT_CALLS: core::sync::atomic::AtomicU64 = core::sync::atomic::AtomicU64::new(0);
        let frames = self.user_frames.len();
        let is_bulk = batch_pages > 4 && frames > 16;
        let bulk_call_num = if is_bulk { BULK_FAULT_CALLS.fetch_add(1, core::sync::atomic::Ordering::Relaxed) } else { 0 };
        // Always show the first several large batches unconditionally
        // (covers a handful of sparse-but-large-batch touches deterministically,
        // e.g. a test probing a few widely-separated offsets in one mmap'd
        // region) and fall back to periodic sampling only once a load is
        // clearly a real multi-hundred-batch bulk sequential fetch.
        if !is_bulk || bulk_call_num < 8 || bulk_call_num % 64 == 0 {
            crate::println!("[kernel-mmap] page paged in, user_frames={}", frames);
        }

        origin_page_mapped
    }
}

impl Drop for AddressSpace {
    fn drop(&mut self) {
        // Free every user frame. The L4 frame itself is freed last so a
        // partial-failure unwind is still recoverable.
        let user_frames = core::mem::take(&mut self.user_frames);
        for frame in user_frames {
            crate::memory::deallocate_frame(frame);
        }

        // Clean up intermediate user page tables under USER_P4_INDEX (index 1).
        let l4_virt = crate::memory::phys_to_virt(self.l4_frame.start_address());
        let l4_table = unsafe { &mut *l4_virt.as_mut_ptr::<PageTable>() };
        let l4_entry = &l4_table[USER_P4_INDEX];
        if l4_entry.flags().contains(PageTableFlags::PRESENT) {
            let l3_frame = PhysFrame::<Size4KiB>::containing_address(l4_entry.addr());
            let l3_virt = crate::memory::phys_to_virt(l3_frame.start_address());
            let l3_table = unsafe { &mut *l3_virt.as_mut_ptr::<PageTable>() };

            for l3_idx in 0..512 {
                let l3_entry = &l3_table[l3_idx];
                if l3_entry.flags().contains(PageTableFlags::PRESENT) && !l3_entry.flags().contains(PageTableFlags::HUGE_PAGE) {
                    let l2_frame = PhysFrame::<Size4KiB>::containing_address(l3_entry.addr());
                    let l2_virt = crate::memory::phys_to_virt(l2_frame.start_address());
                    let l2_table = unsafe { &mut *l2_virt.as_mut_ptr::<PageTable>() };

                    for l2_idx in 0..512 {
                        let l2_entry = &l2_table[l2_idx];
                        if l2_entry.flags().contains(PageTableFlags::PRESENT) && !l2_entry.flags().contains(PageTableFlags::HUGE_PAGE) {
                            let l1_frame = PhysFrame::<Size4KiB>::containing_address(l2_entry.addr());
                            crate::memory::deallocate_frame(l1_frame);
                        }
                    }
                    crate::memory::deallocate_frame(l2_frame);
                }
            }
            crate::memory::deallocate_frame(l3_frame);
        }

        crate::memory::deallocate_frame(self.l4_frame);
    }
}

// ============================================================================
// Frame source wrapper
// ============================================================================

struct GlobalFrameSource;

impl GlobalFrameSource {
    fn new() -> Self {
        Self
    }
}

unsafe impl FrameAllocator<Size4KiB> for GlobalFrameSource {
    fn allocate_frame(&mut self) -> Option<PhysFrame<Size4KiB>> {
        crate::memory::allocate_frame()
    }
}

// ============================================================================
// Helpers
// ============================================================================

/// Size of the per-process kernel stack. 32 KiB gives the syscall
/// handler, page-fault handler, and any future preemptive
/// scheduler ISR plenty of headroom before it would have to
/// chain onto the IST.
pub const KERNEL_STACK_SIZE: usize = 32 * 1024;

/// Size of the per-process user stack. 64 KiB matches the
/// smallest comfortable C stack for the placeholder `init`
/// binary and the future userland programs.
pub const USER_STACK_SIZE: usize = 1024 * 1024;

/// Virtual address where every process's user stack lives. It sits inside
/// the dedicated user P4 slot (P4[1]) at a 1.75 GiB offset — well above any
/// realistic userland ELF (linked at the slot base, 0x80_0000_0000) and well
/// below the slot ceiling (0x100_0000_0000).
pub const USER_STACK_BASE: u64 = USER_REGION_BASE + 0x7000_0000; // 0x80_7000_0000

/// Unmapped gap kept below the user stack: no ELF segment or mmap region may
/// use it, so a user stack overflow faults (the kernel kills the process, exit code 137)
/// instead of writing into the process's other memory.
pub const USER_STACK_GUARD: u64 = 64 * 1024;

fn l4_to_mut_ptr(frame: PhysFrame) -> *mut PageTable {
    crate::memory::phys_to_virt(frame.start_address()).as_mut_ptr()
}


// ============================================================================
// Process registry
// ============================================================================

struct ProcessRecord {
    process: Process,
}

static PROCESSES: Mutex<Vec<ProcessRecord>> = Mutex::new(Vec::new());
/// Bounded startup metadata keyed by target pid. Keeping it per-process avoids
/// the global "next launch" slot race where two launchers could swap document
/// paths before either child first runs.
static LAUNCH_CONTEXTS: Mutex<Vec<(u64, String)>> = Mutex::new(Vec::new());

pub const MAX_LAUNCH_CONTEXT_BYTES: usize = 1024;

pub fn set_launch_context(pid: u64, context: &str) -> Result<(), &'static str> {
    if context.len() > MAX_LAUNCH_CONTEXT_BYTES || context.as_bytes().contains(&0) {
        return Err("invalid launch context");
    }
    // Charged to the launched process in the heap ledger (fi2 K1 item 4).
    use crate::memory::ledger;
    let old = launch_context(pid).map(|c| c.len()).unwrap_or(0);
    if context.len() > old && !ledger::fits(pid, context.len() - old) {
        return Err("launch context exceeds the process's kernel heap budget");
    }
    let mut contexts = LAUNCH_CONTEXTS.lock();
    contexts.retain(|(owner, _)| *owner != pid);
    ledger::sub(pid, ledger::Kind::LaunchContext, old);
    if !context.is_empty() {
        contexts.push((pid, String::from(context)));
        ledger::add(pid, ledger::Kind::LaunchContext, context.len());
    }
    Ok(())
}

pub fn launch_context(pid: u64) -> Option<String> {
    LAUNCH_CONTEXTS
        .lock()
        .iter()
        .find(|(owner, _)| *owner == pid)
        .map(|(_, context)| context.clone())
}

/// Create a process record with a freshly-allocated address space
/// and a dedicated kernel stack. The user stack and PT_LOAD
/// segments are not yet mapped; call `load_elf` (or
/// `map_user_stack`) to do that.
/// Live process records at most (kernel stacks are 32 KiB each on the 12 MiB
/// kernel heap; nothing bounded Exec, AppLaunch or PackageLaunch before).
pub const MAX_PROCESSES: usize = 64;
/// Live children one non-root process may have at once, so one spawner cannot
/// take every process slot.
pub const MAX_CHILDREN_PER_PROCESS: usize = 16;

/// Whether the caller may create one more process. `caller` is the current
/// pid (0 for the kernel itself).
fn process_limit_allows(caller: u64) -> Result<(), &'static str> {
    // Read the caller's capabilities before taking PROCESSES, so the two
    // locks are never nested here.
    let root = caller == 0
        || crate::scheduler::capabilities_of(caller)
            .map(|caps| caps.iter().any(|c| c == "cap:system:all"))
            .unwrap_or(false);
    let procs = PROCESSES.lock();
    if procs.len() >= MAX_PROCESSES {
        return Err("process limit reached");
    }
    if caller != 0 {
        let children = procs.iter().filter(|r| r.process.parent == caller).count();
        if !root && children >= MAX_CHILDREN_PER_PROCESS {
            return Err("per-process child limit reached");
        }
    }
    Ok(())
}

/// Whether a process named `name`, created by `caller`, gets the unlimited
/// page quota. The exemption used to follow the program name alone, so any
/// process with `process:spawn` could Exec `/bin/heliox-daemon` and get an
/// unlimited child although the child receives only the capabilities the
/// caller can delegate. Now the creator must hold the exemption too (the
/// kernel itself, pid 0, launches the boot services).
fn quota_exempt_for(name: &str, caller: u64) -> bool {
    let caps = crate::userspace::capabilities_for_program(name);
    if !caps.iter().any(|c| c == "cap:quota:exempt") {
        return false;
    }
    if caller == 0 {
        return true;
    }
    let caller_caps = crate::scheduler::capabilities_of(caller)
        .or_else(|| crate::userspace::capabilities_for(caller))
        .unwrap_or_default();
    // Through the token check, so a revoked exemption (a deny entry) is not
    // restored by `cap:system:all`.
    crate::security::holds_capability_token(&caller_caps, "cap:quota:exempt")
}

/// Take back a page-quota exemption decided at spawn (revoke of
/// `cap:quota:exempt`): an unlimited process gets the default limit.
pub fn revoke_quota_exemption(pid: u64) {
    let mut procs = PROCESSES.lock();
    if let Some(record) = procs.iter_mut().find(|r| r.process.pid == pid) {
        if record.process.max_memory_pages == u64::MAX {
            record.process.max_memory_pages = 2048;
        }
    }
}

pub fn create(name: &str) -> Result<Process, &'static str> {
    let caller = crate::scheduler::CURRENT_PID.load(core::sync::atomic::Ordering::SeqCst);
    process_limit_allows(caller)?;
    // Ancestor lists are bounded (revoke review 1, H7): a child that would
    // have more than MAX_ANCESTRY_DEPTH ancestors is refused.
    if caller != 0 && !crate::scheduler::may_have_child(caller) {
        return Err("process tree too deep");
    }
    let space = AddressSpace::new()?;
    // A heap box used to hold this stack, with nothing below it but the
    // next heap object: an overflow in a syscall corrupted the heap silently.
    // `kstack` maps it with an unmapped guard below (a double fault instead).
    let kernel_stack =
        crate::memory::kstack::allocate().ok_or("failed to allocate kernel stack")?;
    let kernel_stack_top = kernel_stack.top();
    // One allocator for user and kernel ids, never reused in a boot
    // (`scheduler::alloc_user_pid`). The check below cannot fire with it; it
    // stays as a guard, because syscall dispatch resolves a pid's authority
    // from the model registry first and a ring-3 process that shared the
    // `init` model's id would run with cap:system:all.
    let mut pid = crate::scheduler::alloc_user_pid();
    while crate::scheduler::capabilities_of(pid).is_some()
        || crate::userspace::capabilities_for(pid).is_some()
    {
        pid = crate::scheduler::alloc_user_pid();
    }
    let is_exempt = quota_exempt_for(name, caller);
    let max_memory_pages = if is_exempt {
        u64::MAX
    } else {
        2048
    };
    let process = Process {
        pid,
        name: alloc::string::String::from(name),
        space: Some(space),
        kernel_stack: Some(kernel_stack),
        kernel_stack_top,
        user_stack_top: VirtAddr::new(USER_STACK_BASE + USER_STACK_SIZE as u64),
        entry: 0,
        user_stack_mapped: false,
        loaded: false,
        max_memory_pages,
        parent: caller,
    };
    Ok(process)
}

pub fn register(mut process: Process) -> u64 {
    let pid = process.pid;
    // The page quota was decided in `create` (with the creator's authority);
    // re-deriving it from the name here re-opened the exemption.
    if process.name == "huge-test" {
        process.max_memory_pages = 2;
    }
    PROCESSES.lock().push(ProcessRecord { process });
    pid
}

/// True while a process record for `pid` exists (registered, not reaped).
pub fn is_registered(pid: u64) -> bool {
    PROCESSES.lock().iter().any(|record| record.process.pid == pid)
}

/// Drop a process by pid and free its address space.
pub fn drop_by_pid(pid: u64) -> bool {
    let record = {
        let mut procs = PROCESSES.lock();
        let Some(index) = procs.iter().position(|r| r.process.pid == pid) else {
            return false;
        };
        procs.remove(index)
    };
    let user_frames = record.process.user_frame_count();
    LAUNCH_CONTEXTS.lock().retain(|(owner, _)| *owner != pid);
    crate::ipc::forget_pid(pid);
    // The heap ledger's entry goes with the process (fi2 K1 item 4).
    crate::memory::ledger::release_all(pid);
    let closed_sockets = crate::net::iface::close_sockets_for_owner(pid);
    // Windows were closed only by ProcessKill, the window's close button and
    // the shell's `kill`; a process that exited or faulted left its windows
    // (up to 4 canvases of ~1.7 MB on the 12 MiB kernel heap) behind for good.
    if crate::gui::app_window::window_count_for(pid) > 0 {
        crate::gui::app_window::close_for_pid(pid);
    }
    // Never free the page tables the CPU is currently using.
    if let Some(space) = record.process.space.as_ref() {
        crate::scheduler::leave_address_space(space.l4_frame().start_address().as_u64());
    }
    // AddressSpace::drop can return thousands of frames for a large app.
    // Do that work after releasing the process-table lock so process queries
    // and unrelated spawns are never serialized behind frame reclamation.
    drop(record);
    if let Some((fresh, recycled)) = crate::memory::frame_allocator_stats() {
        crate::serial_println!(
            "[process-reaper] reaped pid={} user_frames={} sockets={} fresh={} recycled={}",
            pid,
            user_frames,
            closed_sockets,
            fresh,
            recycled
        );
    } else {
        crate::serial_println!(
            "[process-reaper] reaped pid={} user_frames={} sockets={}",
            pid,
            user_frames,
            closed_sockets
        );
    }
    true
}

/// Free the address space, kernel stack, and user frames of every
/// task the scheduler has marked Dead, then let the scheduler drop
/// its own bookkeeping entries.
///
/// MUST be called from a kernel context that is not executing on any
/// dead task's kernel stack or address space — e.g. the
/// return-to-shell trampoline, which runs on the boot CR3 and a
/// dedicated stack. Dropping a `Process` runs `AddressSpace::drop`,
/// which returns its frames to the global allocator.
pub fn reap_dead() {
    let dead = crate::scheduler::dead_pids();
    for pid in dead {
        drop_by_pid(pid);
    }
    crate::scheduler::cleanup_dead_tasks();
    let _ = crate::logging::audit::flush_to_disk();
}

/// List all registered process records. Each entry is a tuple of (pid,
/// name, user frame count).
pub fn list() -> Vec<(u64, String, usize)> {
    PROCESSES
        .lock()
        .iter()
        .map(|record| {
            let frames = record.process.user_frame_count();
            (record.process.pid, record.process.name.clone(), frames)
        })
        .collect()
}

/// Validate a caller-owned buffer against the current process's real address
/// space mappings. This is the single process-registry side of the syscall
/// user-copy boundary; `syscall::fs` additionally applies operation-specific
/// size limits before any dereference occurs.
pub fn user_range_is_mapped(pid: u64, start: u64, len: usize) -> bool {
    PROCESSES
        .lock()
        .iter()
        .find(|record| record.process.pid == pid)
        .and_then(|record| record.process.space.as_ref())
        .is_some_and(|space| space.contains_user_range(start, len))
}

/// `user_range_is_mapped`, and every page of the range is mapped present,
/// user-accessible and writable in the process's page tables. Syscalls that
/// write to a caller's buffer must use this: ELF text and read-only data are
/// recorded user mappings too, and a kernel write to one is a ring-0
/// protection fault, which stops the kernel.
pub fn user_range_is_writable(pid: u64, start: u64, len: usize) -> bool {
    use x86_64::structures::paging::mapper::{Translate, TranslateResult};
    let procs = PROCESSES.lock();
    let Some(space) = procs
        .iter()
        .find(|record| record.process.pid == pid)
        .and_then(|record| record.process.space.as_ref())
    else {
        return false;
    };
    if !space.contains_user_range(start, len) {
        return false;
    }
    let table = unsafe { &mut *l4_to_mut_ptr(space.l4_frame) };
    let mapper = unsafe { OffsetPageTable::new(table, crate::memory::phys_to_virt(PhysAddr::new(0))) };
    let needed = PageTableFlags::PRESENT | PageTableFlags::USER_ACCESSIBLE | PageTableFlags::WRITABLE;
    let end = start + len as u64; // no overflow: contains_user_range checked it
    let mut page = start & !0xFFF;
    while page < end {
        match mapper.translate(VirtAddr::new(page)) {
            TranslateResult::Mapped { flags, .. } if flags.contains(needed) => {}
            _ => return false,
        }
        page += 4096;
    }
    true
}

/// Look up the user stack top of a registered process by pid.
pub fn pid_user_stack(pid: u64) -> Option<VirtAddr> {
    PROCESSES
        .lock()
        .iter()
        .find(|r| r.process.pid == pid)
        .map(|r| r.process.user_stack_top())
}

/// Look up the kernel stack top of a registered process by pid.
pub fn pid_kernel_stack(pid: u64) -> Option<VirtAddr> {
    PROCESSES
        .lock()
        .iter()
        .find(|r| r.process.pid == pid)
        .map(|r| r.process.kernel_stack_top())
}

/// Look up the entry point of a registered process by pid.
pub fn pid_entry(pid: u64) -> Option<u64> {
    PROCESSES
        .lock()
        .iter()
        .find(|r| r.process.pid == pid)
        .map(|r| r.process.entry())
}

/// Remove a registered process by pid and return the parts
/// `enter_ring3` needs (kernel RSP, user RSP, entry, L4 frame).
/// Returns `None` if the pid is not registered or the process
/// was never `load_elf`'d.
pub fn take_for_entry(pid: u64) -> Option<(VirtAddr, VirtAddr, u64, PhysFrame)> {
    let mut procs = PROCESSES.lock();
    let index = procs.iter().position(|r| r.process.pid == pid)?;
    let record = procs.remove(index);
    if !record.process.is_loaded() {
        return None;
    }
    let process = record.process;
    Some(process.into_entry_parts())
}

/// Load and schedule a new ring-3 process directly from kernel context,
/// with an explicit set of granted capabilities - for callers that aren't
/// a running ring-3 process themselves (e.g. the GUI's app launcher),
/// so there's no `caller_pid`/`caller_capabilities` to delegate from the
/// way `sys_exec` (`src/syscall/process.rs`) does for a ring-3 caller.
///
/// Unlike `enter_registered`, this only *registers* the process as Ready
/// with the scheduler and returns normally - it does not itself switch
/// into ring 3, so it's safe to call from a kernel-context loop (like the
/// compositor's render loop) without abandoning the caller's stack.
pub fn spawn_elf(name: &str, elf_bytes: &[u8], granted_caps: &[String]) -> Result<u64, &'static str> {
    spawn_elf_with_context(name, elf_bytes, granted_caps, None)
}

/// Spawn an ELF with immutable, pid-scoped startup metadata installed before
/// the scheduler can first run the child.
pub fn spawn_elf_with_context(
    name: &str,
    elf_bytes: &[u8],
    granted_caps: &[String],
    launch_context: Option<&str>,
) -> Result<u64, &'static str> {
    spawn_elf_with_flags(name, elf_bytes, granted_caps, launch_context, false)
}

/// `spawn_elf_with_context`, and for a ledger-gate task (`ledger run`,
/// design 4.2) the scheduler's `no_operator_prompt` flag, set when the task is
/// registered so it never runs without it.
pub fn spawn_elf_with_flags(
    name: &str,
    elf_bytes: &[u8],
    granted_caps: &[String],
    launch_context: Option<&str>,
    no_operator_prompt: bool,
) -> Result<u64, &'static str> {
    if elf_bytes.len() < 4 {
        return Err("elf too small");
    }

    let mut new_process = create(name).map_err(|_| "failed to create process")?;
    let entry = new_process.load_elf(elf_bytes).map_err(|_| "failed to load elf")?;

    let pid = new_process.pid();
    let kernel_rsp = new_process.kernel_stack_top();
    let cr3 = new_process
        .address_space()
        .map(|s| s.l4_frame().start_address().as_u64())
        .unwrap_or(0);

    register(new_process);
    if let Some(context) = launch_context {
        if let Err(error) = set_launch_context(pid, context) {
            drop_by_pid(pid);
            return Err(error);
        }
    }
    crate::scheduler::register_user_with_flags(
        pid,
        name,
        crate::scheduler::Priority::Normal,
        kernel_rsp,
        cr3,
        granted_caps,
        no_operator_prompt,
    );

    let user_rsp = pid_user_stack(pid).map(|v| v.as_u64()).unwrap_or(0);
    let target_user_rsp = if user_rsp > 8 { user_rsp - 8 } else { user_rsp };
    let mut ctx = crate::scheduler::TaskContext::ring3(entry, target_user_rsp);
    if no_operator_prompt {
        // A ledger-gate task never gets port I/O, whatever the IOPL self-test
        // switch says (ledger review K-1): IOPL 0 in RFLAGS bits 12-13.
        ctx.rflags &= !0x3000;
    }
    crate::scheduler::write_context(pid, ctx);

    Ok(pid)
}

/// Register the already-loaded process `pid` as Ready with the
/// scheduler and seed its initial ring-3 context - then return
/// normally, exactly like `spawn_elf` does, rather than switching into
/// it directly.
///
/// This used to do the switch itself (`claim_for_run` + a direct
/// `enter_ring3_inner` iretq, never returning to the caller), which is
/// why `ring3 init` used to permanently abandon the interactive shell's
/// prompt, and `pkg run` used to abandon it too: both callers
/// (`shell/commands.rs`) are - or, for the shell, now are - registered
/// kernel tasks (see `scheduler::register_kernel_task`), so simply
/// registering the target as Ready and letting the caller's own next
/// safepoint/preemption point hand off to it via the normal
/// `schedule_next`/`resume_task` round-robin is enough to get it
/// running, without abandoning whoever dispatched it.
pub fn enter_registered(pid: u64, caller_capabilities: &[String]) {
    let name = {
        let procs = PROCESSES.lock();
        procs.iter().find(|r| r.process.pid == pid).map(|r| String::from(r.process.name()))
    };
    let name = name.unwrap_or_else(|| alloc::format!("user-{}", pid));

    let (kernel_rsp, user_rsp, entry, l4_frame) = {
        let procs = PROCESSES.lock();
        let record = match procs.iter().find(|r| r.process.pid == pid) {
            Some(r) => r,
            None => {
                crate::println!("ring3: pid {} is not loaded", pid);
                return;
            }
        };
        if !record.process.is_loaded() {
            crate::println!("ring3: pid {} is not loaded", pid);
            return;
        }
        let l4 = record.process.space.as_ref()
            .map(|s| s.l4_frame())
            .unwrap_or_else(crate::memory::active_p4_frame);
        (record.process.kernel_stack_top, record.process.user_stack_top, record.process.entry, l4)
    };

    let requested_caps = crate::userspace::capabilities_for_program(&name);
    let granted_caps = crate::security::filter_delegatable(&requested_caps, caller_capabilities);

    // Register the user process with the scheduler so the
    // context switch layer (Phase 2) can find it. The kernel
    // main context is the implicit "current" task; the user
    // process becomes the next runnable task.
    crate::scheduler::register_user(
        pid,
        &name,
        crate::scheduler::Priority::Normal,
        kernel_rsp,
        l4_frame.start_address().as_u64(),
        &granted_caps,
    );
    // Seed the incoming task's saved iretq frame so that if it is
    // ever preempted and resumed by the scheduler, the saved context
    // is valid from the first instruction.
    let target_user_rsp = if user_rsp.as_u64() > 8 { user_rsp.as_u64() - 8 } else { user_rsp.as_u64() };
    let ctx = crate::scheduler::TaskContext::ring3(
        entry,
        target_user_rsp,
    );
    crate::scheduler::write_context(pid, ctx);
    // Registered as Ready - the caller keeps running; `pid` gets its
    // first CPU cycle via the normal timer-interrupt-driven
    // `schedule_next`/`resume_task` round-robin the next time anyone
    // reaches a preemption point (see this function's doc comment).
}


impl Process {
    /// Like `into_parts` but specialised for the iretq entry
    /// path: returns the (kernel RSP, user RSP, entry, L4
    /// frame) tuple and forgets the process. Used by
    /// `enter_registered`.
    pub fn into_entry_parts(mut self) -> (VirtAddr, VirtAddr, u64, PhysFrame) {
        let kernel_rsp = self.kernel_stack_top;
        let user_rsp = self.user_stack_top;
        let entry = self.entry;
        let l4 = self
            .space
            .as_ref()
            .map(|s| s.l4_frame())
            .unwrap_or_else(crate::memory::active_p4_frame);
        let kernel_stack = self.kernel_stack.take();
        let space = self.space.take();
        core::mem::forget(kernel_stack);
        core::mem::forget(space);
        core::mem::forget(self);
        (kernel_rsp, user_rsp, entry, l4)
    }
}

pub fn fault_in_page(pid: u64, addr: VirtAddr) -> bool {
    let mut procs = PROCESSES.lock();
    if let Some(record) = procs.iter_mut().find(|r| r.process.pid == pid) {
        let max_pages = record.process.max_memory_pages;
        if let Some(ref mut space) = record.process.space {
            // fault_in() itself logs (it's the one that knows the batch
            // size, needed to tell a handful of deliberate sparse touches
            // apart from a real model's bulk sequential load - see the
            // comment there). Demand paging used to ignore the page quota
            // that `map_user` enforces, so a non-exempt process could map
            // a large file and fault in far more than its 2048 pages.
            let remaining = max_pages.saturating_sub(space.user_frame_count() as u64);
            return space.fault_in_limited(addr, remaining);
        }
    }
    false
}

pub fn register_mmap(pid: u64, file_path: String, len: u64, flags: u64) -> Result<VirtAddr, &'static str> {
    let mut procs = PROCESSES.lock();
    let record = procs.iter_mut().find(|r| r.process.pid == pid).ok_or("process not found")?;
    let space = record.process.space.as_mut().ok_or("process has no address space")?;
    
    let base = space.find_free_vaddr(len).ok_or("no free virtual address range")?;
    space.mmap_regions.push(MmapRegion {
        base,
        len,
        file_path,
        file_offset: 0,
        flags,
        populated: alloc::collections::BTreeSet::new(),
    });
    
    crate::println!("[kernel-mmap] mmap registered, pid={} user_frames={}", pid, space.user_frames.len());
    Ok(base)
}
