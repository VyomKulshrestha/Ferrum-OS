// ============================================================================
// FerrumOS - the gates' serial ports: COM2 (0x2F8, ledger gate) and COM3
// (0x3E8, order gate)
// ============================================================================
// Ledger design 8.4 (review M-8): the gate lines go to their own UART, used by
// nothing else. Ring 3 cannot reach either port (Write serves fd 1 and 2,
// which go to COM1 and the screen; port I/O is closed to ring 3). Each gate
// has its own port, so the ledger gate's COM2 output stays byte for byte what
// the published ledger tools accept (coordinator decision of 18 December
// 2026): nothing of the order gate is ever written to COM2. Each lock is
// taken with a spinning `lock()` even with interrupts off: no interrupt
// handler takes it, and kernel code is not preempted, so it is never held
// when a system call starts.
// ============================================================================

use lazy_static::lazy_static;
use spin::Mutex;
use uart_16550::SerialPort;

/// I/O base of COM2 (ledger gate).
pub const COM2_BASE: u16 = 0x2F8;
/// I/O base of COM3 (order gate).
pub const COM3_BASE: u16 = 0x3E8;

lazy_static! {
    static ref COM2: Mutex<SerialPort> = {
        // Safety: 0x2F8 is the standard COM2 base; only this module touches it.
        let mut port = unsafe { SerialPort::new(COM2_BASE) };
        port.init();
        Mutex::new(port)
    };
    static ref COM3: Mutex<SerialPort> = {
        // Safety: 0x3E8 is the standard COM3 base; only this module touches it.
        let mut port = unsafe { SerialPort::new(COM3_BASE) };
        port.init();
        Mutex::new(port)
    };
}

/// Initialise COM2 (idempotent).
pub fn init() {
    lazy_static::initialize(&COM2);
}

/// Initialise COM3 (idempotent).
pub fn init_com3() {
    lazy_static::initialize(&COM3);
}

fn send(port: &mut SerialPort, line: &str) {
    for b in line.bytes() {
        let byte = if (0x20..0x7F).contains(&b) { b } else { b'?' };
        port.send_raw(byte);
    }
    port.send_raw(b'\n');
}

/// Write `line` and a `\n` on COM2 (ledger gate). Bytes outside printable
/// ASCII are written as `?`, so a line can never carry a second line or a
/// control sequence; every line the gates build is printable ASCII already.
pub fn write_line(line: &str) {
    send(&mut COM2.lock(), line);
}

/// Write `line` and a `\n` on COM3 (order gate), same rules.
pub fn write_line_com3(line: &str) {
    send(&mut COM3.lock(), line);
}
