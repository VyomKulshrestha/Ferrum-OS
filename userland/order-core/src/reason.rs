//! Reason codes of the order gate (design 2.6, the only reason table since
//! revision 2) and the names of operator and boot records.

use gate_core::status::{
    ReasonCode, STATUS_INVALID_ARGUMENT, STATUS_OK, STATUS_PERMISSION_DENIED, STATUS_REFUSED,
};

/// Outcome of a call to 71, 73 or 74.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u32)]
pub enum Reason {
    Signed = 0,
    Applied = 1,
    Granted = 2,
    CapabilityMissing = 10,
    NoGrant = 11,
    SessionNone = 12,
    SessionThrottled = 13,
    ServiceDisabled = 14,
    ServiceClosed = 15,
    BadArgument = 20,
    BadSymbol = 21,
    BadSide = 22,
    BadQuantity = 25,
    BadPrice = 26,
    FieldNotAllowed = 27,
    BadCancelId = 28,
    CancelNotOwned = 29,
    BeaconInvalid = 30,
    BeaconStale = 31,
    ClockInconsistent = 32,
    ClockUnavailable = 33,
    PolicySymbol = 40,
    PolicyOrderType = 41,
    PolicyTif = 42,
    PolicyOrderVolume = 43,
    PolicyOrderValue = 44,
    PolicyCollar = 45,
    PolicyCapital = 46,
    PolicySellQty = 47,
    PolicyOrderRate = 48,
    PolicyMessageRate = 49,
    TightenLoosens = 50,
    GrantWider = 51,
    GrantDepth = 52,
    ProgramUnknown = 53,
    SpawnFailed = 54,
    IdTableFull = 60,
    ArithOverflow = 61,
    RngFailure = 70,
    InternalError = 71,
    ResourceLow = 72,
}

impl Reason {
    /// Every reason, in code order.
    pub const ALL: [Reason; 41] = [
        Reason::Signed,
        Reason::Applied,
        Reason::Granted,
        Reason::CapabilityMissing,
        Reason::NoGrant,
        Reason::SessionNone,
        Reason::SessionThrottled,
        Reason::ServiceDisabled,
        Reason::ServiceClosed,
        Reason::BadArgument,
        Reason::BadSymbol,
        Reason::BadSide,
        Reason::BadQuantity,
        Reason::BadPrice,
        Reason::FieldNotAllowed,
        Reason::BadCancelId,
        Reason::CancelNotOwned,
        Reason::BeaconInvalid,
        Reason::BeaconStale,
        Reason::ClockInconsistent,
        Reason::ClockUnavailable,
        Reason::PolicySymbol,
        Reason::PolicyOrderType,
        Reason::PolicyTif,
        Reason::PolicyOrderVolume,
        Reason::PolicyOrderValue,
        Reason::PolicyCollar,
        Reason::PolicyCapital,
        Reason::PolicySellQty,
        Reason::PolicyOrderRate,
        Reason::PolicyMessageRate,
        Reason::TightenLoosens,
        Reason::GrantWider,
        Reason::GrantDepth,
        Reason::ProgramUnknown,
        Reason::SpawnFailed,
        Reason::IdTableFull,
        Reason::ArithOverflow,
        Reason::RngFailure,
        Reason::InternalError,
        Reason::ResourceLow,
    ];

    /// The reason with this code, if any.
    pub fn from_code(code: u32) -> Option<Reason> {
        Reason::ALL.iter().copied().find(|r| *r as u32 == code)
    }

    /// Whether the outcome is a success (SIGNED, APPLIED, GRANTED).
    pub fn is_success(self) -> bool {
        matches!(self, Reason::Signed | Reason::Applied | Reason::Granted)
    }

    /// Whether this outcome writes no record (design 2.1: SERVICE_DISABLED
    /// and SERVICE_CLOSED).
    pub fn writes_no_record(self) -> bool {
        matches!(self, Reason::ServiceDisabled | Reason::ServiceClosed)
    }
}

impl ReasonCode for Reason {
    fn code(self) -> u32 {
        self as u32
    }

