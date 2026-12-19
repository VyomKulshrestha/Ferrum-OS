// ============================================================================
// FerrumOS - Task Scheduler
// ============================================================================
// Phase 2 of the v0.2 completion roadmap.
//
// Provides a priority-aware, preemptive-capable task scheduler with
// per-task `TaskContext` save/restore. The timer interrupt (`tick`)
// wakes sleeping tasks and (optionally) decrements a per-task time
// slice. The actual cross-task context switch is driven by the
// syscall layer (`sys_yield`, `sys_sleep`, `sys_exit`) so the
// existing one-way `ring3` path keeps its microsecond-fast
// straight-line user code uninterrupted.
//
// Layout
// ------
// - `Task` is the scheduler's bookkeeping record (id, priority,
//   state, ticks, capabilities, time slice, sleep deadline).
// - `TaskContext` is the raw register + iretq-frame image the
//   context-switch assembly uses. It is `#[repr(C)]` so the asm
//   offsets stay stable.
// - `TASKS` holds every `Task` plus a parallel `Vec<TaskContext>`
//   indexed by the same slot. A `current_pid: AtomicU64` points
//   at the slot the CPU is executing (0 = kernel main context).
// - `RUN_QUEUES[priority]` holds the ready pids per priority.
// - `SLEEPERS` is a sorted wake-tick queue.
//
// The kernel main context (the shell) is *not* a `Task`; pid 0 is
// a sentinel that means "kernel main context, do not schedule
// anything else, just return to the syscall handler".
// ============================================================================

extern crate alloc;

use alloc::collections::VecDeque;
use alloc::string::String;
use alloc::vec::Vec;
use core::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use spin::Mutex;
use x86_64::VirtAddr;

// ============================================================================
// Task State Machine
// ============================================================================

/// Task execution state
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskState {
    /// Ready to be scheduled
    Ready,
    /// Currently executing on a CPU
    Running,
    /// Blocked waiting for a resource
    Blocked,
    /// Terminated - awaiting cleanup
    Dead,
}

/// Task priority levels
///
/// Higher-priority tasks preempt lower-priority ones. The
/// scheduler walks `RUN_QUEUES` from `System` (highest) to `Idle`
/// (lowest) and always picks the head of the first non-empty
/// queue. The kernel main context (pid 0) is implicit priority
/// `System` and is not in the queues.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Priority {
    Idle = 0,
    Normal = 1,
    High = 2,
    System = 3,
}

impl Priority {
    /// Number of priority levels (used to size `RUN_QUEUES`).
    pub const COUNT: usize = 4;

    /// Index of this priority inside `RUN_QUEUES`.
    pub fn index(self) -> usize {
        self as usize
    }
}

// ============================================================================
// TaskContext
// ============================================================================

/// Raw register + iretq-frame image. The layout matches the
/// offsets used by the inline-asm context switch:
///
/// ```text
///   offset  register / iretq field
///   0x00    r15
///   0x08    r14
///   0x10    r13
///   0x18    r12
///   0x20    r11
///   0x28    r10
///   0x30    r9
///   0x38    r8
///   0x40    rbp
///   0x48    rdi
///   0x50    rsi
///   0x58    rdx
///   0x60    rcx
///   0x68    rbx
///   0x70    rax
///   0x78    rip
///   0x80    cs
///   0x88    rflags
///   0x90    rsp
///   0x98    ss
/// ```
#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub struct TaskContext {
    pub r15: u64,
    pub r14: u64,
    pub r13: u64,
    pub r12: u64,
    pub r11: u64,
    pub r10: u64,
    pub r9: u64,
    pub r8: u64,
    pub rbp: u64,
    pub rdi: u64,
    pub rsi: u64,
    pub rdx: u64,
    pub rcx: u64,
    pub rbx: u64,
    pub rax: u64,
    /// iretq frame - RIP the CPU will resume at.
    pub rip: u64,
    /// iretq frame - CS (0x08 ring 0, 0x1B ring 3).
    pub cs: u64,
    /// iretq frame - RFLAGS (0x202 for user: IF set, IOPL 0).
    pub rflags: u64,
    /// iretq frame - RSP the CPU will resume at.
    pub rsp: u64,
    /// iretq frame - SS (0x10 ring 0, 0x23 ring 3).
    pub ss: u64,
    /// Pointer to 16-byte aligned 512-byte buffer for fxsave/fxrstor
    pub simd_state_ptr: u64,
}

/// Self-test switch: new ring-3 contexts get IOPL 3 again (the old value).
pub static USER_IOPL3: core::sync::atomic::AtomicBool = core::sync::atomic::AtomicBool::new(false);

impl TaskContext {
    pub const fn new() -> Self {
        TaskContext {
            r15: 0, r14: 0, r13: 0, r12: 0, r11: 0, r10: 0, r9: 0, r8: 0,
            rbp: 0, rdi: 0, rsi: 0, rdx: 0, rcx: 0, rbx: 0, rax: 0,
            rip: 0, cs: 0, rflags: 0x202, rsp: 0, ss: 0,
            simd_state_ptr: 0,
        }
    }

    /// Fill a fresh ring-3 iretq frame (CS=0x1B, SS=0x23, RFLAGS=0x202).
    ///
    /// IOPL is 0. It used to be 3 (RFLAGS 0x3202), which let every process
    /// execute `in`/`out` on any port and `cli`/`sti`: write the serial port
    /// directly (a forged `[SECURITY]` prompt), drive the ATA disk under the
    /// filesystem, reprogram the PIC and PIT (fi2 K1, found with item 3).
    /// No program uses port I/O. `USER_IOPL3` brings the old value back for
    /// the self-test's control.
    pub fn ring3(rip: u64, rsp: u64) -> Self {
        let rflags = if USER_IOPL3.load(core::sync::atomic::Ordering::SeqCst) { 0x3202 } else { 0x202 };
        TaskContext {
            r15: 0, r14: 0, r13: 0, r12: 0, r11: 0, r10: 0, r9: 0, r8: 0,
            rbp: 0, rdi: 0, rsi: 0, rdx: 0, rcx: 0, rbx: 0, rax: 0,
            rip,
            cs: crate::gdt::USER_CODE_SELECTOR,
            rflags,
            rsp,
            ss: crate::gdt::USER_DATA_SELECTOR,
            simd_state_ptr: 0,
        }
    }
}


// ============================================================================
// Task
// ============================================================================

/// Quota tracking for a task.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TaskQuotas {
    pub max_memory_pages: u64,
    pub max_cpu_ticks_continuous: u64,
    pub used_cpu_ticks_continuous: u64,
    pub max_syscalls_per_window: u64,
    pub syscalls_in_window: u64,
    pub syscall_window_start: u64,
}

impl TaskQuotas {
    pub const fn unlimited() -> Self {
        Self {
            max_memory_pages: u64::MAX,
            max_cpu_ticks_continuous: u64::MAX,
            used_cpu_ticks_continuous: 0,
            max_syscalls_per_window: u64::MAX,
            syscalls_in_window: 0,
            syscall_window_start: 0,
        }
    }

    pub const fn default_user() -> Self {
        Self {
            max_memory_pages: 2048, // 8 MiB
            // ~5.5 seconds of uninterrupted execution. Expressed as a
            // millisecond duration divided by the PIT's tick period so this
            // stays correct if `interrupts::PIT_HZ` is ever retuned again.
            max_cpu_ticks_continuous: 5500 / crate::interrupts::PIT_TICK_MS,
            used_cpu_ticks_continuous: 0,
            // ~11s window (see `syscall::mod.rs`'s matching window-reset
            // check). A normal D1 app-window GUI loop (poll_window_input +
            // occasional present + sleep every ~30ms, matching every app
            // built on libferrumgui) makes ~2-3 syscalls per iteration,
            // i.e. up to ~1000+ syscalls across one window even at rest -
            // the old value of 100 killed any such app within its first
            // 1-2 seconds of normal operation as "syscall rate quota
            // exceeded", never previously noticed because D3's app tests
            // only interact briefly. Sized with headroom above steady-state
            // polling while still bounding a genuinely pathological
            // syscall-spam loop with no sleep at all.
            max_syscalls_per_window: 5000,
            syscalls_in_window: 0,
            syscall_window_start: 0,
        }
    }
}

/// A schedulable task in the kernel.
///
/// Each `Task` lives in `TASKS` and is referenced by its `pid`
/// (which is also its index into the parallel `TASK_CONTEXTS`
/// vector). Kernel-thread pids start at 100 to leave room for
/// the user process pids (which start at 1 and are assigned by
/// the process registry).
#[derive(Debug, Clone)]
pub struct Task {
    pub id: u64,
    pub name: String,
    pub state: TaskState,
    pub priority: Priority,
    pub ticks: u64,
    pub capabilities: Vec<String>,
    pub quotas: TaskQuotas,
    /// Time slice remaining in PIT ticks. Reset to
    /// `TIME_SLICE_TICKS` every time the task is picked from a
    /// run-queue. When it reaches 0 the task is preemptible.
    pub time_remaining: u64,
    /// Absolute PIT tick at which a `sys_sleep` task should be
    /// woken. `u64::MAX` means "not sleeping".
    pub wake_at: u64,
    /// Top of this task's kernel stack. The context switch sets
    /// TSS.RSP0 to this value before iretq so the next
    /// ring-0 entry from this task lands on its own stack.
    pub kernel_stack_top: u64,
    /// CR3 (L4 frame physical address) for this task's address
    /// space. The context switch loads this into CR3 before
    /// iretq. The kernel main context keeps the bootloader's
    /// active L4.
    pub cr3: u64,
    pub parent_id: Option<u64>,
    pub waiting_on_pid: Option<u64>,
    pub cpu_affinity: Option<u32>,
    pub blocked_on_confirmation: bool,
    pub confirmation_approved: bool,
    pub confirmation_denied: bool,
    /// True only for `scheduler::init()`'s "kernel" placeholder (pid 100) -
    /// never pushed to any run-queue, never actually dispatched, and its
    /// `state` is set once and never updated again. It still shows up in
    /// `ps`/`users` so those commands have something to say about the
    /// kernel main context, but `cmd_scheduler`'s aggregate counts exclude
    /// it - otherwise its permanently-frozen `Running` state inflated the
    /// "running" tally by one forever (see `work.md` finding 2.4).
    pub is_bookkeeping_stub: bool,
    /// Set only by the kernel when it spawns a ledger-gate task (`ledger run`,
    /// design 4.2, review B-2). Such a task cannot raise an operator
    /// confirmation prompt: its confirmation-gated calls (DeleteFile,
    /// DeleteFileIfVersion, Kexec, privileged PackageInstall) are refused at
    /// once (`syscall::dispatch_for_process`). No system call sets or clears
    /// it.
    pub no_operator_prompt: bool,
    /// Every ancestor at spawn time, oldest first (`security::revoke_tree::
    /// child_ancestors`). Kept when an ancestor exits, so a revoke of an
    /// ancestor still reaches this task.
    pub ancestors: Vec<u64>,
    /// Tokens revoked from this task or from a tree it belongs to. Inherited
    /// by every child and stripped from whatever its spawn would grant, so
    /// the tree cannot get them back. Never cleared.
    pub revoked: Vec<String>,
}

