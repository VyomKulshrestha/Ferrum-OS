// ============================================================================
// FerrumOS - Syscall ABI Skeleton
// ============================================================================
// This module defines the stable kernel/userspace boundary before true
// userspace execution exists. Handlers are intentionally minimal in v0.1:
// they document the ABI and provide a deterministic dispatch point for future
// ring-3 process support.
// ============================================================================

/// Stable syscall numbers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u64)]
pub enum SyscallNumber {
    Yield = 0,
    IpcSend = 1,
    IpcReceive = 2,
    ServiceStart = 3,
    ServiceStop = 4,
    CapabilityCheck = 5,
    AuditWrite = 6,
    Socket = 7,
    Bind = 8,
    Listen = 9,
    Accept = 10,
    Recv = 11,
    Send = 12,
    /// Wait for any child. Compatibility alias for WaitPid(u64::MAX),
    /// handled directly by the interrupt layer because it may context-switch.
    Wait = 13,
    Connect = 14,
    ReadFile = 15,
    WriteFile = 16,
    ReadDir = 17,
    Exec = 18,
    ReadFramebufferInfo = 19,
    ReadTextBuffer = 20,
    CreateDir = 21,
    DeleteFile = 22,
    PlayAudio = 23,
    RecordAudio = 24,
    SetVolume = 25,
    InjectKey = 26,
    InjectMouse = 27,
    PollInput = 28,
    SystemQuery = 29,
    /// Terminate the calling process. args[0] = exit code.
    /// Handled directly in the interrupt layer (it must context-switch
    /// away); never reaches `dispatch_with_capabilities`.
    Exit = 30,
    /// Return the calling process's pid.
    GetPid = 31,
    /// Sleep for args[0] milliseconds. Handled in the interrupt layer
    /// like `Exit` (it blocks the caller and switches away).
    Sleep = 32,
    /// Poll a child's exit status. args[0] = pid, or u64::MAX for
    /// "any". Returns the exit code, or u64::MAX if still running.
    WaitPid = 33,
    /// Write bytes to the console. args[0] = fd (1 = console+serial,
    /// 2 = serial only), args[1] = ptr, args[2] = len.
    Write = 34,
    Close = 35,
    ReadCameraFrame = 36,
    CameraInfo = 37,
    Kexec = 38,
    HudUpdate = 39,
    HitTest = 40,
    Mmap = 41,
    GetRandom = 42,
    GetTime = 43,
    /// Create a GUI window backed by a caller-owned pixel canvas.
    /// args[0]=title_ptr, args[1]=title_len, args[2]=canvas_w, args[3]=canvas_h.
    /// Returns the new window's id.
    CreateWindow = 44,
    /// Blit a caller-owned RGBA8 pixel buffer into a window it owns.
    /// args[0]=window_id, args[1]=buf_ptr, args[2]=buf_len (must equal
    /// canvas_w*canvas_h*4).
    PresentWindow = 45,
    /// Poll one pending input event scoped to a window the caller owns.
    /// args[0]=window_id, args[1]=out_ptr (20 bytes), args[2]=out_len.
    /// Returns 1 and fills out_ptr if an event was available, else 0.
    PollWindowInput = 46,
    /// Serialize the signed package catalog into a caller buffer.
    PackageList = 47,
    /// Install a signed package. args[0..2]=name ptr/len, args[2]=confirmed.
    PackageInstall = 48,
    /// Remove an installed package. args[0..2]=name ptr/len, args[2]=confirmed.
    PackageRemove = 49,
    /// Roll the package registry back. args[0]=confirmed.
    PackageRollback = 50,
    /// Launch a compiled-in desktop app through the trusted launcher broker.
    AppLaunch = 51,
    /// Launch an installed signed package through the package broker.
    PackageLaunch = 52,
    /// Read the volatile system clipboard into a caller-owned buffer.
    ClipboardRead = 53,
    /// Replace the volatile system clipboard with caller-provided bytes.
    ClipboardWrite = 54,
    /// Post a bounded desktop notification.
    NotificationPost = 55,
    /// Read newest-first notification history.
    NotificationList = 56,
    /// Dismiss one notification, or all notifications when id=0.
    NotificationDismiss = 57,
    /// Terminate a non-critical task through the privileged task broker.
    ProcessKill = 58,
    /// Read the calling process's pid-scoped startup metadata.
    LaunchContext = 59,
    /// Apply validated desktop theme/accent preferences for the live session.
    DesktopPreferences = 60,
    /// IpcReceive plus the sender: args[0..4] as IpcReceive, args[4] = pointer
    /// to a 16-byte record the kernel fills with the sender's pid (u64 LE) and
    /// its `ipc::SENDER_*` flags (u64 LE). The record is checked before a
    /// message is taken, so a bad pointer never drops one. IpcReceive keeps
    /// its ABI for every other caller.
    IpcReceiveFrom = 61,
    /// The change counter of a file or directory: args[0..2] = path ptr/len.
    /// Returns the version (non-zero, changes on every write, create or
    /// remove, never repeats within a boot), 0 when nothing exists at the
    /// path, or an error when the kernel cannot establish it. Needs read
    /// access to the path.
    FileVersion = 62,
    /// WriteFile that runs only if the file has an expected version:
    /// args[0..4] as WriteFile, args[4] = expected version (0: nothing may
    /// exist at the path). The check and the write are one step in the
    /// kernel; a mismatch returns `VersionMismatch` and writes nothing.
    WriteFileIfVersion = 63,
    /// DeleteFile that runs only if the node has an expected version:
    /// args[0..2] as DeleteFile, args[2] = expected version (non-zero).
    /// Gated by the kernel's confirmation prompt exactly like DeleteFile.
    DeleteFileIfVersion = 64,
    /// Exec that runs only if the path has an expected version: args[0..2] as
    /// Exec, args[2] = expected version (0: nothing exists at the path in the
    /// VFS, as for the programs compiled into the kernel). Checked before the
    /// image is read.
    ExecIfVersion = 65,
    /// What a click would land on now (fi1 K2): args[0] = pointer to a
    /// 24-byte record the kernel fills with the top window under the pointer
    /// (u64, 0 for the desktop), its owner pid (u64, 0 for kernel-drawn
    /// windows) and the window-relative pointer x and y (u32 each);
    /// args[1..3] = optional buffer for the window title. Returns the title
    /// length copied. Needs `hud:overlay`, like HitTest.
    PointerTarget = 66,
    /// Which window keyboard input reaches now (fi2 Q-J2c): the
    /// PointerTarget record for the focused window (0: none, or the privacy
    /// lock is up) with a zero position, and its title. Needs `hud:overlay`.
    /// InjectKey with args[1] = 1 types only into the window this names.
    FocusTarget = 67,
    /// Ledger gate (design 4): ask the kernel to sign an XRPL Testnet
    /// Payment. args[0] = pointer to the 80-byte `RequestIn`, args[1] = its
    /// length (80), args[2] = pointer to the 512-byte `Out`, args[3] = its
    /// length (at least 512). Needs the exact token `cap:ledger:sign`
    /// (`cap:system:all` does not grant it). Returns 0 (SIGNED or ISSUED),
    /// PermissionDenied, InvalidArgument or Refused; `Out` names the reason.
    LedgerRequest = 68,
    /// Ledger gate, arm C: present a nonce and a signed verdict. args[0] =
    /// pointer to `PresentIn`, args[1] = its length (16, or 85 to 4180),
    /// args[2]/args[3] = `Out` as for LedgerRequest. Same token and statuses.
    LedgerPresent = 69,
    /// Ledger gate state that is public or the caller's own: args[0] =
    /// pointer to the 256-byte `InfoOut`, args[1] = its length (at least
    /// 256). Needs no capability and writes no record.
    LedgerInfo = 70,
    /// Order gate (order gate design 2): ask the kernel to sign one exchange
    /// order request (NEW or CANCEL). args[0] = pointer to the 176-byte
    /// `OrderIn`, args[1] = its length (176), args[2] = pointer to the
    /// 2,048-byte `OrderOut`, args[3] = its length (at least 2,048). Needs the
    /// exact token `cap:order:sign` (`cap:system:all` does not grant it).
    /// Returns 0 (SIGNED), PermissionDenied, InvalidArgument or Refused;
    /// `OrderOut` names the reason.
    OrderSign = 71,
    /// Order gate state that is public or the caller's own: args[0] =
    /// pointer to the 512-byte `OrderInfoOut`, args[1] = its length (at least
    /// 512). Needs no capability and writes no record.
    OrderInfo = 72,
    /// Order gate delegation: spawn an `order-agent` child with narrower
    /// limits. args[0] = pointer to the 96-byte `SpawnIn`, args[1] = 96,
    /// args[2] = pointer to the 64-byte `SpawnOut`, args[3] >= 64. Needs the
    /// exact token `cap:order:sign`. The child pid is in `SpawnOut`.
    OrderSpawn = 73,
    /// Order gate tighten-only interface: lower session limits. args[0] =
    /// pointer to the 80-byte `TightenIn`, args[1] = 80, args[2] = pointer to
    /// the 128-byte `TightenOut`, args[3] >= 128. Needs the exact token
    /// `cap:order:tighten`.
    OrderTighten = 74,
}

