//! base64url without padding (RFC 4648 section 5), the encoding of the
//! signer's `signature` members, from `gate-core`. Used by the host-side
//! chain checks and by tests; the kernel receives signatures as raw bytes.

pub use gate_core::b64::*;
