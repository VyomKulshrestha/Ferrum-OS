// ============================================================================
// FerrumOS - the gates' serial port (COM2, 0x2F8)
// ============================================================================
// Ledger design 8.4 (review M-8), order gate design 8.1: the gate lines go to
// their own UART, used by nothing else. Ring 3 cannot reach it (Write serves
// fd 1 and 2, which go to COM1 and the screen; port I/O is closed to ring 3).
// Both gates write through this one lock, so a ledger line and an order line
// never interleave. The lock is taken with a spinning `lock()` even with
// interrupts off: no interrupt handler takes it, and kernel code is not
// preempted, so it is never held when a system call starts.
// ============================================================================

use lazy_static::lazy_static;
use spin::Mutex;
use uart_16550::SerialPort;

/// I/O base of COM2.
pub const COM2_BASE: u16 = 0x2F8;

lazy_static! {
    static ref COM2: Mutex<SerialPort> = {
        // Safety: 0x2F8 is the standard COM2 base; only this module touches it.
        let mut port = unsafe { SerialPort::new(COM2_BASE) };
        port.init();
        Mutex::new(port)
    };
}

/// Initialise COM2 (idempotent).
pub fn init() {
    lazy_static::initialize(&COM2);
}

/// Write `line` and a `\n` on COM2. Bytes outside printable ASCII are written
/// as `?`, so a line can never carry a second line or a control sequence;
/// every line the gates build is printable ASCII already.
pub fn write_line(line: &str) {
    let mut port = COM2.lock();
    for b in line.bytes() {
        let byte = if (0x20..0x7F).contains(&b) { b } else { b'?' };
        port.send_raw(byte);
    }
    port.send_raw(b'\n');
}
