extern crate alloc;

pub mod commands;
pub mod dashboard;
pub mod selftest;
pub mod selftest_k2;
pub mod selftest_k3;
pub mod selftest_k4;
pub mod selftest_k5;
pub mod selftest_p1;
pub mod selftest_k6;
pub mod selftest_ledger;
pub mod selftest_revoke;
pub mod selftest_revoke_extra;

use alloc::string::{String, ToString};
use core::sync::atomic::{AtomicU64, Ordering};
use crate::{print, println};
use crate::interrupts;

const MAX_INPUT_LENGTH: usize = 256;

/// Bytes the shell takes from the operator line (COM4) per loop turn, so a
/// flood from the host cannot keep it from the keyboard and the scheduler.
const OPERATOR_BYTES_PER_TURN: usize = 512;

/// The operator line in progress (order gate design 9.4).
struct OperatorLine {
    buf: String,
    too_long: bool,
    malformed: bool,
}

impl OperatorLine {
    /// Take one byte; on `\n` return the finished line's outcome.
    fn push(&mut self, b: u8) -> Option<Result<String, &'static str>> {
        match b {
            b'\n' => {
                let out = if self.too_long {
                    Err("TOO_LONG")
                } else if self.malformed {
                    Err("MALFORMED")
                } else {
                    let line = self.buf.trim_end_matches('\r').to_string();
                    if !line.starts_with("order ") {
                        Err("NOT_ORDER")
                    } else if !commands::session_is_root() {
                        Err("NOT_ROOT")
                    } else {
                        Ok(line)
                    }
                };
                self.buf.clear();
                self.too_long = false;
                self.malformed = false;
                Some(out)
            }
            b'\r' => None,
            0x20..=0x7E => {
                if self.buf.len() < MAX_INPUT_LENGTH {
                    self.buf.push(b as char);
                } else {
                    self.too_long = true;
                }
                None
            }
            _ => {
                self.malformed = true;
                None
            }
        }
    }
}

const SHELL_STACK_SIZE: usize = 64 * 1024;

/// In `.bss` with a guard page below it (`memory::kstack::GuardedStack`).
static mut SHELL_STACK: crate::memory::kstack::GuardedStack<SHELL_STACK_SIZE> =
    crate::memory::kstack::GuardedStack::new();

/// Pid of the shell's registered kernel task (see
/// `scheduler::register_kernel_task`). 0 until `run()`'s first call.
static SHELL_TASK_PID: AtomicU64 = AtomicU64::new(0);

fn shell_stack_top() -> u64 {
    static_stack_bounds().1
}

/// (lowest, one past the highest) address of the shell's stack.
pub fn static_stack_bounds() -> (u64, u64) {
    crate::memory::kstack::static_stack_bounds(&raw const SHELL_STACK)
}

/// Entered once at boot (`main.rs`) and, if every ring-3 process later
/// exits, again via `scheduler::enter_kernel_return`'s fallback.
///
/// Dispatches the interactive shell as a genuine scheduled kernel task
/// (see `scheduler::register_kernel_task`) instead of calling
/// `shell_entry` as a bare blocking loop. A plain `loop { ...; hlt; }`
/// here - which is what this used to be - meant `ring3 init` (and
/// `pkg run`, via `process::enter_registered`) permanently abandoned the
/// shell prompt one-way to give a freshly dispatched ring-3 process its
/// first CPU cycle (see `gui::run_desktop`'s doc for the full story of
/// this class of bug, first found and fixed for the desktop). Now that
/// the shell participates in the same round-robin as everything else,
/// `enter_registered` no longer needs to abandon it either - the shell
/// and any agent it starts genuinely coexist.
pub fn run() -> ! {
    let stack_top = shell_stack_top();
    let pid = SHELL_TASK_PID.load(Ordering::SeqCst);
    let pid = if pid == 0 {
        // `Normal`, matching heliox-daemon/init's own priority - NOT
        // `High`. `schedule_next` always picks from the highest
        // non-empty priority queue first; a High-priority shell that
        // re-queues itself into that same queue every time it's
        // preempted would permanently outrank and starve every
        // Normal-priority ring-3 task, the exact opposite of the
        // coexistence this is meant to enable (found via direct testing:
        // heliox-daemon never got a single CPU cycle with this at High).
        let id = crate::scheduler::register_kernel_task(
            "shell",
            crate::scheduler::Priority::Normal,
            stack_top,
            shell_entry as *const () as u64,
        );
        SHELL_TASK_PID.store(id, Ordering::SeqCst);
        id
    } else {
        pid
    };
    crate::scheduler::claim_kernel_task_for_run(pid);
    unsafe {
        crate::scheduler::resume_task(pid);
    }
}