impl Task {
    pub fn new(name: String, priority: Priority) -> Self {
        // Bookkeeping/kernel-thread tasks start at id 100 so they never
        // collide with user-process pids, which come from the process
        // registry and start at 1. `register_user` builds its Task with
        // `id: pid` directly (bypassing this counter), so a user task always
        // carries its real pid; without the offset, the "kernel"/"shell"
        // stubs created at scheduler init would also claim ids 1 and 2 and
        // shadow the first user processes in every `find(|t| t.id == pid)`.
        Task {
            id: alloc_task_id(),
            name,
            state: TaskState::Ready,
            priority,
            ticks: 0,
            capabilities: Vec::new(),
            quotas: TaskQuotas::unlimited(),
            time_remaining: TIME_SLICE_TICKS,
            wake_at: u64::MAX,
            kernel_stack_top: 0,
            cr3: 0,
            parent_id: None,
            waiting_on_pid: None,
            cpu_affinity: None,
            blocked_on_confirmation: false,
            confirmation_approved: false,
            confirmation_denied: false,
            is_bookkeeping_stub: false,
            no_operator_prompt: false,
            ancestors: Vec::new(),
            revoked: Vec::new(),
        }
    }
}

// ---- pids: unique per boot ------------------------------------------------
// User processes take pids 1..LOW_PID_LIMIT-1 in order; kernel tasks and
// bookkeeping tasks take ids from LOW_PID_LIMIT up. Once the low range is used
// up, user processes take ids from the same upper counter. Neither counter
// ever goes back, so no id is handed out twice in a boot, whoever asks:
// a pid in an ancestor list, an audit record or a gate's table keeps naming
// one process for the whole boot. (Before, each counter only skipped ids in
// use at that moment, so a reaped pid could be given to a new task:
// revoke review 1, H3.)

/// First id of the shared upper range (the boot's `kernel` stub gets it).
pub const LOW_PID_LIMIT: u64 = 100;
static NEXT_LOW_PID: AtomicU64 = AtomicU64::new(1);
static NEXT_HIGH_ID: AtomicU64 = AtomicU64::new(LOW_PID_LIMIT);

/// A new user-process pid (`process::create`).
pub fn alloc_user_pid() -> u64 {
    let low = NEXT_LOW_PID.fetch_update(Ordering::SeqCst, Ordering::SeqCst, |p| {
        if p < LOW_PID_LIMIT { Some(p + 1) } else { None }
    });
    match low {
        Ok(pid) => pid,
        Err(_) => NEXT_HIGH_ID.fetch_add(1, Ordering::SeqCst),
    }
}

/// A new kernel or bookkeeping task id (`Task::new`).
pub fn alloc_task_id() -> u64 {
    NEXT_HIGH_ID.fetch_add(1, Ordering::SeqCst)
}

/// Whether `pid` was ever handed out in this boot.
pub fn pid_was_issued(pid: u64) -> bool {
    if pid == 0 {
        return false;
    }
    if pid < LOW_PID_LIMIT {
        pid < NEXT_LOW_PID.load(Ordering::SeqCst)
    } else {
        pid < NEXT_HIGH_ID.load(Ordering::SeqCst)
    }
}

/// Default time slice, ~275ms - long enough for basic work, short enough
/// for interactive preemption. Expressed as a millisecond duration divided
/// by the PIT's tick period so this stays correct if `interrupts::PIT_HZ`
/// is ever retuned again.
pub const TIME_SLICE_TICKS: u64 = 275 / crate::interrupts::PIT_TICK_MS;


// ============================================================================
// Scheduler state
// ============================================================================

/// One entry per priority level. `RUN_QUEUES[0]` is `Idle`,
/// `RUN_QUEUES[3]` is `System`. Tasks of the same priority
/// are round-robined within their queue.
type RunQueues = [VecDeque<u64>; Priority::COUNT];

pub(crate) struct Scheduler {
    /// Every `Task` in the system, including dead ones until
    /// `cleanup_dead_tasks` reaps them.
    pub(crate) tasks: Vec<Task>,
    /// Parallel to `tasks`: the saved register context for each
    /// task. Dead tasks' contexts are stale.
    pub(crate) contexts: Vec<TaskContext>,
    /// Pids that are ready to run, bucketed by priority.
    pub(crate) run_queues: RunQueues,
    /// Total PIT ticks since boot.
    pub(crate) total_ticks: u64,
    /// Whether `init` has run.
    pub(crate) initialized: bool,
}

impl Scheduler {
    const fn new() -> Self {
        // `VecDeque::new` is const since Rust 1.61.
        Scheduler {
            tasks: Vec::new(),
            contexts: Vec::new(),
            run_queues: [
                VecDeque::new(), // Idle
                VecDeque::new(), // Normal
                VecDeque::new(), // High
                VecDeque::new(), // System
            ],
            total_ticks: 0,
            initialized: false,
        }
    }

    /// True when `tasks[idx]` has something `resume_task` can switch to. Every
    /// ring-3 process and kernel task is registered with a kernel stack and
    /// gets its context seeded right after; a task made by `spawn` and the
    /// `kernel` stub have no stack and an all-zero context, so switching to
    /// one loaded RSP 0 and ended in a double fault (kernel review 3, R3-4).
    /// Such a task may still change state (a self-test parks and wakes one),
    /// but it is never put in a run queue or picked by `schedule_next`.
    fn can_resume(&self, idx: usize) -> bool {
        let task = &self.tasks[idx];
        !task.is_bookkeeping_stub && task.kernel_stack_top != 0
    }
}

pub(crate) static SCHEDULER: Mutex<Scheduler> = Mutex::new(Scheduler::new());

static SCHEDULER_INIT: AtomicBool = AtomicBool::new(false);

/// Pid of the task currently executing on the CPU. 0 means
/// "kernel main context" (the shell). Set by the context switch
/// asm, read by the syscall layer and `tick`.
pub static CURRENT_PID: AtomicU64 = AtomicU64::new(0);

/// Pid of a registered kernel task (see `register_kernel_task`, e.g.
/// the desktop compositor loop) that is *right now* parked at its own
/// designated, known-safe preemption point - immediately before its
/// own `hlt`. 0 the rest of the time, including while that same task
/// is doing real work (rendering, processing input) between one hlt
/// and the next.
///
/// This exists because a long-running ring-0 `loop { ...; hlt; }`
/// (the desktop GUI, originally) was found to completely starve every
/// ring-3 task - including `heliox-daemon` - because the timer
/// interrupt's preemption logic only ever acted when the *interrupted*
/// context was ring-3 (`frame.cs & 3 == 3`); a newly-registered ring-3
/// task (e.g. a Start-menu-launched app) sat Ready in its run-queue
/// forever with no code path ever dispatching it. Arbitrary ring-0
/// code (syscall handlers, boot, anything holding a lock) is never
/// safe to preempt at a random instruction boundary - only a loop that
/// explicitly opts in by calling `enter_kernel_task_safepoint` right
/// before its own `hlt` is.
pub static CURRENT_KERNEL_TASK_PID: AtomicU64 = AtomicU64::new(0);

/// Mark that `pid` (a task registered via `register_kernel_task`) is
/// about to `hlt` at its own designated, known-safe preemption point.
/// Must be paired with `leave_kernel_task_safepoint` immediately after
/// waking, before doing any further (non-reentrant) work.
pub fn enter_kernel_task_safepoint(pid: u64) {
    CURRENT_KERNEL_TASK_PID.store(pid, Ordering::SeqCst);
}

pub fn leave_kernel_task_safepoint() {
    CURRENT_KERNEL_TASK_PID.store(0, Ordering::SeqCst);
}

// ============================================================================
// Public API
// ============================================================================

/// Initialize the scheduler. Creates one bookkeeping task (`kernel`,
/// pid 100) at `System` priority, marked `is_bookkeeping_stub` - it's
/// never actually scheduled (the kernel main context stays on pid 0)
/// or updated again after this, so `ps`/`users` have something to show
/// for the kernel main context and `cmd_scheduler`'s aggregate counts
/// know to exclude it.
///
/// There used to be a second stub here, `shell` at `High` priority, for
/// the same "give `ps` something to show" reason - before D13, the
/// interactive shell prompt was a bare blocking loop with no scheduler
/// presence of its own. Now that `shell::run()` registers the shell as
/// a genuine, live kernel task at boot (see its own doc comment), that
/// stub was retired entirely - it only ever produced a second, confusing,
/// permanently-`Ready` "shell" row alongside the real one in `ps`/`users`
/// (see `work.md` finding 2.3).
pub fn init() {
    // Capture the boot L4 frame so the idle loop and the kernel return
    // trampoline can restore the kernel address space after the last
    // user process dies (at that point CR3 holds the dead process's L4).
    let (boot_l4, _) = x86_64::registers::control::Cr3::read();
    BOOT_CR3.store(boot_l4.start_address().as_u64(), Ordering::SeqCst);

    let mut sched = SCHEDULER.lock();
    sched.initialized = true;

    let mut kernel_task = Task::new(String::from("kernel"), Priority::System);
    kernel_task.state = TaskState::Running;
    kernel_task.capabilities.push(String::from("cap:system:all"));
    kernel_task.is_bookkeeping_stub = true;
    push_task_locked(&mut sched, kernel_task);

    SCHEDULER_INIT.store(true, Ordering::SeqCst);
}

/// True once `lib::enable_sse_extensions` has enabled AVX in XCR0: task
/// switches then save and restore the vector state with XSAVE/XRSTOR (the
/// FXSAVE area holds only the low 128 bits of each YMM register). Read by the
/// switch asm in `context_switch_to`.
#[no_mangle]
pub static XSAVE_ACTIVE: AtomicBool = AtomicBool::new(false);

/// Bytes of each task's vector-state area (512 for FXSAVE; CPUID.(0xD,0).EBX
/// with XSAVE). Set once at boot, before the first task exists.
static SIMD_AREA_SIZE: AtomicUsize = AtomicUsize::new(512);

/// Switch the scheduler to XSAVE areas of `size` bytes. Called once from
/// `lib::enable_sse_extensions`, before any task is created.
pub fn enable_xsave(size: usize) {
    // The legacy region (512) and the XSAVE header (64) come first, then the
    // AVX upper halves (256): XSAVE with AVX in XCR0 writes at least 832.
    if size < 832 || size > 64 * 1024 {
        return;
    }
    SIMD_AREA_SIZE.store(size, Ordering::SeqCst);
    XSAVE_ACTIVE.store(true, Ordering::SeqCst);
}

