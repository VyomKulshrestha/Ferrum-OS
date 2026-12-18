//! The action-type layer (order gate design 1.2): what one kind of signed
//! action (XRPL Payment, exchange order, ...) declares to the shared parts,
//! the reason-code trait, the system-call status values, the service state
//! and the exact capability test.

use alloc::string::String;

use crate::chain::RecordBody;

/// System-call status values, returned in `rax`.
pub const STATUS_OK: i64 = 0;
/// `PermissionDenied`.
pub const STATUS_PERMISSION_DENIED: i64 = -2;
/// `InvalidArgument`.
pub const STATUS_INVALID_ARGUMENT: i64 = -3;
/// `Refused`.
pub const STATUS_REFUSED: i64 = -8;

/// A reason code of one action type; codes and names are per type.
pub trait ReasonCode {
    /// The number written into the output structure.
    fn code(self) -> u32;
    /// The name written into records and harness reports.
    fn name(self) -> &'static str;
    /// The `rax` value for this outcome (one of the `STATUS_*` values).
    fn status(self) -> i64;
}

/// One kind of signed action.
pub trait ActionType {
    /// Reason enum of this type.
    type Reason: ReasonCode + Copy;
    /// Record schema of this type's chain.
    type Record: RecordBody;
    /// Exact capability token, e.g. `"cap:ledger:sign"`.
    const SIGN_TOKEN: &'static str;
    /// COM2 prefix of record lines; the record schema's own prefix.
    const REC_PREFIX: &'static str = <Self::Record as RecordBody>::REC_PREFIX;
    /// COM2 prefix of policy lines, e.g. `"[LEDGER-POLICY] "`.
    const POLICY_PREFIX: &'static str;
    /// COM2 prefix of head lines, e.g. `"[LEDGER-HEAD] "`.
    const HEAD_PREFIX: &'static str;
    /// First line of the signed head message, e.g. `"FERRUM-LEDGER-HEAD-V1"`.
    const HEAD_TAG: &'static str;
}

/// Whether the service still takes calls. `Closed` is final for the boot.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Service {
    /// Calls are decided.
    #[default]
    Open,
    /// Closed by the operator; every call is refused.
    Closed,
}

impl Service {
    /// Whether the service is closed.
    pub fn is_closed(self) -> bool {
        self == Service::Closed
    }
}

/// The exact-token test: `held` contains `token` verbatim. A wildcard such
/// as `cap:system:all` never counts.
pub fn holds_exact(held: &[String], token: &str) -> bool {
    held.iter().any(|c| c == token)
}