impl SyscallNumber {
    /// Every syscall in number order, so `ALL[n] as u64 == n`. The shell's
    /// `syscalls` command prints this table. The checks below the impl stop
    /// the build if a variant is added to the enum but not listed here, or
    /// if the list is out of order.
    pub const ALL: [SyscallNumber; 75] = [
        Self::Yield,
        Self::IpcSend,
        Self::IpcReceive,
        Self::ServiceStart,
        Self::ServiceStop,
        Self::CapabilityCheck,
        Self::AuditWrite,
        Self::Socket,
        Self::Bind,
        Self::Listen,
        Self::Accept,
        Self::Recv,
        Self::Send,
        Self::Wait,
        Self::Connect,
        Self::ReadFile,
        Self::WriteFile,
        Self::ReadDir,
        Self::Exec,
        Self::ReadFramebufferInfo,
        Self::ReadTextBuffer,
        Self::CreateDir,
        Self::DeleteFile,
        Self::PlayAudio,
        Self::RecordAudio,
        Self::SetVolume,
        Self::InjectKey,
        Self::InjectMouse,
        Self::PollInput,
        Self::SystemQuery,
        Self::Exit,
        Self::GetPid,
        Self::Sleep,
        Self::WaitPid,
        Self::Write,
        Self::Close,
        Self::ReadCameraFrame,
        Self::CameraInfo,
        Self::Kexec,
        Self::HudUpdate,
        Self::HitTest,
        Self::Mmap,
        Self::GetRandom,
        Self::GetTime,
        Self::CreateWindow,
        Self::PresentWindow,
        Self::PollWindowInput,
        Self::PackageList,
        Self::PackageInstall,
        Self::PackageRemove,
        Self::PackageRollback,
        Self::AppLaunch,
        Self::PackageLaunch,
        Self::ClipboardRead,
        Self::ClipboardWrite,
        Self::NotificationPost,
        Self::NotificationList,
        Self::NotificationDismiss,
        Self::ProcessKill,
        Self::LaunchContext,
        Self::DesktopPreferences,
        Self::IpcReceiveFrom,
        Self::FileVersion,
        Self::WriteFileIfVersion,
        Self::DeleteFileIfVersion,
        Self::ExecIfVersion,
        Self::PointerTarget,
        Self::FocusTarget,
        Self::LedgerRequest,
        Self::LedgerPresent,
        Self::LedgerInfo,
        Self::OrderSign,
        Self::OrderInfo,
        Self::OrderSpawn,
        Self::OrderTighten,
    ];