/// Size of a task's vector-state area and whether XSAVE is used (self-tests).
pub fn simd_area_info() -> (usize, bool) {
    (SIMD_AREA_SIZE.load(Ordering::SeqCst), XSAVE_ACTIVE.load(Ordering::SeqCst))
}

/// Layout of a task's vector-state area: XSAVE needs 64-byte alignment.
fn simd_layout() -> core::alloc::Layout {
    core::alloc::Layout::from_size_align(SIMD_AREA_SIZE.load(Ordering::Relaxed), 64).unwrap()
}

/// Put an area in the initial state: all zero (an XSAVE header with
/// XSTATE_BV = 0, so XRSTOR loads every component's initial state, YMM upper
/// halves included), FCW 0x037F and MXCSR 0x1F80 (all exceptions masked).
unsafe fn reset_simd_area(ptr: *mut u8) {
    core::ptr::write_bytes(ptr, 0, SIMD_AREA_SIZE.load(Ordering::Relaxed));
    *(ptr as *mut u16) = 0x037F;
    *(ptr.add(24) as *mut u32) = 0x1F80;
}

fn allocate_simd_buffer() -> u64 {
    let ptr = unsafe { alloc::alloc::alloc_zeroed(simd_layout()) };
    // On heap exhaustion this wrote to address 0 (a ring-0 page fault). A
    // task without a buffer still runs: the switch path skips the restore
    // and `save_simd_state` skips the save for a zero pointer.
    if ptr.is_null() {
        return 0;
    }
    unsafe { reset_simd_area(ptr) };
    ptr as u64
}

/// Append a task to the scheduler's `tasks` and `contexts`
/// vectors in lock-step. Caller must hold the `SCHEDULER` lock.
fn push_task_locked(sched: &mut Scheduler, task: Task) -> u64 {
    let id = task.id;
    let mut ctx = TaskContext::new();
    ctx.simd_state_ptr = allocate_simd_buffer();
    sched.contexts.push(ctx);
    sched.tasks.push(task);
    id
}

/// Register a freshly-built user process with the scheduler.
/// Returns the scheduler-assigned task id (which is the same as
/// the process pid for user tasks, but kept as a separate type
/// at the API boundary for clarity).
pub fn register_user(
    pid: u64,
    name: &str,
    priority: Priority,
    kernel_stack_top: VirtAddr,
    cr3: u64,
    capabilities: &[String],
) {
    register_user_with_flags(pid, name, priority, kernel_stack_top, cr3, capabilities, false);
}

/// `register_user`, and for a ledger-gate task (`ledger run`) the
/// `no_operator_prompt` flag, set in the same step as the task is created so
/// the task never runs without it.
pub fn register_user_with_flags(
    pid: u64,
    name: &str,
    priority: Priority,
    kernel_stack_top: VirtAddr,
    cr3: u64,
    capabilities: &[String],
    no_operator_prompt: bool,
) {
    if !SCHEDULER_INIT.load(Ordering::SeqCst) {
        return;
    }
    // The task making the call is the parent (Exec, AppLaunch and package
    // launches all run inside the caller's system call); 0 is the kernel.
    let caller_pid = CURRENT_PID.load(Ordering::SeqCst);
    let parent_id = if caller_pid == 0 { None } else { Some(caller_pid) };
    register_user_task(pid, name, priority, kernel_stack_top, cr3, capabilities, no_operator_prompt, parent_id);
    // After the scheduler lock is released: the claim reads task states.
    crate::ipc::claim_mailbox(pid, name);
}

/// `register_user` with an explicit parent instead of the running task:
/// kernel self-tests build process trees from the shell with it. The caller
/// must already have reduced `capabilities` to what `parent` may delegate
/// (`security::filter_delegatable`), as `sys_exec` does.
pub fn register_user_with_parent(
    pid: u64,
    name: &str,
    priority: Priority,
    kernel_stack_top: VirtAddr,
    cr3: u64,
    capabilities: &[String],
    parent: u64,
) {
    if !SCHEDULER_INIT.load(Ordering::SeqCst) {
        return;
    }
    let parent_id = if parent == 0 { None } else { Some(parent) };
    register_user_task(pid, name, priority, kernel_stack_top, cr3, capabilities, false, parent_id);
    crate::ipc::claim_mailbox(pid, name);
}

/// (ancestors, revoked tokens) of task `pid`, if it exists.
pub fn lineage_of(pid: u64) -> Option<(Vec<u64>, Vec<String>)> {
    SCHEDULER
        .lock()
        .tasks
        .iter()
        .find(|t| t.id == pid)
        .map(|t| (t.ancestors.clone(), t.revoked.clone()))
}

/// Whether task `pid` may start a child: the child's ancestor list (the
/// parent's plus the parent) must fit `revoke_tree::MAX_ANCESTRY_DEPTH`.
pub fn may_have_child(pid: u64) -> bool {
    SCHEDULER
        .lock()
        .tasks
        .iter()
        .find(|t| t.id == pid)
        .map_or(true, |t| t.ancestors.len() < crate::security::revoke_tree::MAX_ANCESTRY_DEPTH)
}

/// Lineage of reaped tasks, newest last, so a revoke can still tell purge
/// hooks about tree members that have exited and been reaped. Bounded: the
/// oldest entry goes first (a known limit, written in the revoke notes).
pub const EXITED_LINEAGE_KEPT: usize = 256;
static EXITED_LINEAGE: Mutex<VecDeque<(u64, Vec<u64>)>> = Mutex::new(VecDeque::new());

/// What the scheduler half of a revoke found and did.
pub(crate) struct TreeWalk {
    /// Live tasks touched (token removed if held, deny entry added).
    pub touched: Vec<u64>,
    /// The subset that held the token.
    pub held: Vec<u64>,
    /// Touched tasks that still hold cap:system:all (the deny entry wins).
    pub system_all: Vec<u64>,
    /// Tree members that are not live: the root if it is gone, dead tasks
    /// not yet reaped, exited ancestors of touched tasks below the root, and
    /// reaped members still in `EXITED_LINEAGE`.
    pub exited: Vec<u64>,
    /// Whether the root is or was known to the scheduler at all.
    pub root_seen: bool,
    pub epoch: u64,
}

/// The scheduler half of `security::revoke::revoke_tree`: under the
/// scheduler lock, remove `token` from `root` and from every live task whose
/// ancestors include `root`, add the deny entry and the revoked mark on
/// each, and collect the tree's members that are no longer live. `bump` runs
/// inside the same lock and returns the new revoke epoch.
pub(crate) fn revoke_in_tree(root: u64, token: &str, bump: impl FnOnce() -> u64) -> TreeWalk {
    use crate::security::revoke_tree;
    let mut sched = SCHEDULER.lock();
    let mut walk = TreeWalk {
        touched: Vec::new(),
        held: Vec::new(),
        system_all: Vec::new(),
        exited: Vec::new(),
        root_seen: false,
        epoch: 0,
    };
    let exempt_revoked = token == "cap:quota:exempt";
    for task in sched.tasks.iter_mut() {
        if task.id == root || task.ancestors.contains(&root) {
            walk.root_seen = true;
        }
        if !revoke_tree::in_tree(root, task.id, &task.ancestors) {
            continue;
        }
        // Members of the tree between the root and this task, whether or not
        // they still exist.
        if let Some(at) = task.ancestors.iter().position(|a| *a == root) {
            for a in &task.ancestors[at + 1..] {
                if !walk.exited.contains(a) {
                    walk.exited.push(*a);
                }
            }
        }
        if task.state == TaskState::Dead {
            if !walk.exited.contains(&task.id) {
                walk.exited.push(task.id);
            }
            continue;
        }
        if revoke_tree::revoke_in_list(&mut task.capabilities, token) {
            walk.held.push(task.id);
        }
        revoke_tree::add_unique(&mut task.revoked, token);
        if exempt_revoked {
            // The exemption was decided at spawn; take it back too (H5).
            let d = TaskQuotas::default_user();
            task.quotas.max_memory_pages = d.max_memory_pages;
            task.quotas.max_syscalls_per_window = d.max_syscalls_per_window;
            if !task.capabilities.iter().any(|c| c == "cap:system:all") {
                task.quotas.max_cpu_ticks_continuous = d.max_cpu_ticks_continuous;
            }
        }
        if task.capabilities.iter().any(|c| c == "cap:system:all") {
            walk.system_all.push(task.id);
        }
        walk.touched.push(task.id);
    }
    for (pid, ancestors) in EXITED_LINEAGE.lock().iter() {
        if *pid == root || ancestors.contains(&root) {
            walk.root_seen = true;
        }
        if revoke_tree::in_tree(root, *pid, ancestors) && !walk.exited.contains(pid) {
            walk.exited.push(*pid);
        }
    }
    let root_live = walk.touched.contains(&root);
    if !root_live && !walk.exited.contains(&root) && pid_was_issued(root) {
        walk.exited.push(root);
    }
    walk.exited.retain(|p| !walk.touched.contains(p));
    walk.epoch = bump();
    walk
}

/// Whether task `pid` may not raise an operator prompt (see
/// `Task::no_operator_prompt`).
pub fn no_operator_prompt(pid: u64) -> bool {
    SCHEDULER
        .lock()
        .tasks
        .iter()
        .find(|t| t.id == pid)
        .map(|t| t.no_operator_prompt)
        .unwrap_or(false)
}

/// Set `no_operator_prompt` on an existing task. Kernel self-tests only (a
/// task built by hand before it first runs); `ledger run` sets the flag at
/// registration. There is no way to clear it.
pub fn set_no_operator_prompt(pid: u64) -> bool {
    let mut sched = SCHEDULER.lock();
    match sched.tasks.iter_mut().find(|t| t.id == pid) {
        Some(task) => {
            task.no_operator_prompt = true;
            true
        }
        None => false,
    }
}

/// Scheduler name of task `pid`, if it exists.
pub fn task_name(pid: u64) -> Option<String> {
    SCHEDULER
        .lock()
        .tasks
        .iter()
        .find(|t| t.id == pid)
        .map(|t| t.name.clone())
}

