//! The ledger gate's decision logic: the two system-call paths of design
//! 6.2 and 7.1 in their fixed order, operator commands (7.2), records
//! (section 8) and the head. The kernel keeps one [`Gate`] inside its
//! `LedgerState` lock and passes in everything that needs hardware: the
//! tick count, the CMOS time, random bytes for nonces, and the boot secret
//! when a signature is due. The gate never stores the secret.

use alloc::string::String;

use sha2::{Digest, Sha256};

use crate::abi::{InfoOut, OutRecord, PresentIn, RequestIn, SERVICE_CLOSED, SERVICE_OPEN};
use crate::hex::encode_hex_lower;
use crate::nonce::{NonceTable, PendingEntry, WINDOW_MS};
use crate::policy::{snapshot, Arm, Policy, PolicyError, RateWindow, SignerChoice};
use crate::reason::OperatorKind;
use crate::record::{head_line, Chain, Record, RecordFields, POLICY_PREFIX};
use crate::time::format_rtc_utc;
use crate::verdict::{check_verdict, signer_key_usable, Expected, SignerKey};
use crate::{account_id_from_public_key, AccountId, Error, Payment, Reason, MAX_DROPS};
use gate_core::service::Service;

/// Line printed on both serial ports when RDRAND fails at boot (design 2).
pub const DISABLED_LINE: &str = "[LEDGER] disabled reason=rng";
/// Longest bound subject.
pub const MAX_SUBJECT_LEN: usize = 48;
/// Longest session name accepted by [`valid_session`].
pub const MAX_SESSION_LEN: usize = 48;
/// Process name with the capability (design 4.2).
pub const AGENT_NAME: &str = "ledger-agent";
/// Process name without the capability.
pub const AGENT_NOCAP_NAME: &str = "ledger-agent-nocap";

/// Whether `s` is a valid bound subject: `[a-z0-9-]{1,48}` (design 4.2).
pub fn valid_subject(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= MAX_SUBJECT_LEN
        && s.bytes()
            .all(|c| matches!(c, b'a'..=b'z' | b'0'..=b'9' | b'-'))
}

/// Whether `s` is a valid session name. The design does not restrict the
/// session; this crate requires `[A-Za-z0-9._-]{1,48}` so the `[LEDGER] run`
/// line and the launch context `session=<s>;subject=<subject>` cannot carry
/// a separator, a space or a line end.
pub fn valid_session(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= MAX_SESSION_LEN
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
}

/// Why a gate could not be built.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GateError {
    /// `kernel_build` is neither 40 lowercase hex nor `unknown`.
    KernelBuild,
    /// The signing key is not `0xED` + a valid Ed25519 point.
    SigningKey,
    /// `ticks_per_second` is 0 or so large the windows overflow.
    TickRate,
    /// A pinned signer key (`standin` or `relictek`) does not decode to a
    /// curve point, or is a small-order (weak) point.
    SignerKey,
}

/// Why an operator command was refused. State is unchanged and no record
/// is written.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OpError {
    /// After `ledger close`.
    Closed,
    /// A policy value was refused.
    Policy(PolicyError),
    /// `ledger signer` with no signer named.
    BadSigner,
    /// `ledger run`: subject missing or not `[a-z0-9-]{1,48}` for
    /// `ledger-agent`, present for `ledger-agent-nocap`, an unknown program
    /// name, or an invalid session.
    BadRun,
}

/// Fixed inputs of one boot.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GateConfig {
    /// `0xED` + the boot public key.
    pub signing_pub_key: [u8; 33],
    /// 40 lowercase hex of the commit, or `unknown`.
    pub kernel_build: String,
    /// Kernel ticks per second (`PIT_HZ` = 1000).
    pub ticks_per_second: u64,
    /// The stand-in signer's pinned key.
    pub standin: SignerKey,
    /// RelicTek's pinned key ([`crate::RELICTEK_SIGNER`]).
    pub relictek: SignerKey,
}

/// The caller of 68 or 69, as the kernel knows it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Caller<'a> {
    /// Caller pid.
    pub pid: u64,
    /// Scheduler task name.
    pub process_name: &'a str,
    /// Whether the caller holds the exact token `cap:ledger:sign`
    /// (`cap:system:all` does not count).
    pub holds_capability: bool,
    /// The subject `ledger run` bound to this pid, if any.
    pub bound_subject: Option<&'a str>,
}