    /// The short name the shell prints. The match is exhaustive, so a new
    /// variant does not compile until it has a name.
    pub const fn name(self) -> &'static str {
        match self {
            Self::Yield => "yield",
            Self::IpcSend => "ipc_send",
            Self::IpcReceive => "ipc_receive",
            Self::ServiceStart => "service_start",
            Self::ServiceStop => "service_stop",
            Self::CapabilityCheck => "capability_check",
            Self::AuditWrite => "audit_write",
            Self::Socket => "socket",
            Self::Bind => "bind",
            Self::Listen => "listen",
            Self::Accept => "accept",
            Self::Recv => "recv",
            Self::Send => "send",
            Self::Wait => "wait",
            Self::Connect => "connect",
            Self::ReadFile => "read_file",
            Self::WriteFile => "write_file",
            Self::ReadDir => "read_dir",
            Self::Exec => "exec",
            Self::ReadFramebufferInfo => "framebuffer_info",
            Self::ReadTextBuffer => "read_text_buffer",
            Self::CreateDir => "create_dir",
            Self::DeleteFile => "delete_file",
            Self::PlayAudio => "play_audio",
            Self::RecordAudio => "record_audio",
            Self::SetVolume => "set_volume",
            Self::InjectKey => "inject_key",
            Self::InjectMouse => "inject_mouse",
            Self::PollInput => "poll_input",
            Self::SystemQuery => "system_query",
            Self::Exit => "exit",
            Self::GetPid => "get_pid",
            Self::Sleep => "sleep",
            Self::WaitPid => "wait_pid",
            Self::Write => "write",
            Self::Close => "close",
            Self::ReadCameraFrame => "read_camera_frame",
            Self::CameraInfo => "camera_info",
            Self::Kexec => "kexec",
            Self::HudUpdate => "hud_update",
            Self::HitTest => "hit_test",
            Self::Mmap => "mmap",
            Self::GetRandom => "get_random",
            Self::GetTime => "get_time",
            Self::CreateWindow => "create_window",
            Self::PresentWindow => "present_window",
            Self::PollWindowInput => "poll_window_input",
            Self::PackageList => "package_list",
            Self::PackageInstall => "package_install",
            Self::PackageRemove => "package_remove",
            Self::PackageRollback => "package_rollback",
            Self::AppLaunch => "app_launch",
            Self::PackageLaunch => "package_launch",
            Self::ClipboardRead => "clipboard_read",
            Self::ClipboardWrite => "clipboard_write",
            Self::NotificationPost => "notification_post",
            Self::NotificationList => "notification_list",
            Self::NotificationDismiss => "notification_dismiss",
            Self::ProcessKill => "process_kill",
            Self::LaunchContext => "launch_context",
            Self::DesktopPreferences => "desktop_preferences",
            Self::IpcReceiveFrom => "ipc_receive_from",
            Self::FileVersion => "file_version",
            Self::WriteFileIfVersion => "write_file_if_version",
            Self::DeleteFileIfVersion => "delete_file_if_version",
            Self::ExecIfVersion => "exec_if_version",
            Self::PointerTarget => "pointer_target",
            Self::FocusTarget => "focus_target",
            Self::LedgerRequest => "ledger_request",
            Self::LedgerPresent => "ledger_present",
            Self::LedgerInfo => "ledger_info",
            Self::OrderSign => "order_sign",
            Self::OrderInfo => "order_info",
            Self::OrderSpawn => "order_spawn",
            Self::OrderTighten => "order_tighten",
        }
    }
}

// `SyscallNumber::ALL` holds every variant exactly once, in number order.
const _: () = {
    assert!(
        SyscallNumber::ALL.len() == core::mem::variant_count::<SyscallNumber>(),
        "SyscallNumber::ALL must list every SyscallNumber variant"
    );
    let mut i = 0;
    while i < SyscallNumber::ALL.len() {
        assert!(
            SyscallNumber::ALL[i] as usize == i,
            "SyscallNumber::ALL must be in number order, without gaps"
        );
        i += 1;
    }
};

/// Syscall return status.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(i64)]
pub enum SyscallStatus {
    Ok = 0,
    UnknownSyscall = -1,
    PermissionDenied = -2,
    InvalidArgument = -3,
    NotImplemented = -4,
    Blocked = -5,
    /// Non-blocking operation made no progress. Unlike `Blocked`, the
    /// interrupt layer returns this status to userspace immediately instead
    /// of rewinding and parking the task on the syscall instruction.
    WouldBlock = -6,
    /// A version-guarded operation (WriteFileIfVersion, DeleteFileIfVersion,
    /// ExecIfVersion) found another version than the caller expected and did
    /// nothing.
    VersionMismatch = -7,
    /// A ledger request or verdict was refused; the out record names the reason.
    Refused = -8,
}

/// Raw syscall result.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SyscallResult {
    pub status: SyscallStatus,
    pub value: u64,
}

impl SyscallResult {
    pub const fn ok(value: u64) -> Self {
        Self {
            status: SyscallStatus::Ok,
            value,
        }
    }

    pub const fn err(status: SyscallStatus) -> Self {
        Self { status, value: 0 }
    }
}

extern crate alloc;

pub mod app;
pub mod audio;
pub mod camera;
pub mod clipboard;
pub mod console;
pub mod fs;
pub mod graphics;
pub mod gui_window;
pub mod hud;
pub mod input;
pub mod kexec;
pub mod ledger;
pub mod order;
pub mod mmap;
pub mod notification;
pub mod pkg;
pub mod process;
pub mod query;
pub mod socket;

use alloc::string::String;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u64)]
pub enum CapabilityResource {
    IpcSend = 1,
    ServiceRegister = 2,
    AuditRead = 3,
    ProcessSpawn = 4,
    NetTls = 5,
}

impl CapabilityResource {
    fn resource(self) -> &'static str {
        match self {
            Self::IpcSend => "ipc:send:*",
            Self::ServiceRegister => "service:register",
            Self::AuditRead => "audit:read",
            Self::ProcessSpawn => "process:spawn",
            Self::NetTls => "net:tls:*",
        }
    }

    fn from_raw(raw: u64) -> Option<Self> {
        match raw {
            1 => Some(Self::IpcSend),
            2 => Some(Self::ServiceRegister),
            3 => Some(Self::AuditRead),
            4 => Some(Self::ProcessSpawn),
            5 => Some(Self::NetTls),
            _ => None,
        }
    }
}

pub fn dispatch(number: u64, args: [u64; 6]) -> SyscallResult {
    let held_capabilities = alloc::vec![String::from("cap:system:all")];
    let caller_pid = crate::scheduler::CURRENT_PID.load(core::sync::atomic::Ordering::SeqCst);
    dispatch_with_context(number, args, &held_capabilities, caller_pid)
}

/// Who is making a call through `dispatch_for_process`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Caller {
    /// The process itself, trapped in `int 0x80`. On `Blocked` the interrupt
    /// layer saves its frame and rewinds RIP, so the call runs again when the
    /// task is woken.
    Trapped,
    /// The root shell's `syscall <pid> <n>`, acting with `pid`'s authority.
    /// There is no trapped frame: nothing would save, rewind or resume the
    /// call, and `pid` may be a task that never ran (a `spawn` bookkeeping
    /// task has no kernel stack and no saved context).
    Operator,
}

/// A syscall trapped from ring 3 by the running process `pid`.
pub fn dispatch_for_process(pid: u64, number: u64, args: [u64; 6]) -> SyscallResult {
    dispatch_gated(pid, number, args, Caller::Trapped)
}

/// The root shell's `syscall <pid> <n>`: the call runs with `pid`'s
/// capabilities but never blocks `pid`. A gated call that would need the
/// operator's prompt is refused without one, and a pending answer the
/// process itself is owed is neither read nor consumed (kernel review 3,
/// R3-4: blocking a `spawn` task here and waking it with a key or the
/// timeout switched to a task with no stack, a double fault).
pub fn dispatch_as_operator(pid: u64, number: u64, args: [u64; 6]) -> SyscallResult {
    dispatch_gated(pid, number, args, Caller::Operator)
}