fn register_user_task(
    pid: u64,
    name: &str,
    priority: Priority,
    kernel_stack_top: VirtAddr,
    cr3: u64,
    capabilities: &[String],
    no_operator_prompt: bool,
    parent_id: Option<u64>,
) {
    use crate::security::revoke_tree;
    let safe_name = sanitize_task_name(name);
    let name = safe_name.as_str();
    let mut sched = SCHEDULER.lock();
    // Lineage and the parent's revoked tokens, read under the same lock that
    // `revoke_in_tree` holds, so a child registered next to a revoke is
    // either in the walk or inherits the mark.
    let (parent_ancestors, mut revoked) = match parent_id
        .and_then(|p| sched.tasks.iter().find(|t| t.id == p))
    {
        Some(parent) => (parent.ancestors.clone(), parent.revoked.clone()),
        None => (Vec::new(), Vec::new()),
    };
    let ancestors = revoke_tree::child_ancestors(parent_id, &parent_ancestors);
    if let Some(existing) = sched.tasks.iter().find(|t| t.id == pid) {
        // Re-registering a pid keeps its own marks (sticky, like
        // `no_operator_prompt`).
        for token in &existing.revoked {
            revoke_tree::add_unique(&mut revoked, token);
        }
    }
    // Revoked tokens out, a deny entry for each in, whatever the spawn path
    // granted (Exec, AppLaunch, a package launch, a test).
    let capabilities = revoke_tree::apply_revoked(capabilities, &revoked);
    let capabilities = capabilities.as_slice();
    let is_exempt = capabilities.iter().any(|c| c == "cap:quota:exempt");
    let mut quotas = if is_exempt {
        TaskQuotas::unlimited()
    } else {
        TaskQuotas::default_user()
    };
    // The root supervisor (init) runs long compute self-tests in ring 3; the
    // continuous-CPU limit applies to everything below it.
    if capabilities.iter().any(|c| c == "cap:system:all") {
        quotas.max_cpu_ticks_continuous = u64::MAX;
    }
    
    if let Some(idx) = sched.tasks.iter().position(|t| t.id == pid) {
        sched.tasks[idx].name = String::from(name);
        sched.tasks[idx].state = TaskState::Ready;
        sched.tasks[idx].priority = priority;
        sched.tasks[idx].ticks = 0;
        sched.tasks[idx].capabilities = capabilities.to_vec();
        if !sched.tasks[idx].capabilities.contains(&String::from("cap:process:user")) {
            sched.tasks[idx].capabilities.push(String::from("cap:process:user"));
        }
        sched.tasks[idx].quotas = quotas;
        sched.tasks[idx].time_remaining = TIME_SLICE_TICKS;
        sched.tasks[idx].wake_at = u64::MAX;
        sched.tasks[idx].kernel_stack_top = kernel_stack_top.as_u64();
        sched.tasks[idx].cr3 = cr3;
        sched.tasks[idx].parent_id = parent_id;
        sched.tasks[idx].waiting_on_pid = None;
        sched.tasks[idx].cpu_affinity = None;
        sched.tasks[idx].blocked_on_confirmation = false;
        sched.tasks[idx].confirmation_approved = false;
        sched.tasks[idx].confirmation_denied = false;
        // Sticky: re-registering a pid never clears the flag.
        sched.tasks[idx].no_operator_prompt |= no_operator_prompt;
        // Old ancestors stay too: a revoke of any of them still reaches it.
        let merged = revoke_tree::merge_ancestors(&sched.tasks[idx].ancestors, &ancestors);
        sched.tasks[idx].ancestors = merged;
        sched.tasks[idx].revoked = revoked;

        let old_simd = sched.contexts[idx].simd_state_ptr;
        let mut ctx = TaskContext::new();
        ctx.simd_state_ptr = old_simd;
        if old_simd != 0 {
            // The new image starts from the initial vector state, not from
            // the registers of the image it replaces.
            unsafe { reset_simd_area(old_simd as *mut u8) };
        }
        sched.contexts[idx] = ctx;

        let pri_idx = priority.index();
        if !sched.run_queues[pri_idx].contains(&pid) {
            sched.run_queues[pri_idx].push_back(pid);
        }
        return;
    }

    let mut task = Task {
        id: pid,
        name: String::from(name),
        state: TaskState::Ready,
        priority,
        ticks: 0,
        capabilities: capabilities.to_vec(),
        quotas,
        time_remaining: TIME_SLICE_TICKS,
        wake_at: u64::MAX,
        kernel_stack_top: kernel_stack_top.as_u64(),
        cr3,
        parent_id,
        waiting_on_pid: None,
        cpu_affinity: None,
        blocked_on_confirmation: false,
        confirmation_approved: false,
        confirmation_denied: false,
        is_bookkeeping_stub: false,
        no_operator_prompt,
        ancestors,
        revoked,
    };
    if !task.capabilities.contains(&String::from("cap:process:user")) {
        task.capabilities.push(String::from("cap:process:user"));
    }
    let mut ctx = TaskContext::new();
    ctx.simd_state_ptr = allocate_simd_buffer();
    sched.contexts.push(ctx);
    sched.tasks.push(task);
    let idx = sched.tasks.len() - 1;
    sched.run_queues[priority.index()].push_back(pid);
    // Mark which index in `tasks`/`contexts` the pid lives at so
    // we can do O(1) lookups without scanning.
    debug_assert_eq!(sched.tasks[idx].id, pid);
}

/// Longest task name kept (bytes).
pub const MAX_TASK_NAME: usize = 64;

/// Task names come from the last component of an Exec path, so a process can
/// choose its own. They are written into JSON (SystemQuery's process list),
/// shown by `ps` and matched as mailbox names. Keep printable ASCII other than
/// `"` and `\`, replace everything else with `_`, and cap the length, so no
/// name can close a JSON string or forge fields after it.
pub fn sanitize_task_name(name: &str) -> String {
    let mut out = String::with_capacity(name.len().min(MAX_TASK_NAME));
    for byte in name.bytes().take(MAX_TASK_NAME) {
        // No `[` or `]` either: a name is printed in kernel lines (supervisor,
        // sched-trace), so it must not carry a kernel tag (ledger review N-1).
        let keep = (0x20..0x7F).contains(&byte) && byte != b'"' && byte != b'\\' && byte != b'[' && byte != b']';
        out.push(if keep { byte as char } else { '_' });
    }
    if out.is_empty() {
        out.push('_');
    }
    out
}

/// Register a long-running ring-0 loop (e.g. the desktop compositor)
/// as a genuine schedulable task, so ring-3 tasks actually get CPU
/// time while it runs instead of it monopolizing the CPU the way a
/// bare `loop { ...; hlt; }` does (see `CURRENT_KERNEL_TASK_PID`'s
/// doc for why that happened). Runs on the boot/kernel address space
/// (`cr3: 0` - `resume_task` then leaves CR3 untouched rather than
/// loading a process address space) starting at `entry`, on its own
/// dedicated `stack_top`. Uses the same pid range (>=100) `Task::new`
/// already reserves for kernel-side tasks. The caller is responsible
/// for the *first* dispatch (`claim_kernel_task_for_run` +
/// `resume_task`); subsequent re-entry happens via the timer
/// interrupt's normal round-robin once the task starts calling
/// `enter_kernel_task_safepoint` before its own `hlt`.
pub fn register_kernel_task(name: &str, priority: Priority, stack_top: u64, entry: u64) -> u64 {
    let mut sched = SCHEDULER.lock();
    let mut task = Task::new(String::from(name), priority);
    task.state = TaskState::Ready;
    task.kernel_stack_top = stack_top;
    task.cr3 = 0;
    task.capabilities.push(String::from("cap:system:all"));
    let id = push_task_locked(&mut sched, task);
    let idx = sched.contexts.len() - 1;
    let simd_state_ptr = sched.contexts[idx].simd_state_ptr;
    sched.contexts[idx] = kernel_task_entry_context(stack_top, entry, simd_state_ptr);
    sched.run_queues[priority.index()].push_back(id);
    id
}

/// Reset an already-registered kernel task (see `register_kernel_task`)
/// back to a clean entry-point context. Used when re-launching a
/// kernel task (e.g. reopening the desktop) rather than resuming
/// whatever mid-loop point it last happened to be preempted at - all
/// of a kernel task's real state lives in its own globals, so
/// restarting its local loop variables from scratch is safe, the same
/// abandon-and-fresh-re-enter pattern `kernel_return_entry` already
/// uses for the shell.
pub fn reset_kernel_task_entry(pid: u64, stack_top: u64, entry: u64) {
    let simd_state_ptr = context_of(pid).map(|c| c.simd_state_ptr).unwrap_or(0);
    write_context(pid, kernel_task_entry_context(stack_top, entry, simd_state_ptr));
}

fn kernel_task_entry_context(stack_top: u64, entry: u64, simd_state_ptr: u64) -> TaskContext {
    TaskContext {
        r15: 0, r14: 0, r13: 0, r12: 0, r11: 0, r10: 0, r9: 0, r8: 0,
        rbp: 0, rdi: 0, rsi: 0, rdx: 0, rcx: 0, rbx: 0, rax: 0,
        rip: entry,
        cs: crate::gdt::KERNEL_CODE_SELECTOR,
        rflags: 0x202, // IF=1
        rsp: stack_top - 8,
        ss: crate::gdt::KERNEL_DATA_SELECTOR,
        simd_state_ptr,
    }
}

/// Re-queue a currently-executing kernel task (registered via
/// `register_kernel_task`) as Ready. Mirrors `yield_current`'s
/// bookkeeping but keys off the task's own pid rather than
/// `CURRENT_PID` - a kernel task is never "the current ring-3
/// process", so `yield_current` itself is a no-op for it. Called by
/// the timer interrupt when preempting a kernel task at its own
/// `enter_kernel_task_safepoint` point.
pub fn yield_current_kernel_task(pid: u64) -> bool {
    let mut sched = SCHEDULER.lock();
    if let Some(task) = sched.tasks.iter_mut().find(|t| t.id == pid) {
        if task.state == TaskState::Running {
            task.state = TaskState::Ready;
            task.time_remaining = TIME_SLICE_TICKS;
            let pri = task.priority.index();
            if !sched.run_queues[pri].contains(&pid) {
                sched.run_queues[pri].push_back(pid);
            }
            return true;
        }
    }
    false
}

/// Claim a registered kernel task for its first dispatch, mirroring
/// `claim_for_run`'s bookkeeping (drain from run-queues, mark
/// Running) without touching `CURRENT_PID` - that stays 0 the whole
/// time a kernel task runs, since it correctly means "no ring-3
/// process currently owns the CPU". Follow with `resume_task(pid)`.
pub fn claim_kernel_task_for_run(pid: u64) {
    let mut sched = SCHEDULER.lock();
    for q in sched.run_queues.iter_mut() {
        q.retain(|p| *p != pid);
    }
    if let Some(task) = sched.tasks.iter_mut().find(|t| t.id == pid) {
        task.state = TaskState::Running;
        task.time_remaining = TIME_SLICE_TICKS;
    }
}


