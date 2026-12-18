// ============================================================================
// FerrumOS - Ledger serial port (COM2, 0x2F8)
// ============================================================================
// Design 8.4 (review M-8). The port now lives in `crate::gatekit::port`, which
// the order gate shares (order gate design 8.1); this module keeps the
// ledger's old paths. Behaviour is unchanged.
// ============================================================================

pub use crate::gatekit::port::{init, write_line, COM2_BASE};