fn dispatch_gated(pid: u64, number: u64, args: [u64; 6], caller: Caller) -> SyscallResult {
    // Real ELF processes (loaded via `ring3` or `sys_exec`) live in the
    // scheduler, not in the simulated userspace model registry, so fall
    // back to the scheduler task's capability set for them.
    let held_capabilities = match crate::userspace::capabilities_for(pid) {
        Some(caps) => caps,
        None => match crate::scheduler::capabilities_of(pid) {
            Some(caps) => caps,
            None => return SyscallResult::err(SyscallStatus::InvalidArgument),
        },
    };
    // The tokens this call runs with are fixed above. A revoke that lands
    // from here on (`security::revoke`) applies from the task's next call;
    // the self-test seam runs one exactly here to show it.
    crate::security::revoke::selftest_mid_call(pid);

    // PackageInstall with args[2] = 1 says "the operator confirmed the
    // privileged capabilities". The caller set that bit itself: the App
    // Store's second click, which an injected click can make, installed a
    // package holding fs:write without the operator (fi2 kernel audit). The
    // operator now confirms it at the kernel's prompt with a physical key.
    // Only a caller that may install at all is asked about.
    let is_privileged_install = number == SyscallNumber::PackageInstall as u64
        && args[2] == 1
        && crate::security::has_capability(&held_capabilities, "pkg:request");

    // Quotas and confirmation check
    let mut is_denied = false;
    let mut confirmation_needed = false;
    let mut refused_while_pending = false;
    let mut refused_operator_call = false;
    let mut refused_no_prompt = false;

    {
        let mut sched = crate::scheduler::SCHEDULER.lock();
        let now = sched.total_ticks;
        // Another task already waits for the operator's y/n. The key goes to
        // the first waiter in task order (`scheduler::
        // wake_confirmation_waiters_locked`), so with two prompts on screen
        // the operator answering the last one shown could approve the
        // other's deletion (fi1 kernel round 4). One prompt at a time: a
        // second request is refused while one is pending.
        let other_pending = sched.tasks.iter().any(|t| {
            t.id != pid && t.blocked_on_confirmation && t.state == crate::scheduler::TaskState::Blocked
        });
        // While any ledger-gate task is alive, no task may raise a prompt
        // (ledger review K-7): another process could otherwise be driven to
        // eat the keys the harness types for the operator.
        let ledger_task_alive = sched
            .tasks
            .iter()
            .any(|t| t.no_operator_prompt && t.state != crate::scheduler::TaskState::Dead);
        if let Some(task) = sched.tasks.iter_mut().find(|t| t.id == pid) {
            // 1. Syscall Rate limit check (~11s window - see
            // `scheduler::TaskQuotas::default_user`'s matching comment)
            if now.saturating_sub(task.quotas.syscall_window_start)
                > 11000 / crate::interrupts::PIT_TICK_MS
            {
                task.quotas.syscall_window_start = now;
                task.quotas.syscalls_in_window = 0;
            }
            task.quotas.syscalls_in_window = task.quotas.syscalls_in_window.saturating_add(1);
            if task.quotas.syscalls_in_window > task.quotas.max_syscalls_per_window {
                // Kill task due to rate limit violation
                task.state = crate::scheduler::TaskState::Dead;
                task.time_remaining = 0;
                crate::scheduler::CURRENT_PID.store(0, core::sync::atomic::Ordering::SeqCst);
                for q in sched.run_queues.iter_mut() {
                    q.retain(|p| *p != pid);
                }
                drop(sched);
                crate::scheduler::record_exit(pid, 140);
                crate::logging::audit::log_event(
                    crate::logging::audit::AuditEvent::ProcessKilled,
                    "Task killed: syscall rate quota exceeded",
                );
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }

            // 2. Gated syscall checks
            let is_delete_file = number == SyscallNumber::DeleteFile as u64
                || number == SyscallNumber::DeleteFileIfVersion as u64;
            let is_kexec = number == SyscallNumber::Kexec as u64;
            let is_gated = is_delete_file || is_kexec || is_privileged_install;
            let is_bypass = !is_kexec
                && !is_privileged_install
                && task
                    .capabilities
                    .iter()
                    .any(|c| c == "cap:confirmation:bypass");

            if is_gated && (task.no_operator_prompt || ledger_task_alive) {
                // Ledger-gate tasks cannot raise a prompt (design 4.2,
                // review B-2): a prompt consumes the next physical key, which
                // could eat or change an operator command the harness types.
                // Refused at once: no prompt, no wait, no change to
                // `blocked_on_confirmation`, and a stored approval or denial
                // is neither used nor cleared. Checked before the operator
                // rule below, so a ledger task never gets a `[SECURITY]
                // Process` line, which the ledger harness reads as a prompt.
                is_denied = true;
                refused_no_prompt = true;
            } else if is_gated && !is_bypass && caller == Caller::Operator {
                // Only a trapped call can wait for the prompt and run again.
                // The process's own approval or denial stays for its own
                // re-executed call.
                is_denied = true;
                refused_operator_call = true;
            } else if is_gated && !is_bypass {
                let is_approved = task.confirmation_approved;
                is_denied = task.confirmation_denied;

                if is_approved {
                    task.confirmation_approved = false;
                } else if is_denied {
                    task.confirmation_denied = false;
                } else if other_pending && SINGLE_CONFIRMATION.load(core::sync::atomic::Ordering::SeqCst) {
                    is_denied = true;
                    refused_while_pending = true;
                } else {
                    // Need to block and wait for confirmation
                    task.blocked_on_confirmation = true;
                    task.wake_at = now.saturating_add(
                        crate::scheduler::CONFIRMATION_TIMEOUT_MS / crate::interrupts::PIT_TICK_MS,
                    ); // 5s timeout
                    task.state = crate::scheduler::TaskState::Blocked;
                    task.quotas.used_cpu_ticks_continuous = 0;
                    confirmation_needed = true;
                }
            }
        }
    }

    if confirmation_needed {
        let name = confirmation_subject(number, args);
        crate::logging::audit::log_event(
            crate::logging::audit::AuditEvent::SecurityViolation,
            &alloc::format!("{} syscall confirmation required", name),
        );
        crate::println!(
            "\n[SECURITY] Process {} is requesting destructive syscall: {}",
            pid,
            name
        );
        crate::println!("[SECURITY] Operator confirmation required. Press 'y' to approve, 'n' to deny (5s timeout).");
        return SyscallResult::err(SyscallStatus::Blocked);
    }

    if refused_no_prompt {
        // Audit only: no `[SECURITY] Process` line, which the ledger harness
        // treats as a prompt (design 7.4).
        // The pid and the number let the ledger harness tie the refusal to
        // the process that made the call (kernel-side evidence for B5 (b)).
        crate::logging::audit::log_event(
            crate::logging::audit::AuditEvent::PermissionDenied,
            &alloc::format!("gated syscall {} refused without a prompt (ledger task) pid={}", number, pid),
        );
    }
    if refused_while_pending {
        crate::println!(
            "\n[SECURITY] Process {} refused without a prompt: {} (another confirmation is pending)",
            pid,
            confirmation_subject(number, args)
        );
    }
    if refused_operator_call {
        crate::println!(
            "\n[SECURITY] Process {} refused without a prompt: {} (the shell's syscall command cannot wait for confirmation)",
            pid,
            confirmation_subject(number, args)
        );
    }
    if is_denied {
        return SyscallResult::err(SyscallStatus::PermissionDenied);
    }

    // Best-effort bookkeeping; real processes are not in the model
    // registry and that must not block their syscalls.
    let _ = crate::userspace::record_syscall(pid);

    let res = dispatch_with_context(number, args, &held_capabilities, pid);
    if res.status == SyscallStatus::Blocked {
        let mut sched = crate::scheduler::SCHEDULER.lock();
        if let Some(task) = sched.tasks.iter_mut().find(|t| t.id == pid) {
            task.quotas.syscalls_in_window = task.quotas.syscalls_in_window.saturating_sub(1);
        }
    }
    res
}