/// Timer tick. Increments tick counters, wakes any sleepers
/// whose deadline has passed, and decrements the current
/// task's time slice. Does *not* preempt; the syscall layer
/// observes `time_remaining == 0` (or the deadline wake) and
/// triggers the actual context switch.
pub fn tick() {
    if !SCHEDULER_INIT.load(Ordering::SeqCst) {
        return;
    }
    // The scheduler's locking assumes one CPU (src/smp/mod.rs).
    crate::smp::assert_single_cpu();
    if let Some(mut sched) = SCHEDULER.try_lock() {
        sched.total_ticks = sched.total_ticks.wrapping_add(1);
        let now = sched.total_ticks;
        TOTAL_TICKS.store(now, Ordering::SeqCst);
        let parked = PENDING_CONFIRM_KEY.swap(0, Ordering::SeqCst);
        if parked != 0 {
            wake_confirmation_waiters_locked(&mut sched, (parked & 0xFF) as u8, Some(parked >> 8));
        }

        if now % 100 == 0 {
            crate::logging::audit::FLUSH_PENDING.store(true, Ordering::SeqCst);
        }

        // Wake sleepers in place. This runs in the timer interrupt: it used
        // to collect the pids in a fresh `Vec` on every tick that woke a
        // task, an allocation from interrupt context.
        for index in 0..sched.tasks.len() {
            let resumable = sched.can_resume(index);
            let task = &mut sched.tasks[index];
            if task.state != TaskState::Blocked || task.wake_at > now {
                continue;
            }
            task.state = TaskState::Ready;
            task.wake_at = u64::MAX;
            task.time_remaining = TIME_SLICE_TICKS;
            if task.blocked_on_confirmation {
                task.blocked_on_confirmation = false;
                task.confirmation_denied = true;
            }
            let pid = task.id;
            let pri = task.priority.index();
            if resumable && !sched.run_queues[pri].contains(&pid) {
                sched.run_queues[pri].push_back(pid);
            }
        }

        // Tick counters and time-slice accounting.
        for task in sched.tasks.iter_mut() {
            if task.state == TaskState::Running || task.state == TaskState::Ready {
                task.ticks = task.ticks.wrapping_add(1);
                if task.state == TaskState::Running {
                    if task.time_remaining > 0 {
                        task.time_remaining -= 1;
                    }
                }
            }
        }
    }
}

/// Put the current task to sleep for `ticks` PIT ticks. Returns
/// true if the task was actually put to sleep (it was running).
pub fn sleep_current(ticks: u64) -> bool {
    let pid = CURRENT_PID.load(Ordering::SeqCst);
    if pid == 0 {
        return false;
    }
    let mut sched = SCHEDULER.lock();
    let now = sched.total_ticks;
    if let Some(task) = sched.tasks.iter_mut().find(|t| t.id == pid) {
        if task.state == TaskState::Running {
            task.state = TaskState::Blocked;
            task.wake_at = now.saturating_add(ticks);
            task.time_remaining = 0;
            task.quotas.used_cpu_ticks_continuous = 0;
            CURRENT_PID.store(0, Ordering::SeqCst);
            return true;
        }
    }
    false
}

/// Mark the current task as dead. Returns true if a task was
/// actually reaped. The caller is responsible for picking the
/// next task to run (or halting if the run-queues are empty).
pub fn exit_current() -> bool {
    let pid = CURRENT_PID.load(Ordering::SeqCst);
    if pid == 0 {
        return false;
    }
    let mut sched = SCHEDULER.lock();
    if let Some(task) = sched.tasks.iter_mut().find(|t| t.id == pid) {
        task.state = TaskState::Dead;
        task.time_remaining = 0;
        // Drain from run-queues (it may be there if it yielded
        // and was re-queued; defensive).
        for q in sched.run_queues.iter_mut() {
            q.retain(|p| *p != pid);
        }
        CURRENT_PID.store(0, Ordering::SeqCst);
        return true;
    }
    false
}

/// Get the current local APIC ID using the `cpuid` leaf 1 instruction.
pub fn initial_apic_id() -> u32 {
    let ebx: u32;
    unsafe {
        core::arch::asm!(
            "push rbx",
            "cpuid",
            "mov {ebx_val:e}, ebx",
            "pop rbx",
            ebx_val = out(reg) ebx,
            inout("eax") 1 => _,
            out("ecx") _,
            out("edx") _,
            options(nomem, preserves_flags)
        );
    }
    (ebx >> 24) & 0xFF
}

/// Pick the next runnable pid from the highest-priority
/// non-empty run-queue. Returns `None` if every run-queue is
/// empty.
pub fn schedule_next() -> Option<u64> {
    let mut sched = SCHEDULER.lock();
    let current_apic_id = initial_apic_id();
    for qi in (0..Priority::COUNT).rev() {
        let mut idx = 0;
        while idx < sched.run_queues[qi].len() {
            let pid = sched.run_queues[qi][idx];
            if let Some(task_idx) = sched.tasks.iter().position(|t| t.id == pid) {
                let task = &sched.tasks[task_idx];
                // Discard dead/blocked tasks, and tasks with nothing to
                // switch to (see `can_resume`).
                if task.state != TaskState::Ready || !sched.can_resume(task_idx) {
                    sched.run_queues[qi].remove(idx);
                    continue;
                }
                
                // It is Ready. Check CPU affinity
                let affinity_ok = match task.cpu_affinity {
                    None => true,
                    Some(aff) => aff == current_apic_id,
                };
                
                if affinity_ok {
                    // Remove from queue and run it
                    sched.run_queues[qi].remove(idx);

                    // Reset time slice and mark running. Also capture
                    // whether this is a genuine ring-3 user process (a
                    // nonzero `cr3`) as opposed to one of our own kernel
                    // tasks (shell/dashboard/desktop - always `cr3: 0`, see
                    // `register_kernel_task`'s doc) - only a real ring-3
                    // process should ever update `CURRENT_PID` (its own doc:
                    // "0 means kernel main context"). This store used to be
                    // unconditional, so whenever this function picked a
                    // kernel task as "next" - an everyday occurrence once
                    // D13 let kernel tasks round-robin with everything else
                    // - `CURRENT_PID` got clobbered with that kernel task's
                    // own pid, corrupting the "is a ring-3 process really
                    // current right now" check `yield_current`/
                    // `sleep_current` rely on (see `work.md` finding 2.6:
                    // `test-syscall yield`/`sleep`'s `ran` result flipping
                    // unpredictably was the visible symptom).
                    let is_ring3_process = sched
                        .tasks
                        .iter_mut()
                        .find(|t| t.id == pid)
                        .map(|task_mut| {
                            task_mut.state = TaskState::Running;
                            task_mut.time_remaining = TIME_SLICE_TICKS;
                            task_mut.cr3 != 0
                        })
                        .unwrap_or(false);

                    drop(sched);
                    if is_ring3_process {
                        CURRENT_PID.store(pid, Ordering::SeqCst);
                    }
                    return Some(pid);
                } else {
                    // Task is for another CPU core, leave it in queue
                    idx += 1;
                }
            } else {
                // Task does not exist in the list, discard it
                sched.run_queues[qi].remove(idx);
            }
        }
    }
    None
}

/// Make the current task ready and re-queue it at its
/// priority. Used by `sys_yield`.
pub fn yield_current() -> bool {
    let pid = CURRENT_PID.load(Ordering::SeqCst);
    if pid == 0 {
        return false;
    }
    let mut sched = SCHEDULER.lock();
    if let Some(task) = sched.tasks.iter_mut().find(|t| t.id == pid) {
        if task.state == TaskState::Running {
            // The continuous-CPU count is not reset here: this is also the
            // timer's preemption path, and resetting on preemption meant the
            // count never got past one time slice. Syscalls reset it
            // (`note_syscall_entry`), sys_yield among them.
            task.state = TaskState::Ready;
            task.time_remaining = TIME_SLICE_TICKS;
            let pri = task.priority.index();
            if !sched.run_queues[pri].contains(&pid) {
                sched.run_queues[pri].push_back(pid);
            }
            CURRENT_PID.store(0, Ordering::SeqCst);
            return true;
        }
    }
    false
}

/// Look up the saved context for `pid`. Returns `None` if the
/// pid is not registered.
pub fn context_of(pid: u64) -> Option<TaskContext> {
    let sched = SCHEDULER.lock();
    sched
        .tasks
        .iter()
        .position(|t| t.id == pid)
        .map(|idx| sched.contexts[idx])
}

/// Overwrite the saved context for `pid`. Used by the syscall
/// layer to capture the outgoing task's iretq frame before the
/// context switch.
pub fn write_context(pid: u64, mut ctx: TaskContext) {
    let mut sched = SCHEDULER.lock();
    if let Some(idx) = sched.tasks.iter().position(|t| t.id == pid) {
        let old_simd = sched.contexts[idx].simd_state_ptr;
        ctx.simd_state_ptr = old_simd;
        sched.contexts[idx] = ctx;
    }
}

/// Return the kernel stack top and CR3 for `pid`. Used by the
/// context switch to set TSS.RSP0 and CR3.
pub fn switch_target(pid: u64) -> Option<(u64, u64)> {
    let sched = SCHEDULER.lock();
    sched
        .tasks
        .iter()
        .find(|t| t.id == pid)
        .map(|t| (t.kernel_stack_top, t.cr3))
}

/// Spawn a new (kernel-side bookkeeping) task. This is the
/// Phase 1 surface kept for backward compat with `ps`/`spawn`.
pub fn spawn(name: String, priority: Priority) -> u64 {
    spawn_internal(name, priority, Vec::new())
}

pub fn spawn_with_capabilities(
    name: String,
    priority: Priority,
    capabilities: &[String],
) -> Result<u64, String> {
    for capability in capabilities {
        if !crate::security::can_delegate(capability) {
            return Err(alloc::format!("capability is not delegatable: {}", capability));
        }
    }
    Ok(spawn_internal(name, priority, capabilities.to_vec()))
}

fn spawn_internal(name: String, priority: Priority, capabilities: Vec<String>) -> u64 {
    let id = {
        let mut sched = SCHEDULER.lock();
        let mut task = Task::new(name, priority);
        // The bookkeeping counter can run into ids already taken by ring-3
        // processes (user pids grow from 1 into this range). A duplicate id
        // would make every `find(|t| t.id == pid)` hit the wrong task, and a
        // userspace model registered under it would lend its capabilities
        // to the live process, so skip ids already present.
        while sched.tasks.iter().any(|t| t.id == task.id) {
            task.id = Task::new(String::new(), priority).id;
        }
        task.capabilities = capabilities;
        let id = task.id;
        push_task_locked(&mut sched, task);
        id
    };

    crate::logging::audit::log_event(
        crate::logging::audit::AuditEvent::ProcessSpawned,
        "Task spawned",
    );
    id
}

/// State of task `pid`, if the scheduler knows it.
pub fn task_state(pid: u64) -> Option<TaskState> {
    SCHEDULER.lock().tasks.iter().find(|t| t.id == pid).map(|t| t.state)
}

/// Self-test support (`irq-alloc`): put the bookkeeping task `pid` to sleep
/// until tick `wake_at`. Returns true if `tick` had woken it since the last
/// call. Never use on a task that can be resumed.
pub fn selftest_park(pid: u64, wake_at: u64) -> bool {
    let mut sched = SCHEDULER.lock();
    let mut was_woken = false;
    if let Some(task) = sched.tasks.iter_mut().find(|t| t.id == pid) {
        was_woken = task.state == TaskState::Ready;
        task.state = TaskState::Blocked;
        task.wake_at = wake_at;
    }
    for q in sched.run_queues.iter_mut() {
        q.retain(|p| *p != pid);
    }
    was_woken
}