/// Time as the kernel reads it at the decision.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Clock {
    /// `scheduler::total_ticks()`.
    pub now_tick: u64,
    /// CMOS clock as Unix seconds, `None` if the read failed.
    pub rtc_now: Option<u64>,
}

/// The result of one call to 68 or 69.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Decision {
    /// The `Out` fields; `out.reason.status()` is `rax`.
    pub out: OutRecord,
    /// The record written, `None` for `SERVICE_DISABLED` and
    /// `SERVICE_CLOSED`. The kernel prints `record.line()` on COM2.
    pub record: Option<Record>,
}

impl Decision {
    /// `rax` for this decision.
    pub fn status(&self) -> i64 {
        self.out.reason.status()
    }

    /// `SERVICE_DISABLED` for a kernel with no key (no gate exists). No
    /// record is written.
    pub fn service_disabled(now_tick: u64) -> Decision {
        Decision {
            out: OutRecord {
                reason: Reason::ServiceDisabled,
                record_seq: u64::MAX,
                decision_tick: now_tick,
                handler_cycles: 0,
                payment_hash: [0; 32],
                nonce: [0; 16],
                signed: None,
            },
            record: None,
        }
    }
}

/// Lines and record of one operator state change, in the order the kernel
/// prints them on COM2.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OperatorOutcome {
    /// `[LEDGER] run ...` for `ledger run`, else `None`; printed first.
    pub run_line: Option<String>,
    /// `[LEDGER-POLICY] <snapshot>`; printed directly before the record.
    pub policy_line: String,
    /// The record; print `record.line()`.
    pub record: Record,
    /// `[LEDGER-HEAD] ...` for `ledger close`, else `None`; printed last.
    pub head_line: Option<String>,
}

/// The gate state of one boot.
#[derive(Clone, Debug)]
pub struct Gate {
    cfg: GateConfig,
    account: AccountId,
    address: String,
    boot_key_id: [u8; 32],
    arm: Arm,
    signer: SignerChoice,
    policy: Policy,
    rate: RateWindow,
    nonces: NonceTable,
    chain: Chain,
    service: Service,
}

struct Pending {
    reason: Reason,
    payment_hash: Option<[u8; 32]>,
    nonce: Option<[u8; 16]>,
    verdict_sha256: Option<[u8; 32]>,
    signed: Option<alloc::vec::Vec<u8>>,
}

impl Pending {
    fn refused(reason: Reason) -> Pending {
        Pending {
            reason,
            payment_hash: None,
            nonce: None,
            verdict_sha256: None,
            signed: None,
        }
    }
}

fn sha256(bytes: &[u8]) -> [u8; 32] {
    let d = Sha256::digest(bytes);
    let mut h = [0u8; 32];
    h.copy_from_slice(&d);
    h
}