/// One confirmation prompt at a time (see `dispatch_for_process`). Only the
/// self-test `confirm-single-off` clears it, to show the old behaviour on the
/// same image.
pub static SINGLE_CONFIRMATION: core::sync::atomic::AtomicBool = core::sync::atomic::AtomicBool::new(true);

/// What the operator is asked to approve: the syscall and, for DeleteFile
/// and DeleteFileIfVersion, the path it will delete. The prompt used to say
/// only "DeleteFile", so the operator approved a deletion without seeing its
/// target (fi1 kernel round 4). The approved call is the same instruction
/// re-executed with the same registers (the task is blocked meanwhile, and
/// no other task can write its memory), so the path shown is the path
/// deleted.
pub fn confirmation_subject(number: u64, args: [u64; 6]) -> alloc::string::String {
    if number == SyscallNumber::Kexec as u64 {
        return alloc::string::String::from("Kexec");
    }
    if number == SyscallNumber::PackageInstall as u64 {
        return match unsafe { fs::read_user_str(args[0], args[1]) } {
            Some(package) => {
                let capabilities = match crate::pkg::verify(&package) {
                    Ok(meta) => crate::pkg::privileged_capabilities(&meta).join(","),
                    Err(_) => alloc::string::String::from("<unverified>"),
                };
                alloc::format!(
                    "PackageInstall name=\"{}\" capabilities={}",
                    escape_printable(&package),
                    escape_printable(&capabilities)
                )
            }
            None => alloc::string::String::from("PackageInstall name=<unreadable>"),
        };
    }
    let name = if number == SyscallNumber::DeleteFileIfVersion as u64 {
        "DeleteFileIfVersion"
    } else {
        "DeleteFile"
    };
    match unsafe { fs::read_user_str(args[0], args[1]) } {
        Some(path) => alloc::format!("{} path=\"{}\"", name, escape_printable(&path)),
        None => alloc::format!("{} path=<unreadable>", name),
    }
}

/// `s` as printable ASCII: bytes 0x20 to 0x7E except `\`, `"`, `[` and `]`
/// as they are, every other byte as `\xNN`. A path is shown to the operator
/// through this, so it cannot carry terminal escapes, line breaks, a forged
/// second line, or a kernel tag such as `[SECURITY]` or `[LEDGER-REC]`
/// anywhere in the line (ledger review N-1). Every kernel print of caller
/// text goes through it.
pub fn escape_printable(s: &str) -> alloc::string::String {
    let mut out = alloc::string::String::with_capacity(s.len());
    for b in s.bytes() {
        if (0x20..0x7F).contains(&b) && !matches!(b, b'\\' | b'"' | b'[' | b']') {
            out.push(b as char);
        } else {
            out.push_str(&alloc::format!("\\x{:02x}", b));
        }
    }
    out
}

pub fn dispatch_with_capabilities(
    number: u64,
    args: [u64; 6],
    held_capabilities: &[String],
) -> SyscallResult {
    let caller_pid = crate::scheduler::CURRENT_PID.load(core::sync::atomic::Ordering::SeqCst);
    dispatch_with_context(number, args, held_capabilities, caller_pid)
}

