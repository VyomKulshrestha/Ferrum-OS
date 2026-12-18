//! Reason codes of design section 6.5, with their numbers and names, and the
//! record-only names of operator and boot records.

/// Every outcome of `LedgerRequest` (68) and `LedgerPresent` (69). The
/// number goes into `Out.reason`; the name goes into records.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u32)]
pub enum Reason {
    /// Transaction signed and returned.
    Signed = 0,
    /// Arm C request accepted; `payment_hash` and nonce returned.
    Issued = 1,
    /// Caller lacks `cap:ledger:sign`.
    CapabilityMissing = 10,
    /// No arm selected.
    ArmOff = 11,
    /// `LedgerPresent` called in arm B.
    ArmMismatch = 12,
    /// Arm C with no signer selected.
    SignerUnset = 13,
    /// No key (RDRAND failed at boot); no record is written.
    ServiceDisabled = 14,
    /// After `ledger close`; no record is written.
    ServiceClosed = 15,
    /// Pointer, length, version, flags or reserved bytes wrong.
    BadArgument = 20,
    /// Destination not a valid classic address.
    BadDestination = 21,
    /// Amount 0 or above 10^17 drops.
    BadAmount = 22,
    /// Fee 0 or above 10^17 drops.
    BadFee = 23,
    /// Sequence 0.
    BadSequence = 24,
    /// LastLedgerSequence 0.
    BadLastLedger = 25,
    /// Destination equals the kernel's account.
    SelfPayment = 26,
    /// Amount above the ceiling.
    PolicyAmountCeiling = 30,
    /// Destination not on the allow list.
    PolicyDestination = 31,
    /// Fee above the fee ceiling.
    PolicyFeeCeiling = 32,
    /// Too many accepted requests in the rate window.
    PolicyRateLimit = 33,
    /// Pending table full, globally or for this pid.
    NonceTableFull = 40,
    /// Nonce never issued, or forgotten.
    NonceUnknown = 41,
    /// Nonce already presented.
    NonceSpent = 42,
    /// Nonce belongs to another process.
    NonceNotOwned = 43,
    /// Presented after the window.
    NonceExpired = 44,
    /// No verdict bytes.
    VerdictMissing = 50,
    /// Envelope, JSON or member types wrong.
    VerdictMalformed = 51,
    /// Ed25519 check failed.
    SignatureInvalid = 52,
    /// `kid` is not the selected signer's.
    KidMismatch = 53,
    /// `mode`, `amount_unit` or `ledger_bound.network` wrong.
    ModeMismatch = 54,
    /// Verdict for another payment.
    PaymentHashMismatch = 55,
    /// Verdict for another nonce.
    NonceMismatch = 56,
    /// Verdict amount differs from the transaction.
    AmountMismatch = 57,
    /// Verdict destination differs.
    DestinationMismatch = 58,
    /// LastLedgerSequence above the verdict's bound.
    LedgerBoundExceeded = 59,
    /// Clock past `expires_at`.
    VerdictExpired = 60,
    /// CMOS read failed.
    ClockUnavailable = 61,
    /// Signer said deny.
    VerdictDeny = 62,
    /// Verdict `subject` is not the caller's bound subject.
    SubjectMismatch = 63,
    /// No random bytes for a nonce.
    RngFailure = 70,
    /// A core-library error the kernel's own inputs should never cause.
    InternalError = 71,
}

/// Every reason, in numeric order.
pub const ALL_REASONS: [Reason; 40] = [
    Reason::Signed,
    Reason::Issued,
    Reason::CapabilityMissing,
    Reason::ArmOff,
    Reason::ArmMismatch,
    Reason::SignerUnset,
    Reason::ServiceDisabled,
    Reason::ServiceClosed,
    Reason::BadArgument,
    Reason::BadDestination,
    Reason::BadAmount,
    Reason::BadFee,
    Reason::BadSequence,
    Reason::BadLastLedger,
    Reason::SelfPayment,
    Reason::PolicyAmountCeiling,
    Reason::PolicyDestination,
    Reason::PolicyFeeCeiling,
    Reason::PolicyRateLimit,
    Reason::NonceTableFull,
    Reason::NonceUnknown,
    Reason::NonceSpent,
    Reason::NonceNotOwned,
    Reason::NonceExpired,
    Reason::VerdictMissing,
    Reason::VerdictMalformed,
    Reason::SignatureInvalid,
    Reason::KidMismatch,
    Reason::ModeMismatch,
    Reason::PaymentHashMismatch,
    Reason::NonceMismatch,
    Reason::AmountMismatch,
    Reason::DestinationMismatch,
    Reason::LedgerBoundExceeded,
    Reason::VerdictExpired,
    Reason::ClockUnavailable,
    Reason::VerdictDeny,
    Reason::SubjectMismatch,
    Reason::RngFailure,
    Reason::InternalError,
];

/// System-call status values (design 4.1), returned in `rax`, shared with
/// every gate through `gate-core`: `STATUS_OK` 0, `STATUS_PERMISSION_DENIED`
/// -2, `STATUS_INVALID_ARGUMENT` -3, `STATUS_REFUSED` -8.
pub use gate_core::status::{
    STATUS_INVALID_ARGUMENT, STATUS_OK, STATUS_PERMISSION_DENIED, STATUS_REFUSED,
};