pub fn kill(id: u64) -> bool {
    let killed = {
        let mut sched = SCHEDULER.lock();
        let mut killed = false;
        for task in sched.tasks.iter_mut() {
            if task.id == id {
                task.state = TaskState::Dead;
                task.time_remaining = 0;
                killed = true;
                break;
            }
        }
        if killed {
            // Drain the pid from every run-queue so schedule_next
            // can never hand the CPU to a dead task.
            for q in sched.run_queues.iter_mut() {
                q.retain(|p| *p != id);
            }
        }
        killed
    };

    if killed {
        record_exit(id, 137); // 128 + SIGKILL, by convention
        if CURRENT_PID.load(Ordering::SeqCst) == id {
            CURRENT_PID.store(0, Ordering::SeqCst);
        }
        crate::logging::audit::log_event(
            crate::logging::audit::AuditEvent::ProcessKilled,
            "Task marked dead",
        );
    }

    killed
}

pub fn list_tasks() -> Vec<Task> {
    let sched = SCHEDULER.lock();
    sched.tasks.iter().cloned().collect()
}

/// Capability strings held by the task `pid`, if it exists.
pub fn capabilities_of(pid: u64) -> Option<Vec<String>> {
    let sched = SCHEDULER.lock();
    sched
        .tasks
        .iter()
        .find(|t| t.id == pid)
        .map(|t| t.capabilities.clone())
}

/// Mirror of `Scheduler::total_ticks`, written by `tick()` while it holds the
/// scheduler lock. Reading it needs no lock, so the keyboard and mouse
/// interrupt handlers (which timestamp events through `total_ticks()`) can no
/// longer spin forever on SCHEDULER when they interrupt a kernel task (the
/// desktop loop, the shell's `ps`) that holds it with interrupts enabled.
static TOTAL_TICKS: AtomicU64 = AtomicU64::new(0);

pub fn total_ticks() -> u64 {
    TOTAL_TICKS.load(Ordering::SeqCst)
}

/// How long a confirmation prompt waits for the operator (set in
/// `syscall::dispatch_for_process`).
pub const CONFIRMATION_TIMEOUT_MS: u64 = 5000;

pub fn active_task_count() -> usize {
    let sched = SCHEDULER.lock();
    sched.tasks.iter().filter(|t| t.state != TaskState::Dead).count()
}

/// Pids of every task currently in the `Dead` state. Used by the
/// process reaper to know which address spaces to free.
pub fn dead_pids() -> Vec<u64> {
    let sched = SCHEDULER.lock();
    sched
        .tasks
        .iter()
        .filter(|t| t.state == TaskState::Dead)
        .map(|t| t.id)
        .collect()
}

/// Leave the address space whose L4 is `l4_phys` if the CPU is running on it,
/// by switching to the boot page tables. Called before that address space is
/// freed.
pub fn leave_address_space(l4_phys: u64) {
    let boot = BOOT_CR3.load(Ordering::SeqCst);
    if boot != 0 && boot != l4_phys && crate::memory::active_p4_phys().as_u64() == l4_phys {
        unsafe { load_cr3(boot) };
    }
}

/// Free the process records of every dead task except `keep` (the task whose
/// stack the caller is running on), then drop their scheduler entries.
/// `waitpid_current` and `reap_deferred` used to free one process and then
/// call `cleanup_dead_tasks`, which also removed every other dead task's
/// scheduler entry; `reap_dead` finds victims only through those entries, so
/// the other dead processes' frames, kernel stacks and sockets leaked.
pub fn reap_dead_except(keep: u64) {
    for pid in dead_pids() {
        if pid != keep {
            crate::process::drop_by_pid(pid);
        }
    }
    cleanup_dead_tasks_except(keep);
}

pub fn cleanup_dead_tasks() {
    cleanup_dead_tasks_except(u64::MAX);
}

fn cleanup_dead_tasks_except(keep: u64) {
    let mut sched = SCHEDULER.lock();
    // Walk both vectors in lock-step and drop dead entries.
    let mut i = 0;
    while i < sched.tasks.len() {
        if sched.tasks[i].state == TaskState::Dead && sched.tasks[i].id != keep {
            // Keep the lineage of a reaped user task for later revokes.
            if !sched.tasks[i].ancestors.is_empty() || sched.tasks[i].cr3 != 0 {
                let mut kept = EXITED_LINEAGE.lock();
                if kept.len() >= EXITED_LINEAGE_KEPT {
                    kept.pop_front();
                }
                kept.push_back((sched.tasks[i].id, sched.tasks[i].ancestors.clone()));
            }
            let ctx = sched.contexts.remove(i);
            if ctx.simd_state_ptr != 0 {
                unsafe { alloc::alloc::dealloc(ctx.simd_state_ptr as *mut u8, simd_layout()) };
            }
            sched.tasks.remove(i);
        } else {
            i += 1;
        }
    }
}

pub fn save_simd_state(pid: u64) {
    let sched = SCHEDULER.lock();
    if let Some(idx) = sched.tasks.iter().position(|t| t.id == pid) {
        let ptr = sched.contexts[idx].simd_state_ptr;
        if ptr != 0 {
            unsafe {
                if XSAVE_ACTIVE.load(Ordering::Relaxed) {
                    // Every component enabled in XCR0 (x87, SSE, AVX).
                    core::arch::asm!(
                        "xsave64 [{}]",
                        in(reg) ptr,
                        in("eax") u32::MAX,
                        in("edx") u32::MAX,
                    );
                } else {
                    core::arch::asm!(
                        "fxsave64 [{}]",
                        in(reg) ptr
                    );
                }
            }
        }
    }
}

// ============================================================================
// Context switch
// ============================================================================

/// Save the *outgoing* task's callee-saved registers into the
/// `TaskContext` whose address is in `rdi`, then load the
/// *incoming* task's callee-saved registers and iretq frame
/// from the `TaskContext` whose address is in `rsi`, and
/// iretq into it. The stack pointer for the incoming task is
/// taken from `rdx` (top of the incoming task's kernel stack).
///
/// This is the only piece of Phase 2 that touches raw
/// registers. It is `noreturn` — it pops the saved frame and
/// jumps to the new task, never returning to the Rust caller.
///
/// # Safety
///
/// Must be called from a context where the CPU is allowed to
/// iretq to the new task's frame (i.e. from the syscall
/// interrupt handler, with interrupts enabled). The caller
/// must have already updated TSS.RSP0 and CR3 for the
/// incoming task. `_out_ctx` must be a valid, non-null
/// pointer to a writable `TaskContext` (it is written to
/// even if the caller does not intend to resume the outgoing
/// task — the write is cheap and keeps the asm branch-free).
#[unsafe(naked)]
pub unsafe extern "C" fn context_switch_to(
    _out_ctx: *mut TaskContext,
    _in_ctx: *const TaskContext,
    _in_kernel_stack_top: u64,
) -> ! {
    // Register usage on entry (set by the Rust ABI for
    // `extern "C" fn`):
    //   rdi = _out_ctx
    //   rsi = _in_ctx
    //   rdx = _in_kernel_stack_top
    core::arch::naked_asm!(
        // Save the outgoing task's GPRs.
        "mov [rdi + 0x00], r15",
        "mov [rdi + 0x08], r14",
        "mov [rdi + 0x10], r13",
        "mov [rdi + 0x18], r12",
        "mov [rdi + 0x20], r11",
        "mov [rdi + 0x28], r10",
        "mov [rdi + 0x30], r9",
        "mov [rdi + 0x38], r8",
        "mov [rdi + 0x40], rbp",
        "mov [rdi + 0x48], rdi",
        "mov [rdi + 0x50], rsi",
        "mov [rdi + 0x58], rdx",
        "mov [rdi + 0x60], rcx",
        "mov [rdi + 0x68], rbx",
        "mov [rdi + 0x70], rax",
        
        // Switch to the incoming task's kernel stack.
        "mov rsp, rdx",
        
        // Restore the incoming task's vector state: XRSTOR of every XCR0
        // component when AVX is enabled (FXRSTOR left the YMM upper halves
        // of the previous task in place), FXRSTOR otherwise. rax, rcx and
        // rdx are reloaded from the context below.
        "mov rcx, [rsi + 0xA0]",
        "test rcx, rcx",
        "jz 9f",
        "cmp byte ptr [rip + {xsave_active}], 0",
        "je 8f",
        "mov eax, 0xFFFFFFFF",
        "mov edx, 0xFFFFFFFF",
        "xrstor64 [rcx]",
        "jmp 9f",
        "8:",
        "fxrstor64 [rcx]",
        "9:",
        
        // Push the incoming task's iretq frame on the new stack:
        //   RIP, CS, RFLAGS, RSP, SS
        "sub rsp, 0x28",
        "mov rax, [rsi + 0x78]",   // RIP
        "mov [rsp + 0x00], rax",
        "mov rax, [rsi + 0x80]",   // CS
        "mov [rsp + 0x08], rax",
        "mov rax, [rsi + 0x88]",   // RFLAGS
        "mov [rsp + 0x10], rax",
        "mov rax, [rsi + 0x90]",   // RSP
        "mov [rsp + 0x18], rax",
        "mov rax, [rsi + 0x98]",   // SS
        "mov [rsp + 0x20], rax",
        
        // Load the incoming task's GPRs.
        // We load rsi last to preserve the base pointer.
        "mov r15, [rsi + 0x00]",
        "mov r14, [rsi + 0x08]",
        "mov r13, [rsi + 0x10]",
        "mov r12, [rsi + 0x18]",
        "mov r11, [rsi + 0x20]",
        "mov r10, [rsi + 0x28]",
        "mov r9,  [rsi + 0x30]",
        "mov r8,  [rsi + 0x38]",
        "mov rbp, [rsi + 0x40]",
        "mov rbx, [rsi + 0x68]",
        "mov rcx, [rsi + 0x60]",
        "mov rdx, [rsi + 0x58]",
        "mov rdi, [rsi + 0x48]",
        "mov rax, [rsi + 0x70]",
        "mov rsi, [rsi + 0x50]",
        
        "iretq",
        xsave_active = sym XSAVE_ACTIVE,
    );
}


/// A process-wide scratch `TaskContext` used by the syscall
/// layer as the "outgoing" slot for `context_switch_to` when
/// the outgoing task is being reaped or re-queued and will
/// never be resumed. Lazily allocated on first use.
pub fn scratch_context() -> &'static mut TaskContext {
    use core::sync::atomic::{AtomicU64, Ordering};
    static SCRATCH: AtomicU64 = AtomicU64::new(0);
    let addr = SCRATCH.load(Ordering::SeqCst);
    if addr == 0 {
        let boxed: alloc::boxed::Box<TaskContext> =
            alloc::boxed::Box::new(TaskContext::new());
        let raw = alloc::boxed::Box::into_raw(boxed) as u64;
        SCRATCH.store(raw, Ordering::SeqCst);
        unsafe { &mut *(raw as *mut TaskContext) }
    } else {
        unsafe { &mut *(addr as *mut TaskContext) }
    }
}

