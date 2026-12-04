// ============================================================================
// FerrumOS — Input Syscall Handlers
// ============================================================================
// Provides syscall interface for input injection (keyboard/mouse) and
// input event polling. Used by the heliox-daemon to automate user input.
//
// Syscalls:
//   InjectKey   = 26  — inject a keystroke (ASCII code)
//   InjectMouse = 27  — inject a mouse event (type, x/button, y/pressed)
//   PollInput   = 28  — poll pending input events
// ============================================================================

extern crate alloc;

use super::{SyscallResult, SyscallStatus};

/// Inject a keystroke as if typed on the keyboard.
///
/// args[0] = ASCII code of the key to press
/// args[1] = 0: unbound (as before). 1: bound to a window (fi2 Q-J2c):
///           args[2] = window id, args[3] = its owner pid, as FocusTarget
///           reports them. Refused with VersionMismatch (-7) unless that
///           window has keyboard focus now; the desktop drops the key if
///           focus moves before it is processed.
///
/// The key event goes into the input event queues (GUI windows and other
/// syscall-based consumers). It never reaches the kernel shell: keys injected
/// this way are kept out of the shell keyboard queue
/// (`input::INJECTING_AGENT_KEY`, `src/input/mod.rs`), because the shell runs
/// with the session's authority and is the operator channel of the ledger
/// gate (design 1, boundary 3).
pub fn sys_inject_key(args: [u64; 6]) -> SyscallResult {
    let ascii = args[0] as u8;

    if ascii == 0 {
        return SyscallResult::err(SyscallStatus::InvalidArgument);
    }

    match args[1] {
        0 => {}
        1 => {
            let target = crate::input::ClickTarget { window: args[2], owner: args[3], rel_x: 0, rel_y: 0 };
            if target.window == 0 || crate::gui::compositor::focus_target() != target {
                return SyscallResult::err(SyscallStatus::VersionMismatch);
            }
            crate::input::inject_key_on(ascii, target);
            return SyscallResult::ok(0);
        }
        _ => return SyscallResult::err(SyscallStatus::InvalidArgument),
    }

    use core::sync::atomic::Ordering;
    crate::input::INJECTING_AGENT_KEY.store(true, Ordering::SeqCst);
    crate::input::inject_key(ascii);
    crate::input::INJECTING_AGENT_KEY.store(false, Ordering::SeqCst);

    SyscallResult::ok(0)
}

/// Inject a mouse event.
///
/// args[0] = event_type:
///   0 = mouse move (args[1]=dx as i16, args[2]=dy as i16)
///   1 = mouse click (args[1]=button_id, args[2]=0)
///
/// For mouse move: dx/dy are signed displacements.
/// For mouse click: button_id 0=left, 1=right, 2=middle.
pub fn sys_inject_mouse(args: [u64; 6]) -> SyscallResult {
    let event_type = args[0];

    match event_type {
        0 => {
            // Mouse move
            let dx = args[1] as i16;
            let dy = args[2] as i16;
            crate::input::inject_mouse_move(dx, dy);
        }
        1 => {
            // Mouse click
            let button = args[1] as u8;
            if button > 2 {
                return SyscallResult::err(SyscallStatus::InvalidArgument);
            }
            crate::input::inject_mouse_click(button);
        }
        2 => {
            // Click bound to an approved target (fi1 K2): args[1] = button,
            // args[2] = window id, args[3] = its owner pid, args[4] =
            // window-relative x << 32 | y (PointerTarget's record). Refused
            // now if the pointer is not over exactly that; the desktop drops
            // it later if that changes before the click is processed.
            if args[1] > 2 {
                return SyscallResult::err(SyscallStatus::InvalidArgument);
            }
            let target = crate::input::ClickTarget {
                window: args[2],
                owner: args[3],
                rel_x: (args[4] >> 32) as u32,
                rel_y: args[4] as u32,
            };
            let (x, y) = {
                let cursor = crate::gui::cursor::CURSOR.lock();
                (cursor.x, cursor.y)
            };
            if crate::gui::compositor::pointer_target(x, y) != target {
                return SyscallResult::err(SyscallStatus::VersionMismatch);
            }
            crate::input::inject_mouse_click_on(args[1] as u8, target);
        }
        _ => {
            return SyscallResult::err(SyscallStatus::InvalidArgument);
        }
    }

    SyscallResult::ok(0)
}

/// Poll pending input events from the event queue.
///
/// args[0] = buf_ptr — pointer to user buffer for InputEvent structs
/// args[1] = buf_len — size of buffer in bytes
///
/// Each InputEvent is serialized as 16 bytes:
///   [0..3]  = event_type tag (0=KeyPress, 1=KeyRelease, 2=MouseMove, 3=MouseButton)
///   [4..7]  = param1 (ascii code, dx, or button_id)
///   [8..11] = param2 (0, dy, or pressed flag)
///   [12..15] = timestamp (lower 32 bits)
///
/// Returns the number of events written.
pub fn sys_poll_input(args: [u64; 6]) -> SyscallResult {
    let buf_ptr = args[0];
    let buf_len = args[1] as usize;

    if buf_len < 16 {
        return SyscallResult::err(SyscallStatus::InvalidArgument);
    }

    // Maximum events that fit in the buffer
    // The producer queue is fixed at 256 entries. Capping here avoids both
    // pointless range walks and oversized kernel allocations when a caller
    // advertises a huge buffer.
    let max_events = (buf_len / 16).min(256);
    let writable_len = max_events * 16;
    if !super::fs::valid_user_write_range(buf_ptr, writable_len) {
        return SyscallResult::err(SyscallStatus::InvalidArgument);
    }
    let mut bytes = alloc::vec::Vec::with_capacity(writable_len);

    // Drain into kernel-owned memory, then release the queue before crossing
    // into the process registry/user-copy path. This avoids nested locks and
    // lets hardware producers resume immediately.
    {
        let mut queue = crate::input::DAEMON_EVENT_QUEUE.lock();
        while bytes.len() / 16 < max_events {
            if let Some(event) = queue.pop() {
                // Serialize the event
                let (tag, p1, p2) = match event.event_type {
                    crate::input::InputEventType::KeyPress(ascii) => (0u32, ascii as u32, 0u32),
                    crate::input::InputEventType::KeyRelease(ascii) => (1u32, ascii as u32, 0u32),
                    crate::input::InputEventType::MouseMove(dx, dy) => {
                        (2u32, dx as u16 as u32, dy as u16 as u32)
                    }
                    crate::input::InputEventType::MouseButton(btn, pressed) => {
                        (3u32, btn as u32, pressed as u32)
                    }
                    crate::input::InputEventType::GestureEvent(gesture_id) => {
                        (4u32, gesture_id as u32, 0u32)
                    }
                };

                let mut encoded = [0u8; 16];
                for (index, value) in [tag, p1, p2, event.timestamp as u32].iter().enumerate() {
                    encoded[index * 4..index * 4 + 4].copy_from_slice(&value.to_le_bytes());
                }
                bytes.extend_from_slice(&encoded);
            } else {
                break;
            }
        }
    }

    if !bytes.is_empty()
        && unsafe { super::fs::copy_to_user(buf_ptr, &bytes, bytes.len()) } != bytes.len()
    {
        return SyscallResult::err(SyscallStatus::InvalidArgument);
    }

    SyscallResult::ok((bytes.len() / 16) as u64)
}