    fn name(self) -> &'static str {
        match self {
            Reason::Signed => "SIGNED",
            Reason::Applied => "APPLIED",
            Reason::Granted => "GRANTED",
            Reason::CapabilityMissing => "CAPABILITY_MISSING",
            Reason::NoGrant => "NO_GRANT",
            Reason::SessionNone => "SESSION_NONE",
            Reason::SessionThrottled => "SESSION_THROTTLED",
            Reason::ServiceDisabled => "SERVICE_DISABLED",
            Reason::ServiceClosed => "SERVICE_CLOSED",
            Reason::BadArgument => "BAD_ARGUMENT",
            Reason::BadSymbol => "BAD_SYMBOL",
            Reason::BadSide => "BAD_SIDE",
            Reason::BadQuantity => "BAD_QUANTITY",
            Reason::BadPrice => "BAD_PRICE",
            Reason::FieldNotAllowed => "FIELD_NOT_ALLOWED",
            Reason::BadCancelId => "BAD_CANCEL_ID",
            Reason::CancelNotOwned => "CANCEL_NOT_OWNED",
            Reason::BeaconInvalid => "BEACON_INVALID",
            Reason::BeaconStale => "BEACON_STALE",
            Reason::ClockInconsistent => "CLOCK_INCONSISTENT",
            Reason::ClockUnavailable => "CLOCK_UNAVAILABLE",
            Reason::PolicySymbol => "POLICY_SYMBOL",
            Reason::PolicyOrderType => "POLICY_ORDER_TYPE",
            Reason::PolicyTif => "POLICY_TIF",
            Reason::PolicyOrderVolume => "POLICY_ORDER_VOLUME",
            Reason::PolicyOrderValue => "POLICY_ORDER_VALUE",
            Reason::PolicyCollar => "POLICY_COLLAR",
            Reason::PolicyCapital => "POLICY_CAPITAL",
            Reason::PolicySellQty => "POLICY_SELL_QTY",
            Reason::PolicyOrderRate => "POLICY_ORDER_RATE",
            Reason::PolicyMessageRate => "POLICY_MESSAGE_RATE",
            Reason::TightenLoosens => "TIGHTEN_LOOSENS",
            Reason::GrantWider => "GRANT_WIDER",
            Reason::GrantDepth => "GRANT_DEPTH",
            Reason::ProgramUnknown => "PROGRAM_UNKNOWN",
            Reason::SpawnFailed => "SPAWN_FAILED",
            Reason::IdTableFull => "ID_TABLE_FULL",
            Reason::ArithOverflow => "ARITH_OVERFLOW",
            Reason::RngFailure => "RNG_FAILURE",
            Reason::InternalError => "INTERNAL_ERROR",
            Reason::ResourceLow => "RESOURCE_LOW",
        }
    }

    /// Design 2.1: 0 for SIGNED, APPLIED, GRANTED; -2 for
    /// CAPABILITY_MISSING; -3 for BAD_ARGUMENT; -8 for every other reason.
    fn status(self) -> i64 {
        match self {
            Reason::Signed | Reason::Applied | Reason::Granted => STATUS_OK,
            Reason::CapabilityMissing => STATUS_PERMISSION_DENIED,
            Reason::BadArgument => STATUS_INVALID_ARGUMENT,
            _ => STATUS_REFUSED,
        }
    }
}

/// Operator and boot record names (design 2.6, record only). The record's
/// `reason_code` member carries the name.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OpName {
    Boot,
    OpSessionOpen,
    OpSessionClose,
    OpReenable,
    OpRun,
    OpBeacon,
    OpBindKey,
    OpRtc,
    OpEnd,
    OpClose,
    OpPolicy,
    Revoke,
    CancelAll,
    AccountCheck,
}

impl OpName {
    /// The name written into `reason_code`.
    pub fn name(self) -> &'static str {
        match self {
            OpName::Boot => "BOOT",
            OpName::OpSessionOpen => "OP_SESSION_OPEN",
            OpName::OpSessionClose => "OP_SESSION_CLOSE",
            OpName::OpReenable => "OP_REENABLE",
            OpName::OpRun => "OP_RUN",
            OpName::OpBeacon => "OP_BEACON",
            OpName::OpBindKey => "OP_BIND_KEY",
            OpName::OpRtc => "OP_RTC",
            OpName::OpEnd => "OP_END",
            OpName::OpClose => "OP_CLOSE",
            OpName::OpPolicy => "OP_POLICY",
            OpName::Revoke => "REVOKE",
            OpName::CancelAll => "CANCEL_ALL",
            OpName::AccountCheck => "ACCOUNT_CHECK",
        }
    }
}