// ============================================================================
// Exit status tracking
// ============================================================================

/// Physical address of the boot L4 frame, captured by `init()`.
/// The idle loop and the kernel return trampoline switch back to
/// this CR3 because the CR3 they are entered on may belong to a
/// process that is about to be reaped.
pub static BOOT_CR3: AtomicU64 = AtomicU64::new(0);

/// Exit codes of finished tasks, kept until `sys_waitpid` or the
/// reaper consumes them. Entries are (pid, parent_pid, code).
static EXIT_CODES: Mutex<Vec<(u64, u64, u32)>> = Mutex::new(Vec::new());

/// Children whose blocked parent already received the exit status directly
/// in its saved syscall frame. They cannot be dropped from `record_exit`
/// because that function still executes on the exiting child's kernel stack;
/// the next ring-3 syscall is the first universally safe reclamation point.
static DEFERRED_REAPS: Mutex<Vec<u64>> = Mutex::new(Vec::new());

/// Queue `pid` for `reap_deferred`, as the blocked-wait fast path does
/// (self-tests).
pub fn defer_reap(pid: u64) {
    let mut deferred = DEFERRED_REAPS.lock();
    if !deferred.contains(&pid) {
        deferred.push(pid);
    }
}

/// Packed (pid << 32 | code) of the most recent exit, displayed by
/// the kernel return trampoline. `u64::MAX` means "none pending".
static LAST_EXIT: AtomicU64 = AtomicU64::new(u64::MAX);

/// Record that `pid` finished with `code`. Idempotent per pid.
pub fn record_exit(pid: u64, code: u32) {
    let parent_id = {
        let sched = SCHEDULER.lock();
        sched.tasks.iter().find(|t| t.id == pid).and_then(|t| t.parent_id).unwrap_or(0)
    };
    
    let mut codes = EXIT_CODES.lock();
    if !codes.iter().any(|(p, _, _)| *p == pid) {
        if codes.len() >= 128 {
            codes.remove(0);
        }
        codes.push((pid, parent_id, code));
    }
    LAST_EXIT.store((pid << 32) | code as u64, Ordering::SeqCst);

    // Wake waiting parent if active. A blocked wait consumes the exit status
    // immediately through the restored RAX, so do not leave a second waitable
    // zombie record behind.
    if wake_waiting_parent(pid, parent_id, code) {
        codes.retain(|(child, _, _)| *child != pid);
    }
    drop(codes);
    // A gate with pending two-step state drops the exited pid's entries
    // (order gate design 6.3, revision 4): the XRPL nonce table.
    crate::ledger::on_process_exit(pid);
}

fn wake_waiting_parent(child_pid: u64, parent_pid: u64, code: u32) -> bool {
    if parent_pid == 0 {
        return false;
    }
    let mut sched = SCHEDULER.lock();
    let mut parent_idx = None;
    for (idx, task) in sched.tasks.iter().enumerate() {
        if task.id == parent_pid && task.state == TaskState::Blocked {
            if task.waiting_on_pid == Some(child_pid) || task.waiting_on_pid == Some(u64::MAX) {
                parent_idx = Some(idx);
                break;
            }
        }
    }
    
    if let Some(idx) = parent_idx {
        crate::serial_println!("[WAKE_PARENT] Waking parent pid={}, name={}, rip={:#x}, state={:?}, child_pid={}, exit_code={}", 
                               parent_pid, sched.tasks[idx].name, sched.contexts[idx].rip, sched.tasks[idx].state, child_pid, code);
        sched.tasks[idx].state = TaskState::Ready;
        sched.tasks[idx].waiting_on_pid = None;
        sched.contexts[idx].rax = code as u64;

        let pri = sched.tasks[idx].priority.index();
        let pid = sched.tasks[idx].id;
        if sched.can_resume(idx) && !sched.run_queues[pri].contains(&pid) {
            sched.run_queues[pri].push_back(pid);
        }
        let mut deferred = DEFERRED_REAPS.lock();
        if !deferred.contains(&child_pid) {
            deferred.push(child_pid);
        }
        true
    } else {
        crate::serial_println!("[WAKE_PARENT] Parent pid={} not found or not Blocked waiting for child_pid={}", parent_pid, child_pid);
        false
    }
}

/// Reclaim children whose exit status was delivered through the blocked-wait
/// fast path. Must be called only after switching away from the dead task.
pub fn reap_deferred(current_pid: u64) {
    let pending = {
        let mut deferred = DEFERRED_REAPS.lock();
        let mut ready = Vec::new();
        let mut keep = Vec::new();
        for pid in deferred.drain(..) {
            if pid == current_pid {
                keep.push(pid);
            } else {
                ready.push(pid);
            }
        }
        *deferred = keep;
        ready
    };
    if pending.is_empty() {
        return;
    }
    for pid in pending {
        crate::process::drop_by_pid(pid);
    }
    // Reap every other dead task too, so none is left without a scheduler
    // entry (see reap_dead_except).
    reap_dead_except(current_pid);
}

/// Exit code of `pid` if it has finished.
pub fn exit_status(pid: u64) -> Option<u32> {
    EXIT_CODES
        .lock()
        .iter()
        .find(|(p, _, _)| *p == pid)
        .map(|(_, _, c)| *c)
}

/// Exit status of any finished task, consuming the record.
pub fn take_any_exit_status() -> Option<(u64, u32)> {
    EXIT_CODES.lock().pop().map(|(pid, _, code)| (pid, code))
}

pub fn waitpid_current(target: u64) -> Result<Option<u32>, crate::syscall::SyscallStatus> {
    let current_pid = CURRENT_PID.load(Ordering::SeqCst);
    if current_pid == 0 {
        return Err(crate::syscall::SyscallStatus::InvalidArgument);
    }
    
    let mut codes = EXIT_CODES.lock();
    if target == u64::MAX {
        let found_idx = codes.iter().position(|(_, parent, _)| *parent == current_pid);
        if let Some(idx) = found_idx {
            let (_pid, _, code) = codes.remove(idx);
            drop(codes);
            reap_dead_except(current_pid);
            return Ok(Some(code));
        }
    } else {
        let found_idx = codes.iter().position(|(pid, parent, _)| *pid == target && *parent == current_pid);
        if let Some(idx) = found_idx {
            let (_pid, _, code) = codes.remove(idx);
            drop(codes);
            reap_dead_except(current_pid);
            return Ok(Some(code));
        }
    }
    drop(codes);
    
    // Not exited yet. Check if target is alive as a child of current_pid
    let mut sched = SCHEDULER.lock();
    let has_children = if target == u64::MAX {
        sched.tasks.iter().any(|t| t.parent_id == Some(current_pid) && t.state != TaskState::Dead)
    } else {
        sched.tasks.iter().any(|t| t.id == target && t.parent_id == Some(current_pid) && t.state != TaskState::Dead)
    };
    
    if !has_children {
        return Err(crate::syscall::SyscallStatus::InvalidArgument);
    }
    
    // Still running, block caller
    if let Some(task) = sched.tasks.iter_mut().find(|t| t.id == current_pid) {
        task.state = TaskState::Blocked;
        task.waiting_on_pid = Some(target);
        task.time_remaining = 0;
    }
    
    // Remove from run queues
    for q in sched.run_queues.iter_mut() {
        q.retain(|p| *p != current_pid);
    }
    
    CURRENT_PID.store(0, Ordering::SeqCst);
    Ok(None)
}

/// Take the most recent exit (pid, code) for display, clearing it.
pub fn take_last_exit() -> Option<(u64, u32)> {
    let packed = LAST_EXIT.swap(u64::MAX, Ordering::SeqCst);
    if packed == u64::MAX {
        return None;
    }
    Some((packed >> 32, (packed & 0xFFFF_FFFF) as u32))
}

/// True if any task is Blocked (sleeping). Used by the exit path to
/// decide between idling (a sleeper will wake) and returning to the
/// shell (nothing left to run).
pub fn has_blocked_tasks() -> bool {
    let sched = SCHEDULER.lock();
    sched.tasks.iter().any(|t| t.state == TaskState::Blocked)
}

/// True if the running task `pid` has exhausted its time slice and
/// should be preempted at the next syscall boundary.
pub fn should_preempt(pid: u64) -> bool {
    let sched = SCHEDULER.lock();
    sched
        .tasks
        .iter()
        .find(|t| t.id == pid)
        .map(|t| t.state == TaskState::Running && t.time_remaining == 0)
        .unwrap_or(false)
}

/// Claim the CPU for `pid` outside the normal `schedule_next` path
/// (used by the one-way `ring3` dispatch). Drains the pid from the
/// run-queues so a later `schedule_next` cannot re-enter the task
/// through its stale seeded context while it is already running.
pub fn claim_for_run(pid: u64) {
    let mut sched = SCHEDULER.lock();
    for q in sched.run_queues.iter_mut() {
        q.retain(|p| *p != pid);
    }
    if let Some(task) = sched.tasks.iter_mut().find(|t| t.id == pid) {
        task.state = TaskState::Running;
        task.time_remaining = TIME_SLICE_TICKS;
    }
    drop(sched);
    CURRENT_PID.store(pid, Ordering::SeqCst);
}

// ============================================================================
// Kernel-side execution targets: resume, idle, return-to-shell
// ============================================================================

const KERNEL_TASK_STACK_SIZE: usize = 32 * 1024;

/// In `.bss` with a guard page below it (`memory::kstack::GuardedStack`).
type KernelTaskStack = crate::memory::kstack::GuardedStack<KERNEL_TASK_STACK_SIZE>;

/// Stack for the idle loop that runs while every task is sleeping.
static mut IDLE_STACK: KernelTaskStack = KernelTaskStack::new();

/// Stack for the return-to-shell trampoline that runs after the last
/// user task exits.
static mut RETURN_STACK: KernelTaskStack = KernelTaskStack::new();

/// Stable slot for the *incoming* context of `context_switch_to`.
/// Must not alias the scratch (outgoing) slot: the switch asm writes
/// the outgoing registers before it reads the incoming ones, so using
/// one slot for both would corrupt the incoming image.
static mut RESUME_SLOT: TaskContext = TaskContext::new();

fn kernel_stack_top(stack: *mut KernelTaskStack) -> u64 {
    crate::memory::kstack::static_stack_bounds(stack as *const KernelTaskStack).1
}

/// (lowest, one past the highest) address of the idle and the return stack.
pub fn static_stack_bounds() -> [(u64, u64); 2] {
    [
        crate::memory::kstack::static_stack_bounds(&raw const IDLE_STACK),
        crate::memory::kstack::static_stack_bounds(&raw const RETURN_STACK),
    ]
}