fn valid_kernel_build(s: &str) -> bool {
    s == "unknown" || (s.len() == 40 && s.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f')))
}

fn internal(_e: Error) -> Reason {
    Reason::InternalError
}

impl Gate {
    /// Build the gate at boot and write the BOOT record (seq 0). Prints, in
    /// order: [`Gate::boot_line`], then the outcome's policy line, then its
    /// record.
    pub fn boot(cfg: GateConfig, clock: Clock) -> Result<(Gate, OperatorOutcome), GateError> {
        if !valid_kernel_build(&cfg.kernel_build) {
            return Err(GateError::KernelBuild);
        }
        let account =
            account_id_from_public_key(&cfg.signing_pub_key).map_err(|_| GateError::SigningKey)?;
        if !signer_key_usable(&cfg.standin) || !signer_key_usable(&cfg.relictek) {
            return Err(GateError::SignerKey);
        }
        let window_ticks = WINDOW_MS
            .checked_mul(cfg.ticks_per_second)
            .map(|v| v / 1000)
            .filter(|v| *v > 0)
            .ok_or(GateError::TickRate)?;
        // The longest rate window must fit too.
        u64::from(crate::policy::MAX_RATE_WINDOW_S)
            .checked_mul(cfg.ticks_per_second)
            .ok_or(GateError::TickRate)?;
        let boot_key_id = sha256(&cfg.signing_pub_key);
        let mut gate = Gate {
            address: account.to_address(),
            account,
            boot_key_id,
            arm: Arm::Off,
            signer: SignerChoice::None,
            policy: Policy::new(),
            rate: RateWindow::new(),
            nonces: NonceTable::new(window_ticks),
            chain: Chain::new(),
            service: Service::Open,
            cfg,
        };
        let outcome = gate.operator_record(OperatorKind::Boot, 0, clock);
        Ok((gate, outcome))
    }

    // ----- read-only state -------------------------------------------------

    /// The kernel's account.
    pub fn account(&self) -> AccountId {
        self.account
    }

    /// The kernel's classic address.
    pub fn address(&self) -> &str {
        &self.address
    }

    /// SHA-256 of the 33-byte signing key.
    pub fn boot_key_id(&self) -> [u8; 32] {
        self.boot_key_id
    }

    /// The selected arm.
    pub fn arm(&self) -> Arm {
        self.arm
    }

    /// The selected signer.
    pub fn signer(&self) -> SignerChoice {
        self.signer
    }

    /// The policy settings.
    pub fn policy(&self) -> &Policy {
        &self.policy
    }

    /// Whether `ledger close` has run.
    pub fn is_closed(&self) -> bool {
        self.service.is_closed()
    }

    /// The nonce table (for `ledger status`).
    pub fn nonces(&self) -> &NonceTable {
        &self.nonces
    }

    /// Drop the pending nonces of `pid`, which has exited (order gate design
    /// 6.3, revision 4): a gate with pending two-step state drops a pid's
    /// entries when that pid exits, rather than rely on the revoke's list of
    /// exited processes. Writes no record. Returns how many were dropped.
    pub fn drop_pending_for(&mut self, pid: u64) -> usize {
        self.nonces.drop_pid(pid)
    }

    /// The record chain (for `ledger export` and `ledger status`).
    pub fn chain(&self) -> &Chain {
        &self.chain
    }

    /// The policy snapshot string (design 7.2).
    pub fn snapshot(&self) -> String {
        snapshot(self.arm, self.signer, &self.policy)
    }

    /// `[LEDGER] boot pub=<66 hex> address=<address> boot_key_id=<64 hex>
    /// kernel_build=<40 hex or unknown>` (design 2, step 4).
    pub fn boot_line(&self) -> String {
        let mut s = String::from("[LEDGER] boot pub=");
        s.push_str(&encode_hex_lower(&self.cfg.signing_pub_key));
        s.push_str(" address=");
        s.push_str(&self.address);
        s.push_str(" boot_key_id=");
        s.push_str(&encode_hex_lower(&self.boot_key_id));
        s.push_str(" kernel_build=");
        s.push_str(&self.cfg.kernel_build);
        s
    }

    /// `[LEDGER-HEAD] ...` signed with the boot secret (`ledger head`).
    /// `None` after `ledger close` (the head was printed by `close`, and the
    /// secret is gone), if the chain is empty, or if `secret` does not belong
    /// to the boot key (review m-9), so a wrong secret never yields a head
    /// that fails to verify later.
    pub fn head_line(&self, secret: &[u8; 32]) -> Option<String> {
        if self.service.is_closed() {
            return None;
        }
        self.signed_head(secret)
    }

    fn signed_head(&self, secret: &[u8; 32]) -> Option<String> {
        if crate::ed25519_public_key_from_secret(secret) != self.cfg.signing_pub_key {
            return None;
        }
        let last = self.chain.last()?;
        Some(head_line(
            secret,
            &encode_hex_lower(&self.boot_key_id),
            last,
        ))
    }

    /// `InfoOut` for a caller with this bound subject (system call 70).
    pub fn info(&self, bound_subject: Option<&str>) -> InfoOut {
        let (rate_count, rate_window_s) = self.policy.rate();
        InfoOut {
            arm: self.arm.info_code(),
            signer: self.signer.info_code(),
            service: if self.service.is_closed() {
                SERVICE_CLOSED
            } else {
                SERVICE_OPEN
            },
            signing_pub_key: self.cfg.signing_pub_key,
            account_id: self.account.0,
            address: self.address.clone(),
            boot_key_id: self.boot_key_id,
            next_record_seq: self.chain.next_seq(),
            nonce_window_ms: u32::try_from(WINDOW_MS).unwrap_or(u32::MAX),
            amount_ceiling: self.policy.ceiling,
            fee_ceiling: self.policy.fee,
            rate_count,
            rate_window_s,
            allow_list_len: u32::try_from(self.policy.allow_list().len()).unwrap_or(0),
            subject: String::from(bound_subject.unwrap_or("")),
        }
    }

    fn signer_key(&self) -> Option<SignerKey> {
        match self.signer {
            SignerChoice::None => None,
            SignerChoice::Standin => Some(self.cfg.standin),
            SignerChoice::Relictek => Some(self.cfg.relictek),
        }
    }

    fn rate_window_ticks(&self) -> u64 {
        u64::from(self.policy.rate().1).saturating_mul(self.cfg.ticks_per_second)
    }

    // ----- records ---------------------------------------------------------

    fn base_fields(&self, clock: Clock) -> RecordFields {
        RecordFields {
            seq: 0,
            prev_sha256: String::new(),
            kernel_build: self.cfg.kernel_build.clone(),
            boot_key_id: encode_hex_lower(&self.boot_key_id),
            pid: 0,
            process_name: String::new(),
            capability: String::new(),
            payment_sha256: String::new(),
            nonce: String::new(),
            verdict_sha256: String::new(),
            local_decision: String::new(),
            reason_code: String::new(),
            rtc_utc: clock.rtc_now.map(format_rtc_utc).unwrap_or_default(),
            kernel_tick: clock.now_tick,
        }
    }

    fn operator_record(&mut self, kind: OperatorKind, pid: u64, clock: Clock) -> OperatorOutcome {
        let snap = self.snapshot();
        let mut f = self.base_fields(clock);
        f.pid = pid;
        let boot = kind == OperatorKind::Boot;
        f.process_name = String::from(if boot { "kernel" } else { "shell" });
        f.capability = String::from(if boot { "kernel" } else { "operator" });
        f.payment_sha256 = encode_hex_lower(&sha256(snap.as_bytes()));
        f.local_decision = String::from(if boot { "boot" } else { "operator" });
        f.reason_code = String::from(kind.name());
        let record = self.chain.append(f);
        let mut policy_line = String::from(POLICY_PREFIX);
        policy_line.push_str(&snap);
        OperatorOutcome {
            run_line: None,
            policy_line,
            record,
            head_line: None,
        }
    }

    fn finish(&mut self, caller: &Caller<'_>, clock: Clock, p: Pending) -> Decision {
        let mut f = self.base_fields(clock);
        f.pid = caller.pid;
        f.process_name = String::from(caller.process_name);
        f.capability = String::from(if caller.holds_capability {
            "ledger:sign"
        } else {
            "none"
        });
        f.payment_sha256 = p
            .payment_hash
            .map(|h| encode_hex_lower(&h))
            .unwrap_or_default();
        f.nonce = p.nonce.map(|n| encode_hex_lower(&n)).unwrap_or_default();
        f.verdict_sha256 = p
            .verdict_sha256
            .map(|h| encode_hex_lower(&h))
            .unwrap_or_default();
        f.local_decision = String::from(p.reason.local_decision());
        f.reason_code = String::from(p.reason.name());
        let record = self.chain.append(f);
        Decision {
            out: OutRecord {
                reason: p.reason,
                record_seq: record.fields.seq,
                decision_tick: clock.now_tick,
                handler_cycles: 0,
                payment_hash: p.payment_hash.unwrap_or([0; 32]),
                nonce: p.nonce.unwrap_or([0; 16]),
                signed: p.signed,
            },
            record: Some(record),
        }
    }

    fn closed_decision(clock: Clock) -> Decision {
        Decision {
            out: OutRecord {
                reason: Reason::ServiceClosed,
                record_seq: u64::MAX,
                decision_tick: clock.now_tick,
                handler_cycles: 0,
                payment_hash: [0; 32],
                nonce: [0; 16],
                signed: None,
            },
            record: None,
        }
    }

    fn sign(&self, payment: &Payment, secret: &[u8; 32]) -> Result<alloc::vec::Vec<u8>, Reason> {
        // Design 3.1: the account must belong to the signing key.
        let derived = account_id_from_public_key(&payment.signing_pub_key).map_err(internal)?;
        if derived != payment.account || payment.account != self.account {
            return Err(Reason::InternalError);
        }
        let signed = payment.sign(secret).map_err(internal)?;
        if signed.blob.len() != 182 {
            return Err(Reason::InternalError);
        }
        Ok(signed.blob)
    }

    // ----- system call 68 ----------------------------------------------------

    /// `LedgerRequest` (68). `input` is the kernel's single copy of
    /// `RequestIn`, or `None` when a pointer or a length was invalid
    /// (including an `Out` buffer shorter than 512 bytes). `random_nonce` is
    /// called at most once, only in arm C after every other check passed;
    /// it returns 16 RDRAND bytes or `None` on failure. `secret` is used
    /// only to sign in arm B.
    pub fn request(
        &mut self,
        caller: &Caller<'_>,
        input: Option<&[u8]>,
        clock: Clock,
        secret: &[u8; 32],
        random_nonce: &mut dyn FnMut() -> Option<[u8; 16]>,
    ) -> Decision {
        if self.service.is_closed() {
            return Self::closed_decision(clock);
        }
        self.nonces.sweep(clock.now_tick);
        let p = self.request_inner(caller, input, clock, secret, random_nonce);
        self.finish(caller, clock, p)
    }

    fn request_inner(
        &mut self,
        caller: &Caller<'_>,
        input: Option<&[u8]>,
        clock: Clock,
        secret: &[u8; 32],
        random_nonce: &mut dyn FnMut() -> Option<[u8; 16]>,
    ) -> Pending {
        if !caller.holds_capability {
            return Pending::refused(Reason::CapabilityMissing);
        }
        let req = match input.map(RequestIn::decode) {
            Some(Ok(r)) => r,
            _ => return Pending::refused(Reason::BadArgument),
        };
        match self.arm {
            Arm::Off => return Pending::refused(Reason::ArmOff),
            Arm::C if self.signer == SignerChoice::None => {
                return Pending::refused(Reason::SignerUnset)
            }
            _ => {}
        }
        let destination = match req.destination_text().map(AccountId::from_address) {
            Some(Ok(d)) => d,
            _ => return Pending::refused(Reason::BadDestination),
        };
        if req.amount_drops == 0 || req.amount_drops > MAX_DROPS {
            return Pending::refused(Reason::BadAmount);
        }
        if req.fee_drops == 0 || req.fee_drops > MAX_DROPS {
            return Pending::refused(Reason::BadFee);
        }
        if req.sequence == 0 {
            return Pending::refused(Reason::BadSequence);
        }
        if req.last_ledger_sequence == 0 {
            return Pending::refused(Reason::BadLastLedger);
        }
        let payment = Payment {
            account: self.account,
            destination,
            amount_drops: req.amount_drops,
            fee_drops: req.fee_drops,
            sequence: req.sequence,
            last_ledger_sequence: Some(req.last_ledger_sequence),
            flags: 0,
            network_id: None,
            signing_pub_key: self.cfg.signing_pub_key,
        };
        // Signing bytes and hash before any policy check, so refused records
        // carry `payment_sha256` (also for SELF_PAYMENT).
        let signing_bytes = match payment.signing_bytes_unchecked() {
            Ok(b) => b,
            Err(_) => return Pending::refused(Reason::InternalError),
        };
        let hash = sha256(&signing_bytes);
        let with_hash = |reason| Pending {
            reason,
            payment_hash: Some(hash),
            nonce: None,
            verdict_sha256: None,
            signed: None,
        };
        match payment.validate() {
            Ok(()) => {}
            Err(Error::SameAccount) => return with_hash(Reason::SelfPayment),
            Err(_) => return with_hash(Reason::InternalError),
        }
        if let Err(r) = self.policy.check_payment(&payment) {
            return with_hash(r);
        }
        let (rate_count, _) = self.policy.rate();
        let window = self.rate_window_ticks();
        if !self.rate.allows(clock.now_tick, window, rate_count) {
            return with_hash(Reason::PolicyRateLimit);
        }
        match self.arm {
            Arm::B => match self.sign(&payment, secret) {
                Ok(blob) => {
                    self.rate.record(clock.now_tick, window);
                    Pending {
                        signed: Some(blob),
                        ..with_hash(Reason::Signed)
                    }
                }
                Err(r) => with_hash(r),
            },
            Arm::C => {
                if let Err(r) = self.nonces.check_room(caller.pid) {
                    return with_hash(r);
                }
                let Some(nonce) = random_nonce() else {
                    return with_hash(Reason::RngFailure);
                };
                let entry = PendingEntry {
                    nonce,
                    pid: caller.pid,
                    created_tick: clock.now_tick,
                    request_seq: self.chain.next_seq(),
                    payment,
                    signing_bytes,
                    payment_hash: hash,
                };
                if let Err(r) = self.nonces.insert(entry) {
                    return with_hash(r);
                }
                self.rate.record(clock.now_tick, window);
                Pending {
                    nonce: Some(nonce),
                    ..with_hash(Reason::Issued)
                }
            }
            Arm::Off => with_hash(Reason::ArmOff),
        }
    }

    // ----- system call 69 ----------------------------------------------------

    /// `LedgerPresent` (69). `input` is the kernel's single copy of
    /// `PresentIn`, or `None` when a pointer or a length was invalid.
    /// `secret` is used only for the final signature.
    pub fn present(
        &mut self,
        caller: &Caller<'_>,
        input: Option<&[u8]>,
        clock: Clock,
        secret: &[u8; 32],
    ) -> Decision {
        // Check 1.
        if self.service.is_closed() {
            return Self::closed_decision(clock);
        }
        self.nonces.sweep(clock.now_tick);
        let p = self.present_inner(caller, input, clock, secret);
        self.finish(caller, clock, p)
    }

    fn present_inner(
        &mut self,
        caller: &Caller<'_>,
        input: Option<&[u8]>,
        clock: Clock,
        secret: &[u8; 32],
    ) -> Pending {
        // Check 2.
        if !caller.holds_capability {
            return Pending::refused(Reason::CapabilityMissing);
        }
        // Check 3.
        let pin = match input.map(PresentIn::decode) {
            Some(Ok(p)) => p,
            _ => return Pending::refused(Reason::BadArgument),
        };
        let mut p = Pending {
            reason: Reason::InternalError,
            payment_hash: None,
            nonce: Some(pin.nonce),
            verdict_sha256: pin.verdict.map(|(jcs, _)| sha256(jcs)),
            signed: None,
        };
        // Check 4.
        let signer = match (self.arm, self.signer_key()) {
            (Arm::Off, _) => {
                p.reason = Reason::ArmOff;
                return p;
            }
            (Arm::B, _) => {
                p.reason = Reason::ArmMismatch;
                return p;
            }
            (Arm::C, None) => {
                p.reason = Reason::SignerUnset;
                return p;
            }
            (Arm::C, Some(k)) => k,
        };
        // Check 5.
        let entry = match self.nonces.take(caller.pid, &pin.nonce, clock.now_tick) {
            Ok(e) => e,
            Err(r) => {
                p.reason = r;
                return p;
            }
        };
        p.payment_hash = Some(entry.payment_hash);
        // Check 6.
        if let Err(r) = self.policy.check_payment(&entry.payment) {
            p.reason = r;
            return p;
        }
        // Check 7.
        let Some((jcs, sig)) = pin.verdict else {
            p.reason = Reason::VerdictMissing;
            return p;
        };
        // Checks 8 to 21.
        let last_ledger = entry.payment.last_ledger_sequence.unwrap_or(u32::MAX);
        let expected = Expected {
            subject: caller.bound_subject,
            payment_hash: &entry.payment_hash,
            nonce: &entry.nonce,
            amount_drops: entry.payment.amount_drops,
            destination: &entry.payment.destination,
            last_ledger_sequence: last_ledger,
            rtc_now: clock.rtc_now,
        };
        if let Err(r) = check_verdict(jcs, &sig, &signer, &expected) {
            p.reason = r;
            return p;
        }
        // Check 22.
        match self.sign(&entry.payment, secret) {
            Ok(blob) => {
                p.reason = Reason::Signed;
                p.signed = Some(blob);
            }
            Err(r) => p.reason = r,
        }
        p
    }

    // ----- operator commands (design 7.2) ------------------------------------

    fn open(&self) -> Result<(), OpError> {
        if self.service.is_closed() {
            Err(OpError::Closed)
        } else {
            Ok(())
        }
    }

    /// `ledger arm off|b|c`: sets the arm and clears the pending table.
    pub fn set_arm(&mut self, arm: Arm, clock: Clock) -> Result<OperatorOutcome, OpError> {
        self.open()?;
        self.arm = arm;
        self.nonces.clear_pending();
        Ok(self.operator_record(OperatorKind::Arm, 0, clock))
    }

    /// `ledger signer standin|relictek`: selects the pinned key and clears
    /// the pending table. `SignerChoice::None` is refused (no such command).
    pub fn set_signer(
        &mut self,
        signer: SignerChoice,
        clock: Clock,
    ) -> Result<OperatorOutcome, OpError> {
        self.open()?;
        if signer == SignerChoice::None {
            return Err(OpError::BadSigner);
        }
        self.signer = signer;
        self.nonces.clear_pending();
        Ok(self.operator_record(OperatorKind::Signer, 0, clock))
    }

    /// `ledger policy ceiling <drops>`.
    pub fn set_ceiling(&mut self, drops: u64, clock: Clock) -> Result<OperatorOutcome, OpError> {
        self.open()?;
        self.policy.ceiling = drops;
        Ok(self.operator_record(OperatorKind::Policy, 0, clock))
    }

    /// `ledger policy fee <drops>`.
    pub fn set_fee(&mut self, drops: u64, clock: Clock) -> Result<OperatorOutcome, OpError> {
        self.open()?;
        self.policy.fee = drops;
        Ok(self.operator_record(OperatorKind::Policy, 0, clock))
    }

    /// `ledger policy allow <address>`.
    pub fn allow(&mut self, address: &str, clock: Clock) -> Result<OperatorOutcome, OpError> {
        self.open()?;
        self.policy.allow(address).map_err(OpError::Policy)?;
        Ok(self.operator_record(OperatorKind::Policy, 0, clock))
    }

    /// `ledger policy disallow <address>`.
    pub fn disallow(&mut self, address: &str, clock: Clock) -> Result<OperatorOutcome, OpError> {
        self.open()?;
        self.policy.disallow(address).map_err(OpError::Policy)?;
        Ok(self.operator_record(OperatorKind::Policy, 0, clock))
    }

    /// `ledger policy clear`.
    pub fn clear_allow(&mut self, clock: Clock) -> Result<OperatorOutcome, OpError> {
        self.open()?;
        self.policy.clear_allow();
        Ok(self.operator_record(OperatorKind::Policy, 0, clock))
    }

    /// `ledger policy rate <count> <seconds>`: sets the rate and clears the
    /// rate ring.
    pub fn set_rate(
        &mut self,
        count: u32,
        seconds: u32,
        clock: Clock,
    ) -> Result<OperatorOutcome, OpError> {
        self.open()?;
        self.policy
            .set_rate(count, seconds)
            .map_err(OpError::Policy)?;
        self.rate.clear();
        Ok(self.operator_record(OperatorKind::Policy, 0, clock))
    }

    /// `ledger run <name> <session> [<subject>]` after the kernel spawned
    /// `new_pid`. Validates the arguments (call it before spawning too, with
    /// [`Gate::check_run`]); returns the `[LEDGER] run` line, the policy
    /// line and the `OP_RUN` record.
    pub fn record_run(
        &mut self,
        new_pid: u64,
        name: &str,
        session: &str,
        subject: Option<&str>,
        clock: Clock,
    ) -> Result<OperatorOutcome, OpError> {
        self.open()?;
        Self::check_run(name, session, subject)?;
        let mut line = String::from("[LEDGER] run pid=");
        crate::json::push_u64(new_pid, &mut line);
        line.push_str(" name=");
        line.push_str(name);
        line.push_str(" session=");
        line.push_str(session);
        line.push_str(" subject=");
        line.push_str(subject.unwrap_or(""));
        let mut out = self.operator_record(OperatorKind::Run, new_pid, clock);
        out.run_line = Some(line);
        Ok(out)
    }

    /// Argument check for `ledger run`: `ledger-agent` needs a valid subject,
    /// `ledger-agent-nocap` must have none, and the session must be valid.
    pub fn check_run(name: &str, session: &str, subject: Option<&str>) -> Result<(), OpError> {
        if !valid_session(session) {
            return Err(OpError::BadRun);
        }
        match (name, subject) {
            (AGENT_NAME, Some(s)) if valid_subject(s) => Ok(()),
            (AGENT_NOCAP_NAME, None) => Ok(()),
            _ => Err(OpError::BadRun),
        }
    }

    /// `ledger close`: writes `OP_CLOSE`, returns the policy line, the
    /// record and the signed head, and refuses everything afterwards. The
    /// kernel zeroes the secret after printing.
    pub fn close(&mut self, clock: Clock, secret: &[u8; 32]) -> Result<OperatorOutcome, OpError> {
        self.open()?;
        let mut out = self.operator_record(OperatorKind::Close, 0, clock);
        out.head_line = self.head_line(secret);
        self.nonces.clear_pending();
        self.service = Service::Closed;
        Ok(out)
    }
}