/// The shell kernel task's actual entry point - see `run`. Unlike
/// `gui::desktop_entry`, this never gets a "reset to a clean entry
/// point" reopen: the shell has exactly one continuous lifetime for the
/// life of the OS, so `input_buffer` (and everything else here) safely
/// persists on this task's own dedicated stack across every
/// suspend/resume cycle, the same way any other preemptible task's
/// locals do.
extern "C" fn shell_entry() -> ! {
    interrupts::init_keyboard_queue();
    print_prompt();
    let mut input_buffer = String::with_capacity(MAX_INPUT_LENGTH);
    let my_pid = SHELL_TASK_PID.load(Ordering::SeqCst);
    crate::gatekit::port::init_com4();
    let mut operator = OperatorLine { buf: String::with_capacity(MAX_INPUT_LENGTH), too_long: false, malformed: false };

    loop {
        // The host-only operator line (order gate design 9.4): a line from
        // COM4 runs only if it starts with `order ` and the session is root;
        // it is echoed once on COM1 and runs through the same `execute` as a
        // typed line. Ring 3 cannot reach any UART (IOPL 0).
        for _ in 0..OPERATOR_BYTES_PER_TURN {
            let Some(b) = crate::gatekit::port::com4_try_read() else { break };
            match operator.push(b) {
                None => {}
                Some(Ok(line)) => {
                    println!();
                    println!("[OPERATOR] {}", line);
                    commands::execute(&line);
                    print_prompt();
                    print!("{}", input_buffer);
                }
                Some(Err(reason)) => {
                    // Order gate design revision 6 (9.4): the refusal goes to
                    // COM3 like every other `[ORDER] refused` line, so the
                    // verifier reads it with a receipt time; COM1 keeps it too.
                    let mut line = alloc::string::String::from("[ORDER] refused operator-line reason=");
                    line.push_str(reason);
                    crate::gatekit::port::write_line_com3(&line);
                    println!();
                    println!("{}", line);
                    print_prompt();
                    print!("{}", input_buffer);
                }
            }
        }
        // Drain every character currently queued, not just one, before
        // re-entering the safepoint: `yield_current_kernel_task` gives
        // this loop's `hlt` up to the scheduler on every single timer
        // tick regardless of whether more input is already waiting, so
        // reading one character per turn needlessly multiplies how many
        // preemption round-trips (and their interrupts-disabled windows,
        // during which a second PS/2 scancode can overwrite the
        // controller's single-byte buffer before the first is read - see
        // work.md's keyboard input integrity finding) a burst of typed
        // input has to survive to be seen intact.
        while let Some(ch) = interrupts::read_keyboard() {
            match ch {
                b'\n' => {
                    println!();
                    let command = input_buffer.trim().to_string();
                    match command.as_str() {
                        "shutdown" => {
                            crate::println!("Shutting down the system...");
                            crate::acpi::shutdown();
                        }
                        "reboot" => {
                            crate::println!("Rebooting the system...");
                            crate::acpi::reboot();
                        }
                        _ => {
                            if !command.is_empty() {
                                commands::execute(&command);
                            }
                        }
                    }
                    input_buffer.clear();
                    print_prompt();
                }
                0x08 => {
                    if !input_buffer.is_empty() {
                        input_buffer.pop();
                        crate::vga::WRITER.lock().backspace();
                    }
                }
                0x1B => {
                    input_buffer.clear();
                    println!();
                    print_prompt();
                }
                _ => {
                    if input_buffer.len() < MAX_INPUT_LENGTH {
                        input_buffer.push(ch as char);
                        print!("{}", ch as char);
                    }
                }
            }
        }
        crate::scheduler::enter_kernel_task_safepoint(my_pid);
        x86_64::instructions::interrupts::enable_and_hlt();
        crate::scheduler::leave_kernel_task_safepoint();
    }
}

fn print_prompt() {
    print!("FerrumOS:~$ ");
}