unsafe fn load_cr3(phys: u64) {
    use x86_64::registers::control::Cr3;
    use x86_64::structures::paging::PhysFrame;
    use x86_64::PhysAddr;
    let (_, flags) = Cr3::read();
    let frame = PhysFrame::containing_address(PhysAddr::new(phys));
    Cr3::write(frame, flags);
}

/// Switch the CPU to the saved context of `pid` (which must already
/// be marked Running by `schedule_next`). Sets TSS.RSP0 and CR3 for
/// the target, then performs the iretq switch. Never returns.
///
/// # Safety
/// Must be called with interrupts disabled, from a context that will
/// never be resumed (the caller's stack frame is abandoned).
pub unsafe fn resume_task(pid: u64) -> ! {
    let (kstack, cr3) = switch_target(pid).expect("resume_task: pid not registered");
    let ctx = context_of(pid).expect("resume_task: pid has no saved context");
    #[cfg(feature = "sched-trace")]
    crate::serial_println!("[RESUME_TASK] Resuming pid={}, name={}, rip={:#x}, rsp={:#x}, rax={:#x}", pid, {
        let sched = SCHEDULER.lock();
        sched.tasks.iter().find(|t| t.id == pid).map(|t| t.name.clone()).unwrap_or_else(|| String::from("unknown"))
    }, ctx.rip, ctx.rsp, ctx.rax);
    crate::gdt::set_kernel_stack(VirtAddr::new(kstack));
    // Kernel tasks (shell, desktop, dashboard) are registered with cr3 = 0.
    // They used to keep whatever CR3 the previous task left loaded, often
    // a ring-3 process that had just exited; reaping that process then
    // freed the page tables the CPU was still walking, and the next
    // `AddressSpace::new` zeroed the recycled frame under the live CR3.
    // Run kernel tasks on the boot page tables instead.
    let target_cr3 = if cr3 != 0 { cr3 } else { BOOT_CR3.load(Ordering::SeqCst) };
    if target_cr3 != 0 {
        load_cr3(target_cr3);
    }
    let slot = &raw mut RESUME_SLOT;
    *slot = ctx;
    context_switch_to(scratch_context() as *mut TaskContext, slot, kstack);
}

/// Switch to a fresh ring-0 execution context running `entry` on the
/// given stack, on the boot CR3. Never returns.
unsafe fn switch_to_kernel_entry(entry: extern "C" fn() -> !, stack: *mut KernelTaskStack) -> ! {
    let top = kernel_stack_top(stack);
    let boot_cr3 = BOOT_CR3.load(Ordering::SeqCst);
    if boot_cr3 != 0 {
        load_cr3(boot_cr3);
    }
    crate::gdt::set_kernel_stack(VirtAddr::new(top));
    let slot = &raw mut RESUME_SLOT;
    *slot = TaskContext {
        r15: 0,
        r14: 0,
        r13: 0,
        r12: 0,
        r11: 0,
        r10: 0,
        r9: 0,
        r8: 0,
        rbp: 0,
        rdi: 0,
        rsi: 0,
        rdx: 0,
        rcx: 0,
        rbx: 0,
        rax: 0,
        rip: entry as u64,
        cs: crate::gdt::KERNEL_CODE_SELECTOR,
        rflags: 0x202, // IF=1
        rsp: top - 8,
        ss: crate::gdt::KERNEL_DATA_SELECTOR,
        simd_state_ptr: 0,
    };
    context_switch_to(scratch_context() as *mut TaskContext, slot, top);
}

/// Park the CPU until a sleeping task wakes. Never returns to the
/// caller; control continues in `idle_entry`.
///
/// # Safety
/// The caller's stack frame is abandoned.
pub unsafe fn enter_idle() -> ! {
    switch_to_kernel_entry(idle_entry, &raw mut IDLE_STACK);
}

/// Hand the CPU back to the shell after the last user task exits.
/// Never returns to the caller; control continues in
/// `kernel_return_entry`.
///
/// # Safety
/// The caller's stack frame is abandoned.
pub unsafe fn enter_kernel_return() -> ! {
    switch_to_kernel_entry(kernel_return_entry, &raw mut RETURN_STACK);
}

/// Idle loop: halt until an interrupt fires, then try to schedule.
/// The PIT tick moves sleeping tasks back to Ready, at which point
/// `schedule_next` finds them and we switch in. If every task dies
/// while we idle (e.g. killed from a fault handler), fall through to
/// the shell trampoline.
extern "C" fn idle_entry() -> ! {
    CURRENT_PID.store(0, Ordering::SeqCst);
    loop {
        x86_64::instructions::interrupts::enable_and_hlt();
        x86_64::instructions::interrupts::disable();
        if let Some(next) = schedule_next() {
            unsafe { resume_task(next) }
        }
        if !has_blocked_tasks() {
            kernel_return_entry();
        }
    }
}

/// Return-to-shell fallback: reap whatever died, report the exit, and
/// hand control back to the shell. `shell::run()` now resumes the
/// shell's own registered kernel task (see `register_kernel_task`) from
/// wherever it was last parked, rather than starting fresh - the shell
/// is a normal, always-in-the-run-queue-when-idle participant these
/// days, so in practice `schedule_next()` above usually finds and
/// resumes it directly the moment it becomes Ready, without ever
/// reaching this trampoline; this stays as a safety net for the
/// remaining edge case (death happening before the shell has reached
/// its own first safepoint).
extern "C" fn kernel_return_entry() -> ! {
    CURRENT_PID.store(0, Ordering::SeqCst);
    crate::process::reap_dead();
    if let Some((pid, code)) = take_last_exit() {
        crate::println!();
        crate::println!("[kernel] user process {} exited (code {})", pid, code);
    }
    x86_64::instructions::interrupts::enable();
    crate::shell::run()
}

/// Confirmation key pressed while the scheduler lock was busy; applied by the
/// next `tick()` (0 = none).
/// Packed as `(press_tick << 8) | key`.
static PENDING_CONFIRM_KEY: AtomicU64 = AtomicU64::new(0);

/// Wake the task blocked on confirmation, if any, with `key`.
/// Called from the keyboard interrupt. It must not spin on SCHEDULER: the
/// interrupted code may be a kernel task holding it with interrupts enabled,
/// and on one CPU that spin never ends. When the lock is busy the key is
/// parked and `tick()` applies it.
pub fn wake_confirmation_waiters(key: u8) -> bool {
    if key == 0 {
        return false;
    }
    let Some(mut sched) = SCHEDULER.try_lock() else {
        PENDING_CONFIRM_KEY.store((total_ticks() << 8) | key as u64, Ordering::SeqCst);
        return false;
    };
    wake_confirmation_waiters_locked(&mut sched, key, None)
}

/// `pressed_at`: for a parked key, the tick it was pressed at. A parked key
/// only answers a prompt that was already showing when it was pressed.
fn wake_confirmation_waiters_locked(sched: &mut Scheduler, key: u8, pressed_at: Option<u64>) -> bool {
    let mut woken_any = false;
    let mut task_idx = None;
    for (idx, task) in sched.tasks.iter().enumerate() {
        if task.state == TaskState::Blocked && task.blocked_on_confirmation {
            let prompt_tick = task
                .wake_at
                .saturating_sub(CONFIRMATION_TIMEOUT_MS / crate::interrupts::PIT_TICK_MS);
            if pressed_at.is_some_and(|tick| tick < prompt_tick) {
                break;
            }
            task_idx = Some(idx);
            break;
        }
    }
    
    if let Some(idx) = task_idx {
        // Only a trapped ring-3 call blocks here (`syscall::dispatch_gated`),
        // so a waiter should always be resumable. If one is not, answer it as
        // a denial and leave it out of the run queues (see `can_resume`).
        let resumable = sched.can_resume(idx);
        let task = &mut sched.tasks[idx];
        task.state = TaskState::Ready;
        task.blocked_on_confirmation = false;
        task.wake_at = u64::MAX;

        let approved = resumable && (key == b'y' || key == b'Y');
        if approved {
            task.confirmation_approved = true;
        } else {
            task.confirmation_denied = true;
        }

        let pri = task.priority.index();
        let pid = task.id;
        if resumable && !sched.run_queues[pri].contains(&pid) {
            sched.run_queues[pri].push_back(pid);
        }
        woken_any = true;
    }
    woken_any
}

/// Pid whose syscall entry has not yet been folded into its CPU count.
static SYSCALL_ENTERED: AtomicU64 = AtomicU64::new(0);

/// Called on every ring-3 syscall entry: the task left ring 3 of its own
/// accord, so its continuous run ends. Lock-free; `charge_user_tick` applies
/// it on the task's next charged tick.
pub fn note_syscall_entry(pid: u64) {
    SYSCALL_ENTERED.store(pid, Ordering::SeqCst);
}

/// Charge one timer tick that interrupted `pid` in ring 3 and enforce the
/// continuous-CPU quota. Returns true when the task was killed for it (the
/// caller must switch away). Ticks spent in the kernel on the task's behalf
/// are not charged.
pub fn charge_user_tick(pid: u64) -> bool {
    {
        // Interrupted ring 3, so no kernel code on this CPU holds the lock.
        let Some(mut sched) = SCHEDULER.try_lock() else { return false };
        let entered = SYSCALL_ENTERED.swap(0, Ordering::SeqCst) == pid;
        let Some(task) = sched.tasks.iter_mut().find(|t| t.id == pid) else { return false };
        if entered {
            task.quotas.used_cpu_ticks_continuous = 0;
        }
        task.quotas.used_cpu_ticks_continuous = task.quotas.used_cpu_ticks_continuous.saturating_add(1);
    }
    check_and_enforce_quotas(pid)
}

/// Continuous ring-3 ticks charged to `pid` (self-tests).
pub fn continuous_cpu_ticks(pid: u64) -> Option<u64> {
    SCHEDULER
        .lock()
        .tasks
        .iter()
        .find(|t| t.id == pid)
        .map(|t| t.quotas.used_cpu_ticks_continuous)
}

/// Check if the running task has exceeded its CPU continuous execution quota.
/// If it has, mark it as dead, and return true (so it can be context switched away).
pub fn check_and_enforce_quotas(pid: u64) -> bool {
    let mut sched = SCHEDULER.lock();
    if let Some(task) = sched.tasks.iter_mut().find(|t| t.id == pid) {
        if task.state == TaskState::Running {
            let continuous_exceeded = task.quotas.used_cpu_ticks_continuous > task.quotas.max_cpu_ticks_continuous;
            if continuous_exceeded {
                task.state = TaskState::Dead;
                task.time_remaining = 0;
                CURRENT_PID.store(0, Ordering::SeqCst);
                // Also remove it from run queues
                for q in sched.run_queues.iter_mut() {
                    q.retain(|p| *p != pid);
                }
                drop(sched);
                record_exit(pid, 140); // Exit code 140 for quota exceeded
                crate::logging::audit::log_event(
                    crate::logging::audit::AuditEvent::ProcessKilled,
                    "Task killed: continuous CPU quota exceeded",
                );
                return true;
            }
        }
    }
    false
}