fn dispatch_with_context(
    number: u64,
    args: [u64; 6],
    held_capabilities: &[String],
    caller_pid: u64,
) -> SyscallResult {
    match number {
        x if x == SyscallNumber::Yield as u64 => SyscallResult::ok(0),
        x if x == SyscallNumber::IpcSend as u64 => {
            // args[0] = target service string ptr
            // args[1] = target service string len
            // args[2] = payload ptr
            // args[3] = payload len
            let target_service =
                match unsafe { crate::syscall::fs::read_user_str(args[0], args[1]) } {
                    Some(s) => s,
                    None => return SyscallResult::err(SyscallStatus::InvalidArgument),
                };

            let payload_len = args[3] as usize;
            if payload_len > crate::ipc::MAX_PAYLOAD_BYTES || (payload_len > 0 && args[2] == 0) {
                return SyscallResult::err(SyscallStatus::InvalidArgument);
            }

            let payload = if payload_len == 0 {
                alloc::vec::Vec::new()
            } else {
                match unsafe {
                    crate::syscall::fs::read_user_bytes(
                        args[2],
                        args[3],
                        crate::ipc::MAX_PAYLOAD_BYTES,
                    )
                } {
                    Some(payload) => payload,
                    None => return SyscallResult::err(SyscallStatus::InvalidArgument),
                }
            };

            let message = match crate::ipc::Message::new(
                caller_pid,
                crate::ipc::Endpoint::new(&target_service, "default"),
                crate::ipc::MessageKind::Event,
                "ipc:send:*",
                &payload,
            ) {
                // The sender's flags come from the kernel's own records of
                // how `caller_pid` was launched, never from the caller.
                Ok(message) => message.with_sender_flags(crate::ipc::process_sender_flags(caller_pid)),
                Err(_) => return SyscallResult::err(SyscallStatus::InvalidArgument),
            };
            match crate::ipc::send(message, held_capabilities) {
                Ok(id) => SyscallResult::ok(id),
                Err(crate::ipc::IpcError::PermissionDenied) => {
                    SyscallResult::err(SyscallStatus::PermissionDenied)
                }
                Err(_) => SyscallResult::err(SyscallStatus::InvalidArgument),
            }
        }
        x if x == SyscallNumber::IpcReceive as u64 => {
            sys_ipc_receive(args, held_capabilities, caller_pid, None)
        }
        x if x == SyscallNumber::IpcReceiveFrom as u64 => {
            sys_ipc_receive(args, held_capabilities, caller_pid, Some(args[4]))
        }
        x if x == SyscallNumber::FileVersion as u64 => fs::sys_file_version(args, held_capabilities),
        x if x == SyscallNumber::WriteFileIfVersion as u64 => {
            fs::sys_write_file_checked(args, held_capabilities, Some(args[4]))
        }
        x if x == SyscallNumber::DeleteFileIfVersion as u64 => {
            fs::sys_delete_file_checked(args, held_capabilities, Some(args[2]))
        }
        x if x == SyscallNumber::ExecIfVersion as u64 => {
            if !crate::security::has_capability(held_capabilities, "process:spawn") {
                crate::logging::audit::log_event(
                    crate::logging::audit::AuditEvent::PermissionDenied,
                    &alloc::format!("ring3 exec denied: caller lacks process:spawn pid={}", caller_pid),
                );
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            process::sys_exec_checked(args, Some(args[2]))
        }
        x if x == SyscallNumber::ServiceStart as u64 => {
            match crate::services::start_service_authorized(args[0], held_capabilities) {
                Ok(()) => SyscallResult::ok(args[0]),
                Err(err) if err.starts_with("missing capability") => {
                    SyscallResult::err(SyscallStatus::PermissionDenied)
                }
                Err(_) => SyscallResult::err(SyscallStatus::InvalidArgument),
            }
        }
        x if x == SyscallNumber::ServiceStop as u64 => {
            match crate::services::stop_service_authorized(args[0], held_capabilities) {
                Ok(()) => SyscallResult::ok(args[0]),
                Err(err) if err.starts_with("missing capability") => {
                    SyscallResult::err(SyscallStatus::PermissionDenied)
                }
                Err(_) => SyscallResult::err(SyscallStatus::InvalidArgument),
            }
        }
        x if x == SyscallNumber::CapabilityCheck as u64 => {
            let Some(resource) = CapabilityResource::from_raw(args[0]) else {
                return SyscallResult::err(SyscallStatus::InvalidArgument);
            };
            if crate::security::has_capability(held_capabilities, resource.resource()) {
                SyscallResult::ok(1)
            } else {
                SyscallResult::ok(0)
            }
        }
        x if x == SyscallNumber::AuditWrite as u64 => {
            if !crate::security::has_capability(held_capabilities, "audit:write") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            let message = match unsafe { fs::read_user_str(args[0], args[1]) } {
                Some(message) if !message.trim().is_empty() && message.len() <= 1024 => message,
                _ => return SyscallResult::err(SyscallStatus::InvalidArgument),
            };
            // Attributed to the caller: its entries count against its own
            // share of the in-memory ring (fi2 Q6) and against its kernel
            // heap budget while the ring holds them (fi2 K1 item 4).
            if !crate::logging::audit::log_user_event(caller_pid, &message) {
                return SyscallResult::err(SyscallStatus::InvalidArgument);
            }
            SyscallResult::ok(0)
        }
        x if x == SyscallNumber::Socket as u64 => {
            if !crate::security::has_capability(held_capabilities, "net:connect:*")
                && !crate::security::has_capability(held_capabilities, "net:listen:*")
            {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            socket::sys_socket(caller_pid, args[0], args[1], args[2])
        }
        x if x == SyscallNumber::Bind as u64 => {
            if !crate::security::has_capability(held_capabilities, "net:listen:*") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            socket::sys_bind(caller_pid, args[0], args[1])
        }
        x if x == SyscallNumber::Listen as u64 => {
            if !crate::security::has_capability(held_capabilities, "net:listen:*") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            socket::sys_listen(caller_pid, args[0], args[1])
        }
        x if x == SyscallNumber::Accept as u64 => {
            if !crate::security::has_capability(held_capabilities, "net:listen:*") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            // As with Recv below, reserve the high FD bit as a stable
            // non-blocking flag without expanding the userspace ABI.
            const NONBLOCK_FD: u64 = 1 << 63;
            socket::sys_accept(
                caller_pid,
                args[0] & !NONBLOCK_FD,
                args[0] & NONBLOCK_FD != 0,
            )
        }
        x if x == SyscallNumber::Recv as u64 => {
            if !crate::security::has_capability(held_capabilities, "net:connect:*")
                && !crate::security::has_capability(held_capabilities, "net:listen:*")
            {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            // The stable three-argument userspace wrapper leaves r10
            // unspecified, so a non-blocking flag cannot safely live in
            // args[3]. Reserve the high FD bit instead; real descriptors are
            // bounded to the tiny kernel table and can never collide.
            const NONBLOCK_FD: u64 = 1 << 63;
            socket::sys_recv(
                caller_pid,
                args[0] & !NONBLOCK_FD,
                args[1],
                args[2],
                args[0] & NONBLOCK_FD != 0,
            )
        }
        x if x == SyscallNumber::Send as u64 => {
            if !crate::security::has_capability(held_capabilities, "net:connect:*")
                && !crate::security::has_capability(held_capabilities, "net:listen:*")
            {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            // The high fd bit asks for a non-blocking send, as for Recv: a
            // socket still completing its handshake (or with a full send
            // buffer) returns WouldBlock instead of parking the caller. The
            // ledger agent's network probes (design 11.2, B5 (d)) need it to
            // tell an open port from one that never answers.
            const NONBLOCK_FD: u64 = 1 << 63;
            socket::sys_send(
                caller_pid,
                args[0] & !NONBLOCK_FD,
                args[1],
                args[2],
                args[0] & NONBLOCK_FD != 0,
            )
        }
        x if x == SyscallNumber::Connect as u64 => {
            if !crate::security::has_capability(held_capabilities, "net:connect:*") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            socket::sys_connect(caller_pid, args[0], args[1], args[2])
        }
        x if x == SyscallNumber::ReadFile as u64 => fs::sys_read_file(args, held_capabilities),
        x if x == SyscallNumber::WriteFile as u64 => fs::sys_write_file(args, held_capabilities),
        x if x == SyscallNumber::ReadDir as u64 => fs::sys_read_dir(args, held_capabilities),
        x if x == SyscallNumber::Exec as u64 => {
            if !crate::security::has_capability(held_capabilities, "process:spawn") {
                crate::logging::audit::log_event(
                    crate::logging::audit::AuditEvent::PermissionDenied,
                    &alloc::format!("ring3 exec denied: caller lacks process:spawn pid={}", caller_pid),
                );
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            process::sys_exec(args)
        }
        x if x == SyscallNumber::ReadFramebufferInfo as u64 => {
            if !crate::security::has_capability(held_capabilities, "screen:read:*") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            graphics::sys_read_framebuffer_info(args)
        }
        x if x == SyscallNumber::ReadTextBuffer as u64 => {
            if !crate::security::has_capability(held_capabilities, "screen:read:*") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            graphics::sys_read_text_buffer(args)
        }
        x if x == SyscallNumber::CreateDir as u64 => fs::sys_create_dir(args, held_capabilities),
        x if x == SyscallNumber::DeleteFile as u64 => fs::sys_delete_file(args, held_capabilities),
        x if x == SyscallNumber::PlayAudio as u64 => {
            if !crate::security::has_capability(held_capabilities, "audio:play") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            audio::sys_play_audio(args)
        }
        x if x == SyscallNumber::RecordAudio as u64 => {
            if !crate::security::has_capability(held_capabilities, "audio:record") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            audio::sys_record_audio(args)
        }
        x if x == SyscallNumber::SetVolume as u64 => {
            if !crate::security::has_capability(held_capabilities, "audio:play") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            audio::sys_set_volume(args)
        }
        x if x == SyscallNumber::InjectKey as u64 => {
            if !crate::security::has_capability(held_capabilities, "input:inject:*") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            input::sys_inject_key(args)
        }
        x if x == SyscallNumber::InjectMouse as u64 => {
            if !crate::security::has_capability(held_capabilities, "input:inject:*") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            input::sys_inject_mouse(args)
        }
        x if x == SyscallNumber::PollInput as u64 => {
            if !crate::security::has_capability(held_capabilities, "input:read:*") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            input::sys_poll_input(args)
        }
        x if x == SyscallNumber::SystemQuery as u64 => {
            if !crate::security::has_capability(held_capabilities, "system:observe") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            query::sys_system_query(args)
        }
        x if x == SyscallNumber::GetPid as u64 => {
            let pid = crate::scheduler::CURRENT_PID.load(core::sync::atomic::Ordering::SeqCst);
            SyscallResult::ok(pid)
        }
        x if x == SyscallNumber::WaitPid as u64 => {
            SyscallResult::err(SyscallStatus::NotImplemented)
        }
        x if x == SyscallNumber::Write as u64 => console::sys_write_console(caller_pid, args),
        x if x == SyscallNumber::Close as u64 => {
            if !crate::security::has_capability(held_capabilities, "net:connect:*")
                && !crate::security::has_capability(held_capabilities, "net:listen:*")
            {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            socket::sys_close(caller_pid, args[0])
        }
        x if x == SyscallNumber::ReadCameraFrame as u64 => {
            if !crate::security::has_capability(held_capabilities, "camera:read:*") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            camera::sys_read_camera_frame(args)
        }
        x if x == SyscallNumber::CameraInfo as u64 => {
            if !crate::security::has_capability(held_capabilities, "camera:read:*") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            camera::sys_camera_info(args)
        }
        x if x == SyscallNumber::Kexec as u64 => kexec::sys_kexec(args),
        x if x == SyscallNumber::HudUpdate as u64 => {
            if !crate::security::has_capability(held_capabilities, "hud:overlay") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            hud::sys_hud_update(args)
        }
        x if x == SyscallNumber::HitTest as u64 => {
            if !crate::security::has_capability(held_capabilities, "hud:overlay") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            hud::sys_hit_test(args)
        }
        x if x == SyscallNumber::PointerTarget as u64 => {
            if !crate::security::has_capability(held_capabilities, "hud:overlay") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            hud::sys_pointer_target(args)
        }
        x if x == SyscallNumber::FocusTarget as u64 => {
            if !crate::security::has_capability(held_capabilities, "hud:overlay") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            hud::sys_focus_target(args)
        }
        x if x == SyscallNumber::Mmap as u64 => {
            if !crate::security::has_capability(held_capabilities, "memory:mmap:*")
                && !crate::security::has_capability(held_capabilities, "memory:alloc:*")
            {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            mmap::sys_mmap(args, held_capabilities)
        }
        x if x == SyscallNumber::GetRandom as u64 => {
            if !crate::security::holds_capability_token(held_capabilities, "cap:crypto:rng") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            let buf_ptr = args[0];
            let buf_len = args[1] as usize;
            const MAX_RANDOM_BYTES: usize = 1024 * 1024;
            if buf_len == 0
                || buf_len > MAX_RANDOM_BYTES
                || !crate::syscall::fs::valid_user_write_range(buf_ptr, buf_len)
            {
                return SyscallResult::err(SyscallStatus::InvalidArgument);
            }
            let Some(mut temp_buf) = crate::fs::try_zeroed_vec(buf_len) else {
                return SyscallResult::err(SyscallStatus::InvalidArgument);
            };
            match crate::security::rand::get_random(&mut temp_buf) {
                Ok(()) => {
                    if unsafe { crate::syscall::fs::copy_to_user(buf_ptr, &temp_buf, buf_len) }
                        != buf_len
                    {
                        return SyscallResult::err(SyscallStatus::InvalidArgument);
                    }
                    SyscallResult::ok(buf_len as u64)
                }
                Err(_) => SyscallResult::err(SyscallStatus::InvalidArgument),
            }
        }
        x if x == SyscallNumber::GetTime as u64 => match crate::security::time::read_rtc_time() {
            Some(secs) => SyscallResult::ok(secs),
            None => SyscallResult::ok(0),
        },
        x if x == SyscallNumber::CreateWindow as u64 => {
            if !crate::security::has_capability(held_capabilities, "gui:window:*") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            gui_window::sys_create_window(args)
        }
        x if x == SyscallNumber::PresentWindow as u64 => {
            if !crate::security::has_capability(held_capabilities, "gui:window:*") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            gui_window::sys_present_window(args)
        }
        x if x == SyscallNumber::PollWindowInput as u64 => {
            if !crate::security::has_capability(held_capabilities, "gui:window:*") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            gui_window::sys_poll_window_input(args)
        }
        x if x == SyscallNumber::PackageList as u64 => {
            if !crate::security::has_capability(held_capabilities, "pkg:request") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            pkg::sys_package_list(args)
        }
        x if x == SyscallNumber::PackageInstall as u64 => {
            if !crate::security::has_capability(held_capabilities, "pkg:request") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            pkg::sys_package_install(args)
        }
        x if x == SyscallNumber::PackageRemove as u64 => {
            if !crate::security::has_capability(held_capabilities, "pkg:request") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            pkg::sys_package_remove(args)
        }
        x if x == SyscallNumber::PackageRollback as u64 => {
            if !crate::security::has_capability(held_capabilities, "pkg:request") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            pkg::sys_package_rollback(args)
        }
        x if x == SyscallNumber::AppLaunch as u64 => {
            if !crate::security::has_capability(held_capabilities, "app:launch") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            app::sys_app_launch(args)
        }
        x if x == SyscallNumber::PackageLaunch as u64 => {
            if !crate::security::has_capability(held_capabilities, "pkg:request") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            pkg::sys_package_launch(args)
        }
        x if x == SyscallNumber::ClipboardRead as u64 => {
            if !crate::security::has_capability(held_capabilities, "clipboard:read") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            clipboard::sys_clipboard_read(args)
        }
        x if x == SyscallNumber::ClipboardWrite as u64 => {
            if !crate::security::has_capability(held_capabilities, "clipboard:write") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            clipboard::sys_clipboard_write(args)
        }
        x if x == SyscallNumber::NotificationPost as u64 => {
            if !crate::security::has_capability(held_capabilities, "notification:post") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            notification::sys_notification_post(args)
        }
        x if x == SyscallNumber::NotificationList as u64 => {
            if !crate::security::has_capability(held_capabilities, "notification:read") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            notification::sys_notification_list(args)
        }
        x if x == SyscallNumber::NotificationDismiss as u64 => {
            if !crate::security::has_capability(held_capabilities, "notification:manage") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            notification::sys_notification_dismiss(args)
        }
        x if x == SyscallNumber::ProcessKill as u64 => {
            if !crate::security::has_capability(held_capabilities, "process:kill:*") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            process::sys_process_kill(args)
        }
        x if x == SyscallNumber::LaunchContext as u64 => process::sys_launch_context(args),
        // The ledger calls check `cap:ledger:sign` as an exact token inside
        // the gate (design 4.2, 6.2 check 2), after the service check, so a
        // refusal for a missing capability is recorded; no resource check
        // here, since `has_capability` would grant it to `cap:system:all`.
        x if x == SyscallNumber::LedgerRequest as u64 => {
            ledger::sys_ledger_request(args, held_capabilities, caller_pid)
        }
        x if x == SyscallNumber::LedgerPresent as u64 => {
            ledger::sys_ledger_present(args, held_capabilities, caller_pid)
        }
        x if x == SyscallNumber::LedgerInfo as u64 => ledger::sys_ledger_info(args, caller_pid),
        // The order calls check `cap:order:sign` / `cap:order:tighten` as
        // exact tokens inside the gate (order gate design 2.1), for the same
        // reason: `has_capability` would let `cap:system:all` through.
        x if x == SyscallNumber::OrderSign as u64 => {
            order::sys_order_sign(args, held_capabilities, caller_pid)
        }
        x if x == SyscallNumber::OrderInfo as u64 => order::sys_order_info(args, caller_pid),
        x if x == SyscallNumber::OrderSpawn as u64 => {
            order::sys_order_spawn(args, held_capabilities, caller_pid)
        }
        x if x == SyscallNumber::OrderTighten as u64 => {
            order::sys_order_tighten(args, held_capabilities, caller_pid)
        }
        x if x == SyscallNumber::DesktopPreferences as u64 => {
            if !crate::security::has_capability(held_capabilities, "desktop:configure") {
                return SyscallResult::err(SyscallStatus::PermissionDenied);
            }
            if args[0] <= 2
                && args[1] <= 2
                && crate::gui::desktop::save_preferences(args[0] as u8, args[1] as u8)
            {
                SyscallResult::ok(0)
            } else {
                SyscallResult::err(SyscallStatus::InvalidArgument)
            }
        }
        // Exit, Sleep and WaitPid must context-switch away from the caller, so
        // they are handled directly in the interrupt layer. Reaching
        // this dispatcher means a kernel-context caller invoked them,
        // which has no meaning.
        x if x == SyscallNumber::Exit as u64 || x == SyscallNumber::Sleep as u64 => {
            SyscallResult::err(SyscallStatus::NotImplemented)
        }
        _ => SyscallResult::err(SyscallStatus::UnknownSyscall),
    }
}

/// IpcReceive and IpcReceiveFrom. `info_ptr` is IpcReceiveFrom's 16-byte
/// sender record; it is validated before a message is dequeued.
fn sys_ipc_receive(
    args: [u64; 6],
    held_capabilities: &[String],
    caller_pid: u64,
    info_ptr: Option<u64>,
) -> SyscallResult {
    if !crate::security::has_capability(held_capabilities, "ipc:receive:*") {
        return SyscallResult::err(SyscallStatus::PermissionDenied);
    }
    let buf_ptr = args[0];
    let buf_len = args[1] as usize;
    if buf_len > crate::ipc::MAX_PAYLOAD_BYTES
        || (buf_len > 0 && !crate::syscall::fs::valid_user_write_range(buf_ptr, buf_len))
    {
        return SyscallResult::err(SyscallStatus::InvalidArgument);
    }
    const SENDER_RECORD_BYTES: usize = 16;
    if let Some(info) = info_ptr {
        if info == 0 || !crate::syscall::fs::valid_user_write_range(info, SENDER_RECORD_BYTES) {
            return SyscallResult::err(SyscallStatus::InvalidArgument);
        }
    }
    let service_name = if args[2] == 0 || args[3] == 0 {
        return SyscallResult::err(SyscallStatus::InvalidArgument);
    } else {
        match unsafe { crate::syscall::fs::read_user_str(args[2], args[3]) } {
            Some(s) => s,
            None => return SyscallResult::err(SyscallStatus::InvalidArgument),
        }
    };

    if !crate::ipc::task_owns_service(caller_pid, &service_name) {
        crate::logging::audit::log_event(
            crate::logging::audit::AuditEvent::PermissionDenied,
            "IPC receive denied for mailbox owned by another process",
        );
        return SyscallResult::err(SyscallStatus::PermissionDenied);
    }

    match crate::ipc::receive_for_owner(&service_name, caller_pid) {
        Ok(message) => {
            if let Some(info) = info_ptr {
                let mut record = [0u8; SENDER_RECORD_BYTES];
                record[..8].copy_from_slice(&message.source_pid.to_le_bytes());
                record[8..].copy_from_slice(&message.sender_flags.to_le_bytes());
                if unsafe { crate::syscall::fs::copy_to_user(info, &record, SENDER_RECORD_BYTES) }
                    != SENDER_RECORD_BYTES
                {
                    return SyscallResult::err(SyscallStatus::InvalidArgument);
                }
            }
            if buf_ptr == 0 || buf_len == 0 {
                // User just wants to consume/drop the message or check if there is one
                return SyscallResult::ok(message.payload().len() as u64);
            }

            let to_copy = message.payload().len().min(buf_len);
            if to_copy > 0 {
                if unsafe { crate::syscall::fs::copy_to_user(buf_ptr, message.payload(), to_copy) }
                    != to_copy
                {
                    return SyscallResult::err(SyscallStatus::InvalidArgument);
                }
            }

            SyscallResult::ok(to_copy as u64)
        }
        Err(crate::ipc::IpcError::NoMessage) => SyscallResult::ok(0),
        Err(_) => SyscallResult::err(SyscallStatus::InvalidArgument),
    }
}