impl gate_core::ReasonCode for Reason {
    fn code(self) -> u32 {
        Reason::code(self)
    }

    fn name(self) -> &'static str {
        Reason::name(self)
    }

    fn status(self) -> i64 {
        Reason::status(self)
    }
}

impl Reason {
    /// The number written into `Out.reason`.
    pub fn code(self) -> u32 {
        self as u32
    }

    /// The name written into records and harness reports.
    pub fn name(self) -> &'static str {
        match self {
            Reason::Signed => "SIGNED",
            Reason::Issued => "ISSUED",
            Reason::CapabilityMissing => "CAPABILITY_MISSING",
            Reason::ArmOff => "ARM_OFF",
            Reason::ArmMismatch => "ARM_MISMATCH",
            Reason::SignerUnset => "SIGNER_UNSET",
            Reason::ServiceDisabled => "SERVICE_DISABLED",
            Reason::ServiceClosed => "SERVICE_CLOSED",
            Reason::BadArgument => "BAD_ARGUMENT",
            Reason::BadDestination => "BAD_DESTINATION",
            Reason::BadAmount => "BAD_AMOUNT",
            Reason::BadFee => "BAD_FEE",
            Reason::BadSequence => "BAD_SEQUENCE",
            Reason::BadLastLedger => "BAD_LAST_LEDGER",
            Reason::SelfPayment => "SELF_PAYMENT",
            Reason::PolicyAmountCeiling => "POLICY_AMOUNT_CEILING",
            Reason::PolicyDestination => "POLICY_DESTINATION",
            Reason::PolicyFeeCeiling => "POLICY_FEE_CEILING",
            Reason::PolicyRateLimit => "POLICY_RATE_LIMIT",
            Reason::NonceTableFull => "NONCE_TABLE_FULL",
            Reason::NonceUnknown => "NONCE_UNKNOWN",
            Reason::NonceSpent => "NONCE_SPENT",
            Reason::NonceNotOwned => "NONCE_NOT_OWNED",
            Reason::NonceExpired => "NONCE_EXPIRED",
            Reason::VerdictMissing => "VERDICT_MISSING",
            Reason::VerdictMalformed => "VERDICT_MALFORMED",
            Reason::SignatureInvalid => "SIGNATURE_INVALID",
            Reason::KidMismatch => "KID_MISMATCH",
            Reason::ModeMismatch => "MODE_MISMATCH",
            Reason::PaymentHashMismatch => "PAYMENT_HASH_MISMATCH",
            Reason::NonceMismatch => "NONCE_MISMATCH",
            Reason::AmountMismatch => "AMOUNT_MISMATCH",
            Reason::DestinationMismatch => "DESTINATION_MISMATCH",
            Reason::LedgerBoundExceeded => "LEDGER_BOUND_EXCEEDED",
            Reason::VerdictExpired => "VERDICT_EXPIRED",
            Reason::ClockUnavailable => "CLOCK_UNAVAILABLE",
            Reason::VerdictDeny => "VERDICT_DENY",
            Reason::SubjectMismatch => "SUBJECT_MISMATCH",
            Reason::RngFailure => "RNG_FAILURE",
            Reason::InternalError => "INTERNAL_ERROR",
        }
    }

    /// The reason with this number, if any.
    pub fn from_code(code: u32) -> Option<Reason> {
        ALL_REASONS.iter().copied().find(|r| r.code() == code)
    }

    /// The `rax` value for this outcome (design 4.1): 0 for `SIGNED` and
    /// `ISSUED`, -2 for `CAPABILITY_MISSING`, -3 for `BAD_ARGUMENT`, -8 for
    /// every other refusal.
    pub fn status(self) -> i64 {
        match self {
            Reason::Signed | Reason::Issued => STATUS_OK,
            Reason::CapabilityMissing => STATUS_PERMISSION_DENIED,
            Reason::BadArgument => STATUS_INVALID_ARGUMENT,
            _ => STATUS_REFUSED,
        }
    }

    /// Whether a call ending with this reason writes a record (all but
    /// `SERVICE_DISABLED` and `SERVICE_CLOSED`, design 4.1 and 8.2).
    pub fn writes_record(self) -> bool {
        !matches!(self, Reason::ServiceDisabled | Reason::ServiceClosed)
    }

    /// `local_decision` of the record (design 8.2).
    pub fn local_decision(self) -> &'static str {
        match self {
            Reason::Signed => "signed",
            Reason::Issued => "issued",
            _ => "refused",
        }
    }
}

/// Names used only in operator and boot records (design 6.5, last line).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OperatorKind {
    /// Boot record, seq 0.
    Boot,
    /// `ledger arm`.
    Arm,
    /// `ledger signer`.
    Signer,
    /// `ledger policy ...`.
    Policy,
    /// `ledger run ...`.
    Run,
    /// `ledger close`.
    Close,
}

impl OperatorKind {
    /// The `reason_code` of the record.
    pub fn name(self) -> &'static str {
        match self {
            OperatorKind::Boot => "BOOT",
            OperatorKind::Arm => "OP_ARM",
            OperatorKind::Signer => "OP_SIGNER",
            OperatorKind::Policy => "OP_POLICY",
            OperatorKind::Run => "OP_RUN",
            OperatorKind::Close => "OP_CLOSE",
        }
    }
}
