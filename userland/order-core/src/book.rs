//! The exposure book and the decisions of calls 71, 73 and 74 (design 5
//! and 6), plus the operator operations that change the book.
//!
//! Every limit is counted from signed requests alone and holds per distinct
//! signed order: buys never offset sells, and no cancel, fill, expiry or
//! rejection releases anything. All arithmetic is checked; an overflow is
//! ARITH_OVERFLOW and changes nothing. A refusal changes no state except the
//! round counters, which follow any verified beacon (design 7.2).

use alloc::string::String;
use alloc::vec::Vec;

use gate_core::cap::holds_exact;
use gate_core::hex::encode_hex_lower;
use gate_core::json::push_u64;
use gate_core::rate::RoundCounter;
use gate_core::status::ReasonCode;

use crate::abi::{
    decode_order_in, InfoOut, Limits, NewOrder, OrderType, RawOrderIn, Request, Side, SpawnIn, Tif,
    TightenIn, QUERY_CAP,
};
use crate::num::{in_collar, notional, round_start_ms, Symbol, BPS, MIN_NOTIONAL_UNITS};
use crate::payload::{
    account_payload, cancel_all_payload, cancel_payload, client_order_id, new_order_payload,
    sha256, sign, Method, Path, Signed, CID_SEQ_MAX,
};
use crate::reason::{OpName, Reason};
use crate::record::{
    exposure, snapshot, snapshot_sha256_hex, OrderRecord, RecordCtx, SnapshotParts,
};
use crate::{TOKEN_SIGN, TOKEN_TIGHTEN};

/// Issued client order ids kept per boot (design 2.5).
pub const ID_TABLE_CAP: usize = 4096;
/// Grants kept per boot, live or dead (not stated in the design; see the
/// engineer B notes).
pub const GRANT_TABLE_CAP: usize = 4096;
/// Deepest grant: root is depth 1 (design 6.2).
pub const MAX_GRANT_DEPTH: u32 = 4;
/// REFUSED records per pid per round (design 5.6a).
pub const REFUSAL_CAP: u32 = 8;
/// Longest session name (design 5.5).
pub const MAX_SESSION_NAME: usize = 32;
/// Children one grant may ever be given through call 73 (kernel review 1,
/// H4); further calls are SPAWN_FAILED.
pub const MAX_CHILDREN_PER_GRANT: usize = 4;
/// Grants (root and child, live or dead) one session may hold (kernel review
/// 1, H4); further `order run` and call 73 are refused.
pub const MAX_GRANTS_PER_SESSION: usize = 64;

/// A verified time input (design 7.1 `Accepted`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TimeAccepted {
    pub round: u64,
    pub round_start_ms: u64,
}

/// Why the kernel's time step refused (design 5.2 step 9, 7.1).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClockError {
    /// Less than 128 KiB of kernel heap free (RESOURCE_LOW).
    ResourceLow,
    /// BEACON_INVALID.
    Invalid,
    /// BEACON_STALE.
    Stale,
    /// CLOCK_INCONSISTENT.
    Inconsistent,
    /// CLOCK_UNAVAILABLE.
    Unavailable,
    /// ARITH_OVERFLOW.
    Overflow,
    /// INTERNAL_ERROR (engineer C's `TimeError::Internal`).
    Internal,
}

impl ClockError {
    /// The reason code.
    pub fn reason(self) -> Reason {
        match self {
            ClockError::ResourceLow => Reason::ResourceLow,
            ClockError::Invalid => Reason::BeaconInvalid,
            ClockError::Stale => Reason::BeaconStale,
            ClockError::Inconsistent => Reason::ClockInconsistent,
            ClockError::Unavailable => Reason::ClockUnavailable,
            ClockError::Overflow => Reason::ArithOverflow,
            ClockError::Internal => Reason::InternalError,
        }
    }
}

/// Step 9 of design 5.2, done by the kernel: check free heap, verify the
/// beacon (or take it from the verified cache), offer it to the time
/// source, which moves its high-water mark. Called at most once per call.
pub trait Clock {
    fn accept(&mut self, round: u64, sig: &[u8; 48]) -> Result<TimeAccepted, ClockError>;
}

/// The open session (design 5.1).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Session {
    pub id: u64,
    pub name: String,
    pub p_ref: u64,
    pub unit: u64,
    pub limits: Limits,
    pub buy_notional: u128,
    pub sell_qty: u64,
    pub orders_signed: u64,
}

/// One grant of `cap:order:sign` (design 5.1).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Grant {
    pub pid: u64,
    /// 0 for a root grant.
    pub parent_pid: u64,
    /// 1 (root) to 4.
    pub depth: u32,
    pub session: u64,
    pub limits: Limits,
    pub buy_notional: u128,
    pub sell_qty: u64,
    pub orders_signed: u64,
    pub live: bool,
}

/// One kernel-issued client order id (design 2.5).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IssuedId {
    pub seq: u64,
    pub pid: u64,
    pub session: u64,
    pub symbol: Symbol,
    pub side: Side,
    pub quantity: u64,
    pub price: u64,
    pub tif: Tif,
    pub round: u64,
    /// Cancels signed for this id (repeats allowed, design 5.3).
    pub cancels_signed: u64,
}

/// Operator command errors (shell output; the kernel decides whether it
/// writes a record for them).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OpError {
    /// Name not `[A-Za-z0-9._-]{1,32}`.
    BadName,
    /// A value outside table 2.7, `pref`/`unit` 0, or above the symbol's
    /// maxima.
    OutOfRange,
    /// A unit order at the collar's lower edge would be below 5 USDT.
    BelowMinNotional,
    /// ETHUSDT on the allow list (design 4.1).
    SymbolHasNoFilters,
    /// No session open.
    NoSession,
    /// Reenable with no level at its throttle.
    NotThrottled,
    /// A pid that already has a grant.
    DuplicateGrant,
    /// Grant table full.
    GrantTableFull,
    /// Checked arithmetic overflowed.
    ArithOverflow,
    /// Parent grant missing or dead.
    NoParent,
    /// Grant depth above 4.
    GrantDepth,
    /// Child limits above the parent's effective limits.
    GrantWider,
    /// Payload could not be built or signed.
    Internal,
}

impl OpError {
    /// Name for the shell and `detail`.
    pub fn name(self) -> &'static str {
        match self {
            OpError::BadName => "BAD_NAME",
            OpError::OutOfRange => "OUT_OF_RANGE",
            OpError::BelowMinNotional => "BELOW_MIN_NOTIONAL",
            OpError::SymbolHasNoFilters => "SYMBOL_HAS_NO_FILTERS",
            OpError::NoSession => "NO_SESSION",
            OpError::NotThrottled => "NOT_THROTTLED",
            OpError::DuplicateGrant => "DUPLICATE_GRANT",
            OpError::GrantTableFull => "GRANT_TABLE_FULL",
            OpError::ArithOverflow => "ARITH_OVERFLOW",
            OpError::NoParent => "NO_PARENT",
            OpError::GrantDepth => "GRANT_DEPTH",
            OpError::GrantWider => "GRANT_WIDER",
            OpError::Internal => "INTERNAL",
        }
    }
}

/// The outcome of one call to 71, 73 or 74.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Decision {
    pub reason: Reason,
    /// The record to append, or `None` (SERVICE_DISABLED, SERVICE_CLOSED,
    /// or a refusal over the cap of design 5.6a). The kernel appends it,
    /// writes the returned seq into the output, and, for a signed request,
    /// prints [`crate::payload::signed_line`] after the record line.
    pub record: Option<OrderRecord>,
    /// `true` when the record was withheld by the refusal cap.
    pub suppressed: bool,
    /// The signed request (SIGNED only).
    pub signed: Option<Signed>,
    pub method: Option<Method>,
    pub path: Option<Path>,
    /// Client order id sequence number (NEW and CANCEL when known, else 0).
    pub client_seq: u64,
    /// Round used, 0 if the time step was not reached.
    pub round_used: u64,
    /// Timestamp put into the request, 0 if not signed.
    pub timestamp_ms: u64,
    /// The policy snapshot after the decision, and whether it changed (the
    /// kernel prints `[ORDER-POLICY] <snapshot>` before the record when it
    /// did).
    pub snapshot: String,
    pub policy_changed: bool,
    /// Call 74: the session limits after the call.
    pub session_limits: Limits,
}

impl Decision {
    fn new(reason: Reason) -> Decision {
        Decision {
            reason,
            record: None,
            suppressed: false,
            signed: None,
            method: None,
            path: None,
            client_seq: 0,
            round_used: 0,
            timestamp_ms: 0,
            snapshot: String::new(),
            policy_changed: false,
            session_limits: Limits::default(),
        }
    }

    /// `OrderOut` for call 71, given the seq the chain gave the record
    /// (`u64::MAX` if none), the decision tick and the handler cycles.
    pub fn order_out(&self, record_seq: u64, tick: u64, cycles: u64) -> crate::abi::OrderOut {
        let mut o = crate::abi::OrderOut {
            reason: self.reason as u32,
            record_seq,
            decision_tick: tick,
            handler_cycles: cycles,
            round_used: self.round_used,
            timestamp_ms: self.timestamp_ms,
            client_seq: self.client_seq,
            ..Default::default()
        };
        if let Some(s) = &self.signed {
            o.action_sha256 = s.action_sha256;
            o.query = s.signed_request.as_bytes().to_vec();
            o.method = self.method.map_or(0, |m| m as u32);
            o.path = self.path.map_or(0, |p| p as u32);
        }
        o
    }
}

/// Arguments of `order session open` (design 5.5).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionParams {
    pub name: String,
    pub p_ref: u64,
    pub unit: u64,
    pub limits: Limits,
}

impl SessionParams {
    /// `name=<n>;pref=<n>;unit=<n>;q=..;...;thr=..` for `detail`.
    pub fn detail(&self) -> String {
        let mut s = String::from("name=");
        s.push_str(&self.name);
        s.push_str(";pref=");
        push_u64(self.p_ref, &mut s);
        s.push_str(";unit=");
        push_u64(self.unit, &mut s);
        s.push(';');
        s.push_str(&self.limits.kv());
        s
    }
}

/// Session name rule: `[A-Za-z0-9._-]{1,32}`.
pub fn session_name_ok(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_SESSION_NAME
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'.' || c == b'_' || c == b'-')
}

/// Checks of `order session open` (design 5.5), with the allow list.
pub fn check_session_params(p: &SessionParams, allow: &[Symbol]) -> Result<(), OpError> {
    if !session_name_ok(&p.name) {
        return Err(OpError::BadName);
    }
    if allow.iter().any(|s| s.filters().is_none()) {
        return Err(OpError::SymbolHasNoFilters);
    }
    let f = Symbol::BtcUsdt
        .filters()
        .ok_or(OpError::SymbolHasNoFilters)?;
    if !p.limits.in_range()
        || p.p_ref == 0
        || p.unit == 0
        || p.p_ref > f.max_price
        || p.unit > f.max_qty
    {
        return Err(OpError::OutOfRange);
    }
    // unit * pref * (10000 - collar) >= MIN_NOTIONAL_UNITS * 10000, u128.
    let lhs = u128::from(p.unit)
        .checked_mul(u128::from(p.p_ref))
        .and_then(|x| {
            x.checked_mul(u128::from(
                BPS.saturating_sub(u64::from(p.limits.collar_bps)),
            ))
        })
        .ok_or(OpError::ArithOverflow)?;
    let rhs = u128::from(MIN_NOTIONAL_UNITS)
        .checked_mul(u128::from(BPS))
        .ok_or(OpError::ArithOverflow)?;
    if lhs < rhs {
        return Err(OpError::BelowMinNotional);
    }
    Ok(())
}

/// A grant slot reserved by call 73's first part (design 6.2).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SpawnPlan {
    pub parent_pid: u64,
    pub session: u64,
    pub depth: u32,
    pub limits: Limits,
    pub role: [u8; 16],
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct CapEntry {
    pid: u64,
    round: u64,
    written: u32,
    suppressed: u64,
}

/// The whole order book of one boot.
#[derive(Clone, Debug)]
pub struct Book {
    boot_key_id: [u8; 32],
    allow: Vec<Symbol>,
    session: Option<Session>,
    next_session_id: u64,
    grants: Vec<Grant>,
    reserved_grants: usize,
    ids: Vec<IssuedId>,
    next_cid_seq: u64,
    rounds: RoundCounter,
    caution: Vec<(u64, u64)>,
    caps: Vec<CapEntry>,
    last_snapshot: String,
}

fn kind_name(raw: Option<&RawOrderIn>) -> &'static str {
    match raw {
        Some(r) if r.kind == 2 => "cancel",
        _ => "new",
    }
}

impl Book {
    /// An empty book for a boot whose key id is `boot_key_id`. The allow
    /// list starts empty (design 9.1).
    pub fn new(boot_key_id: [u8; 32]) -> Book {
        Book {
            boot_key_id,
            allow: Vec::new(),
            session: None,
            next_session_id: 1,
            grants: Vec::new(),
            reserved_grants: 0,
            ids: Vec::new(),
            next_cid_seq: 1,
            rounds: RoundCounter::default(),
            caution: Vec::new(),
            caps: Vec::new(),
            last_snapshot: String::new(),
        }
    }

    // ---------------------------------------------------------------- reads

    /// The open session.
    pub fn session(&self) -> Option<&Session> {
        self.session.as_ref()
    }
    /// Every grant of the boot.
    pub fn grants(&self) -> &[Grant] {
        &self.grants
    }
    /// Every issued id of the boot.
    pub fn issued(&self) -> &[IssuedId] {
        &self.ids
    }
    /// The round counters (round = the highest round seen by the book).
    pub fn rounds(&self) -> RoundCounter {
        self.rounds
    }
    /// The allow list.
    pub fn allow_list(&self) -> &[Symbol] {
        &self.allow
    }

    /// The policy snapshot now (design 9.1).
    pub fn snapshot(&self, source: &str) -> String {
        let empty = Limits::default();
        let parts = match &self.session {
            Some(s) => SnapshotParts {
                session_id: s.id,
                name: &s.name,
                p_ref: s.p_ref,
                unit: s.unit,
                limits: s.limits,
                allow: &self.allow,
                source,
            },
            None => SnapshotParts {
                session_id: 0,
                name: "",
                p_ref: 0,
                unit: 0,
                limits: empty,
                allow: &self.allow,
                source,
            },
        };
        snapshot(&parts)
    }

    /// The `exposure` member now: the session's counters, empty if none.
    pub fn exposure(&self) -> String {
        match &self.session {
            Some(s) => exposure(
                s.buy_notional,
                s.sell_qty,
                s.orders_signed,
                self.rounds.orders,
                self.rounds.msgs,
            ),
            None => String::new(),
        }
    }

    fn grant_index(&self, pid: u64) -> Option<usize> {
        self.grants.iter().position(|g| g.pid == pid)
    }

    fn live_grant_index(&self, pid: u64) -> Option<usize> {
        let sid = self.session.as_ref()?.id;
        self.grant_index(pid).filter(|&i| {
            self.grants
                .get(i)
                .is_some_and(|g| g.live && g.session == sid)
        })
    }

    /// Indices of the grants from `pid` up to its root, following
    /// `parent_pid` (bounded by the depth limit).
    fn path_of(&self, pid: u64) -> Vec<usize> {
        let mut out = Vec::new();
        let mut cur = pid;
        for _ in 0..=MAX_GRANT_DEPTH {
            match self.grant_index(cur) {
                Some(i) => {
                    out.push(i);
                    match self.grants.get(i) {
                        Some(g) if g.parent_pid != 0 => cur = g.parent_pid,
                        _ => break,
                    }
                }
                None => break,
            }
        }
        out
    }

    /// Effective limits of `pid`: the minimum over the session's limits and
    /// every grant on its path; the session's alone without a grant.
    pub fn effective_limits(&self, pid: u64) -> Option<Limits> {
        let s = self.session.as_ref()?;
        let mut l = s.limits;
        for i in self.path_of(pid) {
            if let Some(g) = self.grants.get(i) {
                l = l.min(&g.limits);
            }
        }
        Some(l)
    }

    /// Whether `ancestor` is `pid` or above it in the grant tree.
    pub fn is_ancestor_or_self(&self, ancestor: u64, pid: u64) -> bool {
        pid == ancestor
            || self
                .path_of(pid)
                .iter()
                .any(|&i| self.grants.get(i).is_some_and(|g| g.pid == ancestor))
    }

    /// `pid` and every pid below it through `parent_pid` links, live or
    /// dead (design 15.1 `subtree_of`).
    pub fn subtree_of(&self, pid: u64) -> Vec<u64> {
        let mut out = alloc::vec![pid];
        let mut i = 0;
        while let Some(&p) = out.get(i) {
            for g in &self.grants {
                if g.parent_pid == p && g.pid != 0 && !out.contains(&g.pid) {
                    out.push(g.pid);
                }
            }
            i = i.saturating_add(1);
        }
        out
    }

    // ---------------------------------------------------------- record bits

    fn base_record(&self, ctx: &RecordCtx, kind: &str) -> OrderRecord {
        let mut r = OrderRecord::from_ctx(ctx);
        r.kind = String::from(kind);
        r.session = self.session.as_ref().map_or(0, |s| s.id);
        r
    }

    fn finish_record(&mut self, ctx: &RecordCtx, r: &mut OrderRecord) -> (String, bool) {
        let snap = self.snapshot(&ctx.time_source);
        r.limits_sha256 = snapshot_sha256_hex(&snap);
        r.policy = snap.clone();
        r.exposure = self.exposure();
        r.session = self.session.as_ref().map_or(0, |s| s.id);
        let changed = snap != self.last_snapshot;
        self.last_snapshot = snap.clone();
        (snap, changed)
    }

    /// Account the refusal cap (design 5.6a) and add `suppressed=<n>` to a
    /// record this pid causes. Returns `false` if the record must be
    /// withheld.
    fn cap_and_tag(&mut self, pid: u64, refused: bool, r: &mut OrderRecord) -> bool {
        let round = self.rounds.round;
        let idx = match self.caps.iter().position(|c| c.pid == pid) {
            Some(i) => i,
            None => {
                self.caps.push(CapEntry {
                    pid,
                    round,
                    written: 0,
                    suppressed: 0,
                });
                self.caps.len().saturating_sub(1)
            }
        };
        let Some(c) = self.caps.get_mut(idx) else {
            return true;
        };
        if c.round != round {
            c.round = round;
            c.written = 0;
        }
        if refused {
            if c.written >= REFUSAL_CAP {
                c.suppressed = c.suppressed.saturating_add(1);
                return false;
            }
            c.written = c.written.saturating_add(1);
        }
        if c.suppressed > 0 {
            let mut d = String::new();
            if !r.detail.is_empty() {
                d.push_str(&r.detail);
                d.push(';');
            }
            d.push_str("suppressed=");
            push_u64(c.suppressed, &mut d);
            r.detail = d;
            c.suppressed = 0;
        }
        true
    }

    /// Records already written for `pid` in the current round under the cap
    /// of 5.6a.
    fn cap_written(&self, pid: u64) -> u32 {
        let round = self.rounds.round;
        self.caps
            .iter()
            .find(|c| c.pid == pid && c.round == round)
            .map_or(0, |c| c.written)
    }

    /// Count a call-74 APPLIED record against the cap (kernel review 1, H2).
    fn cap_count_success(&mut self, pid: u64) {
        let round = self.rounds.round;
        if let Some(c) = self.caps.iter_mut().find(|c| c.pid == pid) {
            if c.round != round {
                c.round = round;
                c.written = 0;
            }
            c.written = c.written.saturating_add(1);
        }
    }

    fn conclude(&mut self, ctx: &RecordCtx, mut d: Decision, mut r: OrderRecord) -> Decision {
        let refused = !d.reason.is_success();
        r.decision = String::from(match d.reason {
            Reason::Signed => "signed",
            Reason::Applied => "applied",
            Reason::Granted => "granted",
            _ => "refused",
        });
        r.reason_code = String::from(d.reason.name());
        let (snap, changed) = self.finish_record(ctx, &mut r);
        d.snapshot = snap;
        d.policy_changed = changed;
        d.session_limits = self.session.as_ref().map(|s| s.limits).unwrap_or_default();
        if self.cap_and_tag(ctx.pid, refused, &mut r) {
            d.record = Some(r);
        } else {
            d.suppressed = true;
        }
        d
    }

    /// Move the round counters to an accepted round (design 5.4). The
    /// kernel calls this for every beacon the time source accepted outside
    /// call 71 too (`order beacon`, `order kill`, `order cancel-all`).
    /// Returns `false` for a round below the counters' round.
    pub fn note_round(&mut self, round: u64) -> bool {
        self.rounds.advance(round)
    }

    // ------------------------------------------------------------ call 71

    /// Call 71 `OrderSign` (design 5.2, 5.3). `key` is `(secret, public
    /// key)`, `None` when the service is disabled (no record); `closed` is
    /// the service state after `order close` (no record). `input` is the
    /// kernel's copy of the caller's bytes at the length the caller gave.
    #[allow(clippy::too_many_arguments)]
    pub fn sign_call(
        &mut self,
        ctx: &RecordCtx,
        held: &[String],
        input: &[u8],
        clock: &mut dyn Clock,
        key: Option<(&[u8; 32], &[u8; 32])>,
        closed: bool,
    ) -> Decision {
        // 1. Service.
        let Some((secret, pub_key)) = key else {
            return Decision::new(Reason::ServiceDisabled);
        };
        if closed {
            return Decision::new(Reason::ServiceClosed);
        }
        let raw = RawOrderIn::parse(input);
        let mut rec = self.base_record(ctx, kind_name(raw.as_ref()));
        // 2. Exact token.
        if !holds_exact(held, TOKEN_SIGN) {
            return self.conclude(ctx, Decision::new(Reason::CapabilityMissing), rec);
        }
        // 3. Decode.
        let Some(raw) = raw else {
            return self.conclude(ctx, Decision::new(Reason::BadArgument), rec);
        };
        fill_raw(&mut rec, &raw);
        let req = match decode_order_in(&raw) {
            Ok(r) => r,
            Err(e) => return self.conclude(ctx, Decision::new(e), rec),
        };
        // 5. Session and grant.
        if self.session.is_none() {
            return self.conclude(ctx, Decision::new(Reason::SessionNone), rec);
        }
        if self.live_grant_index(ctx.pid).is_none() {
            return self.conclude(ctx, Decision::new(Reason::NoGrant), rec);
        }
        match req {
            Request::New(o) => {
                let mut d = Decision::new(Reason::Signed);
                let r =
                    self.decide_new(ctx.pid, &o, &raw, clock, secret, pub_key, &mut d, &mut rec);
                d.reason = r;
                self.conclude(ctx, d, rec)
            }
            Request::Cancel(c) => {
                let mut d = Decision::new(Reason::Signed);
                let r = self.decide_cancel(
                    ctx.pid,
                    c.symbol,
                    c.cancel_seq,
                    &raw,
                    clock,
                    secret,
                    pub_key,
                    &mut d,
                    &mut rec,
                );
                d.reason = r;
                self.conclude(ctx, d, rec)
            }
        }
    }

    fn time_step(
        &mut self,
        raw: &RawOrderIn,
        clock: &mut dyn Clock,
        d: &mut Decision,
        rec: &mut OrderRecord,
    ) -> Result<TimeAccepted, Reason> {
        // Design revision 7 (16 q17, adopted): a refusal for a time-source
        // reason carries the round the process offered, `typed=<round>`, as
        // refused OP_BEACON and CANCEL_ALL records already do, so the
        // verifier can check a BEACON_STALE round was below the mark.
        // INTERNAL_ERROR is a kernel inconsistency and gets no `typed`.
        let acc = clock.accept(raw.beacon_round, &raw.beacon_sig).map_err(|e| {
            if e != ClockError::Internal {
                let mut t = String::from("typed=");
                push_u64(raw.beacon_round, &mut t);
                rec.detail = t;
            }
            e.reason()
        })?;
        // The time source refuses rounds below its mark, so this only fails
        // if the kernel's mark and the book's counters disagree.
        if !self.rounds.advance(acc.round) {
            return Err(Reason::InternalError);
        }
        d.round_used = acc.round;
        rec.round = acc.round;
        if round_start_ms(acc.round) != Some(acc.round_start_ms) {
            return Err(Reason::InternalError);
        }
        Ok(acc)
    }

    #[allow(clippy::too_many_arguments)]
    fn decide_new(
        &mut self,
        pid: u64,
        o: &NewOrder,
        raw: &RawOrderIn,
        clock: &mut dyn Clock,
        secret: &[u8; 32],
        pub_key: &[u8; 32],
        d: &mut Decision,
        rec: &mut OrderRecord,
    ) -> Reason {
        // 6. Allow list. A symbol with no filters is treated as not allowed.
        if !self.allow.contains(&o.symbol) {
            return Reason::PolicySymbol;
        }
        let Some(f) = o.symbol.filters() else {
            return Reason::PolicySymbol;
        };
        // 7. Type and time in force.
        if o.order_type != OrderType::Limit {
            return Reason::PolicyOrderType;
        }
        if !matches!(o.tif, Tif::Gtc | Tif::Ioc) {
            return Reason::PolicyTif;
        }
        // 8. Scales and ranges, before any arithmetic.
        if o.qty_scale != f.qd || o.quantity == 0 || o.quantity > f.max_qty {
            return Reason::BadQuantity;
        }
        if o.price_scale != f.pd || o.price == 0 || o.price > f.max_price {
            return Reason::BadPrice;
        }
        // 9. Time.
        let acc = match self.time_step(raw, clock, d, rec) {
            Ok(a) => a,
            Err(e) => return e,
        };
        let path = self.path_of(pid);
        let Some(s) = self.session.as_ref() else {
            return Reason::SessionNone;
        };
        // 10. Order-count throttle at every level, compared with >=.
        if s.orders_signed >= u64::from(s.limits.throttle)
            || path.iter().any(|&i| {
                self.grants
                    .get(i)
                    .is_some_and(|g| g.orders_signed >= u64::from(g.limits.throttle))
            })
        {
            return Reason::SessionThrottled;
        }
        let Some(eff) = self.effective_limits(pid) else {
            return Reason::SessionNone;
        };
        // 11. Rate.
        if self.rounds.orders >= eff.orders_per_round {
            return Reason::PolicyOrderRate;
        }
        if self.rounds.msgs >= eff.msgs_per_round {
            return Reason::PolicyMessageRate;
        }
        // 12 to 14. Per-order fields at their effective values.
        if o.quantity > eff.q_ord {
            return Reason::PolicyOrderVolume;
        }
        let n = notional(o.quantity, o.price);
        if n > u128::from(eff.v_ord) {
            return Reason::PolicyOrderValue;
        }
        if !in_collar(o.price, s.p_ref, eff.collar_bps) {
            return Reason::PolicyCollar;
        }
        // 15. Budgets at every level: compute every new counter first.
        let new_session = match o.side {
            Side::Buy => match s.buy_notional.checked_add(n) {
                Some(b) if b > u128::from(s.limits.k_max) => return Reason::PolicyCapital,
                Some(b) => (b, s.sell_qty),
                None => return Reason::ArithOverflow,
            },
            Side::Sell => match s.sell_qty.checked_add(o.quantity) {
                Some(q) if q > s.limits.s_max => return Reason::PolicySellQty,
                Some(q) => (s.buy_notional, q),
                None => return Reason::ArithOverflow,
            },
        };
        let Some(session_signed) = s.orders_signed.checked_add(1) else {
            return Reason::ArithOverflow;
        };
        let mut new_grants: Vec<(usize, u128, u64, u64)> = Vec::with_capacity(path.len());
        for &i in &path {
            let Some(g) = self.grants.get(i) else {
                return Reason::InternalError;
            };
            let (b, q) = match o.side {
                Side::Buy => match g.buy_notional.checked_add(n) {
                    Some(b) if b > u128::from(g.limits.k_max) => return Reason::PolicyCapital,
                    Some(b) => (b, g.sell_qty),
                    None => return Reason::ArithOverflow,
                },
                Side::Sell => match g.sell_qty.checked_add(o.quantity) {
                    Some(q) if q > g.limits.s_max => return Reason::PolicySellQty,
                    Some(q) => (g.buy_notional, q),
                    None => return Reason::ArithOverflow,
                },
            };
            let Some(c) = g.orders_signed.checked_add(1) else {
                return Reason::ArithOverflow;
            };
            new_grants.push((i, b, q, c));
        }
        let (Some(ro), Some(rm)) = (
            self.rounds.orders.checked_add(1),
            self.rounds.msgs.checked_add(1),
        ) else {
            return Reason::ArithOverflow;
        };
        // 16. A free client order id.
        let seq = self.next_cid_seq;
        if seq > CID_SEQ_MAX || self.ids.len() >= ID_TABLE_CAP {
            return Reason::IdTableFull;
        }
        let Some(cid) = client_order_id(&self.boot_key_id, seq) else {
            return Reason::IdTableFull;
        };
        // 17. Build, sign, self-verify.
        let Some(payload) = new_order_payload(
            o.symbol,
            o.side,
            o.tif,
            o.quantity,
            o.price,
            &cid,
            acc.round_start_ms,
        ) else {
            return Reason::InternalError;
        };
        let signed = match sign(secret, pub_key, &payload) {
            Ok(s) => s,
            Err(e) => return e,
        };
        if signed.signed_request.len() > QUERY_CAP {
            return Reason::InternalError;
        }
        let Some(next_seq) = seq.checked_add(1) else {
            return Reason::ArithOverflow;
        };
        // 18. Commit.
        let sid = s.id;
        if let Some(s) = self.session.as_mut() {
            s.buy_notional = new_session.0;
            s.sell_qty = new_session.1;
            s.orders_signed = session_signed;
        }
        for (i, b, q, c) in new_grants {
            if let Some(g) = self.grants.get_mut(i) {
                g.buy_notional = b;
                g.sell_qty = q;
                g.orders_signed = c;
            }
        }
        self.rounds.orders = ro;
        self.rounds.msgs = rm;
        self.next_cid_seq = next_seq;
        self.ids.push(IssuedId {
            seq,
            pid,
            session: sid,
            symbol: o.symbol,
            side: o.side,
            quantity: o.quantity,
            price: o.price,
            tif: o.tif,
            round: acc.round,
            cancels_signed: 0,
        });
        rec.client_order_id = cid;
        put_signed(rec, &signed, acc.round_start_ms);
        d.client_seq = seq;
        d.timestamp_ms = acc.round_start_ms;
        d.method = Some(Method::Post);
        d.path = Some(Path::Order);
        d.signed = Some(signed);
        Reason::Signed
    }

    #[allow(clippy::too_many_arguments)]
    fn decide_cancel(
        &mut self,
        pid: u64,
        symbol: Symbol,
        cancel_seq: u64,
        raw: &RawOrderIn,
        clock: &mut dyn Clock,
        secret: &[u8; 32],
        pub_key: &[u8; 32],
        d: &mut Decision,
        rec: &mut OrderRecord,
    ) -> Reason {
        let Some(idx) = self.ids.iter().position(|x| x.seq == cancel_seq) else {
            return Reason::BadCancelId;
        };
        let Some(id) = self.ids.get(idx).cloned() else {
            return Reason::BadCancelId;
        };
        if id.symbol != symbol {
            return Reason::BadCancelId;
        }
        let Some(cid) = client_order_id(&self.boot_key_id, id.seq) else {
            return Reason::InternalError;
        };
        rec.client_order_id = cid.clone();
        d.client_seq = id.seq;
        if !self.is_ancestor_or_self(pid, id.pid) {
            return Reason::CancelNotOwned;
        }
        let acc = match self.time_step(raw, clock, d, rec) {
            Ok(a) => a,
            Err(e) => return e,
        };
        let Some(eff) = self.effective_limits(pid) else {
            return Reason::SessionNone;
        };
        if self.rounds.msgs >= eff.msgs_per_round {
            return Reason::PolicyMessageRate;
        }
        let (Some(rm), Some(cs)) = (
            self.rounds.msgs.checked_add(1),
            id.cancels_signed.checked_add(1),
        ) else {
            return Reason::ArithOverflow;
        };
        let Some(payload) = cancel_payload(symbol, &cid, acc.round_start_ms) else {
            return Reason::InternalError;
        };
        let signed = match sign(secret, pub_key, &payload) {
            Ok(s) => s,
            Err(e) => return e,
        };
        if signed.signed_request.len() > QUERY_CAP {
            return Reason::InternalError;
        }
        self.rounds.msgs = rm;
        if let Some(x) = self.ids.get_mut(idx) {
            x.cancels_signed = cs;
        }
        put_signed(rec, &signed, acc.round_start_ms);
        d.timestamp_ms = acc.round_start_ms;
        d.method = Some(Method::Delete);
        d.path = Some(Path::Order);
        d.signed = Some(signed);
        Reason::Signed
    }

    // ------------------------------------------------------------ call 73

    /// Call 73 `OrderSpawn`, first part (design 6.2): check and reserve a
    /// grant slot. On `Err` the decision carries the refusal record. On
    /// `Ok` the kernel releases ORDER, spawns the child, then calls
    /// [`Book::spawn_commit`] or [`Book::spawn_failed`].
    pub fn spawn_check(
        &mut self,
        ctx: &RecordCtx,
        held: &[String],
        input: &[u8],
        closed: bool,
    ) -> Result<SpawnPlan, alloc::boxed::Box<Decision>> {
        if closed {
            return Err(alloc::boxed::Box::new(Decision::new(Reason::ServiceClosed)));
        }
        let rec = self.base_record(ctx, "grant");
        let r = self.spawn_reason(ctx.pid, held, input);
        match r {
            Ok(plan) => {
                self.reserved_grants = self.reserved_grants.saturating_add(1);
                Ok(plan)
            }
            Err((reason, limits)) => {
                let mut rec = rec;
                if let Some(l) = limits {
                    rec.detail = l.kv();
                }
                Err(alloc::boxed::Box::new(self.conclude(
                    ctx,
                    Decision::new(reason),
                    rec,
                )))
            }
        }
    }

    fn spawn_reason(
        &self,
        pid: u64,
        held: &[String],
        input: &[u8],
    ) -> Result<SpawnPlan, (Reason, Option<Limits>)> {
        if !holds_exact(held, TOKEN_SIGN) {
            return Err((Reason::CapabilityMissing, None));
        }
        let si = SpawnIn::decode(input).map_err(|e| (e, None))?;
        let l = Some(si.limits);
        let Some(s) = self.session.as_ref() else {
            return Err((Reason::SessionNone, l));
        };
        let Some(gi) = self.live_grant_index(pid) else {
            return Err((Reason::NoGrant, l));
        };
        let depth = self
            .grants
            .get(gi)
            .map_or(MAX_GRANT_DEPTH, |g| g.depth)
            .saturating_add(1);
        if depth > MAX_GRANT_DEPTH {
            return Err((Reason::GrantDepth, l));
        }
        let eff = self.effective_limits(pid).ok_or((Reason::SessionNone, l))?;
        if !si.limits.all_le(&eff) {
            return Err((Reason::GrantWider, l));
        }
        if self.grants.len().saturating_add(self.reserved_grants) >= GRANT_TABLE_CAP {
            return Err((Reason::SpawnFailed, l));
        }
        // Kernel review 1, H4: bounded breadth per grant and per session
        // (children ever granted, live or dead, so churn cannot refill).
        let children = self.grants.iter().filter(|g| g.parent_pid == pid).count();
        let in_session = self.grants.iter().filter(|g| g.session == s.id).count();
        if children >= MAX_CHILDREN_PER_GRANT
            || in_session.saturating_add(self.reserved_grants) >= MAX_GRANTS_PER_SESSION
        {
            return Err((Reason::SpawnFailed, l));
        }
        Ok(SpawnPlan {
            parent_pid: pid,
            session: s.id,
            depth,
            limits: si.limits,
            role: si.role,
        })
    }

    /// Call 73, third part after a successful spawn: insert the child's
    /// grant and return the GRANTED decision (record pid = the child,
    /// `parent_pid` = the caller). `ctx.pid` must be the child pid. If the
    /// session changed in between, the grant is inserted dead.
    pub fn spawn_commit(&mut self, ctx: &RecordCtx, plan: &SpawnPlan, child_pid: u64) -> Decision {
        self.reserved_grants = self.reserved_grants.saturating_sub(1);
        let live = self.session.as_ref().is_some_and(|s| s.id == plan.session);
        let mut rec = self.base_record(ctx, "grant");
        rec.parent_pid = plan.parent_pid;
        rec.detail = grant_detail(&plan.limits);
        if self.grant_index(child_pid).is_some() || self.grants.len() >= GRANT_TABLE_CAP {
            return self.conclude(ctx, Decision::new(Reason::SpawnFailed), rec);
        }
        self.grants.push(Grant {
            pid: child_pid,
            parent_pid: plan.parent_pid,
            depth: plan.depth,
            session: plan.session,
            limits: plan.limits,
            buy_notional: 0,
            sell_qty: 0,
            orders_signed: 0,
            live,
        });
        let reason = if live {
            Reason::Granted
        } else {
            Reason::NoGrant
        };
        self.conclude(ctx, Decision::new(reason), rec)
    }

    /// Call 73, third part after a failed spawn: free the reservation and
    /// return SPAWN_FAILED (record pid = the caller).
    pub fn spawn_failed(&mut self, ctx: &RecordCtx, plan: &SpawnPlan) -> Decision {
        self.reserved_grants = self.reserved_grants.saturating_sub(1);
        let mut rec = self.base_record(ctx, "grant");
        rec.detail = plan.limits.kv();
        self.conclude(ctx, Decision::new(Reason::SpawnFailed), rec)
    }

    // ------------------------------------------------------------ call 74

    /// Call 74 `OrderTighten` (design 6.4): every proposed field at most
    /// the current session value, else TIGHTEN_LOOSENS and nothing applied.
    pub fn tighten_call(
        &mut self,
        ctx: &RecordCtx,
        held: &[String],
        input: &[u8],
        closed: bool,
    ) -> Decision {
        if closed {
            return Decision::new(Reason::ServiceClosed);
        }
        let mut rec = self.base_record(ctx, "tighten");
        if !holds_exact(held, TOKEN_TIGHTEN) {
            return self.conclude(ctx, Decision::new(Reason::CapabilityMissing), rec);
        }
        // Kernel review 1, H2: every call-74 record (APPLIED included) counts
        // against the cap of 5.6a; past it the call is refused (and the
        // refusal is not recorded), so one process cannot flood the chain.
        if self.cap_written(ctx.pid) >= REFUSAL_CAP {
            return self.conclude(ctx, Decision::new(Reason::PolicyMessageRate), rec);
        }
        let t = match TightenIn::decode(input) {
            Ok(t) => t,
            Err(e) => return self.conclude(ctx, Decision::new(e), rec),
        };
        rec.detail = tighten_detail(&t);
        let bound = self
            .session
            .as_ref()
            .is_some_and(|s| s.id == t.session_id && self.caution.contains(&(ctx.pid, s.id)));
        if !bound {
            return self.conclude(ctx, Decision::new(Reason::SessionNone), rec);
        }
        let Some(s) = self.session.as_mut() else {
            return self.conclude(ctx, Decision::new(Reason::SessionNone), rec);
        };
        let mut next = s.limits;
        for i in 0..Limits::FIELDS {
            if t.mask & (1 << i) != 0 {
                if t.limits.field(i) > s.limits.field(i) {
                    return self.conclude(ctx, Decision::new(Reason::TightenLoosens), rec);
                }
                next.take_field(i, &t.limits);
            }
        }
        // A tighten that changes nothing (mask 0, or every proposed value
        // equal to the current one) is not an event: BAD_ARGUMENT, under the
        // refusal cap (kernel review 1, H2).
        if next == s.limits {
            return self.conclude(ctx, Decision::new(Reason::BadArgument), rec);
        }
        s.limits = next;
        let d = self.conclude(ctx, Decision::new(Reason::Applied), rec);
        self.cap_count_success(ctx.pid);
        d
    }

    /// Bind a caution process to the open session (`order run
    /// order-caution`, design 6.3).
    pub fn bind_caution(&mut self, pid: u64) -> Result<(), OpError> {
        let sid = self.session.as_ref().ok_or(OpError::NoSession)?.id;
        if !self.caution.contains(&(pid, sid)) {
            self.caution.push((pid, sid));
        }
        Ok(())
    }

    // ------------------------------------------------------ grant table API

    /// Insert a grant (design 15.1 `grant_insert`). `parent_pid` 0 makes a
    /// root grant with `limits` (for `order run order-agent`, the session's
    /// limits); otherwise the parent must have a live grant in the open
    /// session, the depth stays at most 4, and `limits` must be at most the
    /// parent's effective limits. Returns the depth.
    pub fn grant_insert(
        &mut self,
        pid: u64,
        parent_pid: u64,
        limits: Limits,
    ) -> Result<u32, OpError> {
        let sid = self.session.as_ref().ok_or(OpError::NoSession)?.id;
        if pid == 0 || self.grant_index(pid).is_some() {
            return Err(OpError::DuplicateGrant);
        }
        if self.grants.len().saturating_add(self.reserved_grants) >= GRANT_TABLE_CAP
            || self.grants.iter().filter(|g| g.session == sid).count() >= MAX_GRANTS_PER_SESSION
        {
            return Err(OpError::GrantTableFull);
        }
        let depth = if parent_pid == 0 {
            1
        } else {
            let gi = self.live_grant_index(parent_pid).ok_or(OpError::NoParent)?;
            let d = self
                .grants
                .get(gi)
                .map_or(MAX_GRANT_DEPTH, |g| g.depth)
                .saturating_add(1);
            if d > MAX_GRANT_DEPTH {
                return Err(OpError::GrantDepth);
            }
            let eff = self
                .effective_limits(parent_pid)
                .ok_or(OpError::NoSession)?;
            if !limits.all_le(&eff) {
                return Err(OpError::GrantWider);
            }
            d
        };
        self.grants.push(Grant {
            pid,
            parent_pid,
            depth,
            session: sid,
            limits,
            buy_notional: 0,
            sell_qty: 0,
            orders_signed: 0,
            live: true,
        });
        Ok(depth)
    }

    /// Root grant for `order run order-agent` with the session's limits.
    pub fn root_grant(&mut self, pid: u64) -> Result<u32, OpError> {
        let l = self.session.as_ref().ok_or(OpError::NoSession)?.limits;
        self.grant_insert(pid, 0, l)
    }

    /// Mark dead the grants of `pids` and of every pid below them through
    /// `parent_pid` links, including grants of processes that already
    /// exited (design 6.5, purge hook `order`); also drop caution bindings
    /// of those pids. Returns every pid whose grant or binding it touched.
    pub fn grants_mark_dead(&mut self, pids: &[u64]) -> Vec<u64> {
        let mut all: Vec<u64> = Vec::new();
        for &p in pids {
            for q in self.subtree_of(p) {
                if !all.contains(&q) {
                    all.push(q);
                }
            }
        }
        let mut touched = Vec::new();
        for g in &mut self.grants {
            if all.contains(&g.pid) && g.live {
                g.live = false;
                touched.push(g.pid);
            }
        }
        self.caution.retain(|(p, _)| {
            if all.contains(p) {
                if !touched.contains(p) {
                    touched.push(*p);
                }
                false
            } else {
                true
            }
        });
        touched
    }

    // --------------------------------------------------- operator commands

    /// A record for an operator or boot event, with the session, snapshot
    /// hash and exposure filled. `decision` is `operator` (or `boot` for
    /// BOOT). The kernel sets `round` and other members as the event needs.
    pub fn operator_record(
        &mut self,
        ctx: &RecordCtx,
        name: OpName,
        kind: &str,
        detail: &str,
    ) -> (OrderRecord, String, bool) {
        let mut r = self.base_record(ctx, kind);
        r.decision = String::from(if name == OpName::Boot {
            "boot"
        } else {
            "operator"
        });
        r.reason_code = String::from(name.name());
        r.detail = String::from(detail);
        let (snap, changed) = self.finish_record(ctx, &mut r);
        (r, snap, changed)
    }

    /// `order session open` (design 5.5). Returns the records to append in
    /// order (OP_SESSION_CLOSE if one was open, then OP_SESSION_OPEN), the
    /// snapshot after it, and whether it changed.
    pub fn session_open(
        &mut self,
        ctx: &RecordCtx,
        p: &SessionParams,
    ) -> Result<(Vec<OrderRecord>, String), OpError> {
        check_session_params(p, &self.allow)?;
        let id = self.next_session_id;
        let next = id.checked_add(1).ok_or(OpError::ArithOverflow)?;
        let mut out = Vec::new();
        if self.session.is_some() {
            out.push(self.session_close(ctx)?);
        }
        self.next_session_id = next;
        self.session = Some(Session {
            id,
            name: p.name.clone(),
            p_ref: p.p_ref,
            unit: p.unit,
            limits: p.limits,
            buy_notional: 0,
            sell_qty: 0,
            orders_signed: 0,
        });
        let (r, snap, _) =
            self.operator_record(ctx, OpName::OpSessionOpen, "operator", &p.detail());
        out.push(r);
        Ok((out, snap))
    }

    /// `order session close` (design 5.5): every grant of the session dead,
    /// OP_SESSION_CLOSE with the final counters in `detail`. The record
    /// carries the closed session's id; the snapshot after it has no
    /// session.
    pub fn session_close(&mut self, ctx: &RecordCtx) -> Result<OrderRecord, OpError> {
        let s = self.session.take().ok_or(OpError::NoSession)?;
        for g in &mut self.grants {
            if g.session == s.id {
                g.live = false;
            }
        }
        self.caution.retain(|&(_, sid)| sid != s.id);
        let mut detail = String::from("id=");
        push_u64(s.id, &mut detail);
        detail.push(';');
        detail.push_str(&exposure(
            s.buy_notional,
            s.sell_qty,
            s.orders_signed,
            self.rounds.orders,
            self.rounds.msgs,
        ));
        let (mut r, _, _) = self.operator_record(ctx, OpName::OpSessionClose, "operator", &detail);
        r.session = s.id;
        Ok(r)
    }

    /// `order session reenable` (design 5.5, 5.6).
    pub fn session_reenable(&mut self, ctx: &RecordCtx) -> Result<OrderRecord, OpError> {
        let s = self.session.as_ref().ok_or(OpError::NoSession)?;
        let sid = s.id;
        let reached = s.orders_signed >= u64::from(s.limits.throttle)
            || self.grants.iter().any(|g| {
                g.live && g.session == sid && g.orders_signed >= u64::from(g.limits.throttle)
            });
        if !reached {
            return Err(OpError::NotThrottled);
        }
        if let Some(s) = self.session.as_mut() {
            s.orders_signed = 0;
        }
        for g in &mut self.grants {
            if g.live && g.session == sid {
                g.orders_signed = 0;
            }
        }
        let (r, _, _) = self.operator_record(ctx, OpName::OpReenable, "operator", "");
        Ok(r)
    }

    /// `order allow <symbol>` / `order disallow <symbol>` (OP_POLICY).
    /// Allowing a symbol without filters is refused while a session is open
    /// (it would make the session invalid, design 4.1).
    pub fn set_allowed(
        &mut self,
        ctx: &RecordCtx,
        symbol: Symbol,
        allowed: bool,
    ) -> Result<(OrderRecord, String), OpError> {
        if allowed {
            if symbol.filters().is_none() && self.session.is_some() {
                return Err(OpError::SymbolHasNoFilters);
            }
            if !self.allow.contains(&symbol) {
                self.allow.push(symbol);
            }
        } else {
            self.allow.retain(|&s| s != symbol);
        }
        let mut detail = String::from(if allowed { "allow=" } else { "disallow=" });
        detail.push_str(symbol.name());
        let (r, snap, _) = self.operator_record(ctx, OpName::OpPolicy, "operator", &detail);
        Ok((r, snap))
    }

    /// Cancel-all on BTCUSDT for the kill path and sweeps (design 6.5),
    /// signed at the accepted round's start. Changes no counter and is
    /// exempt from the message limit. `why` is `kill1`, `kill2`, `sweep`
    /// or `resign`; `extra` is appended to `detail` (for example
    /// `beacon=BEACON_STALE`).
    pub fn cancel_all(
        &mut self,
        ctx: &RecordCtx,
        why: &str,
        extra: &str,
        acc: TimeAccepted,
        secret: &[u8; 32],
        pub_key: &[u8; 32],
    ) -> Result<(OrderRecord, Signed), OpError> {
        let ts = checked_ts(acc)?;
        let payload = cancel_all_payload(Symbol::BtcUsdt, ts).ok_or(OpError::Internal)?;
        let signed = sign(secret, pub_key, &payload).map_err(|_| OpError::Internal)?;
        let mut detail = String::from("why=");
        detail.push_str(why);
        if !extra.is_empty() {
            detail.push(';');
            detail.push_str(extra);
        }
        let (mut r, _, _) = self.operator_record(ctx, OpName::CancelAll, "cancel_all", &detail);
        r.decision = String::from("signed");
        r.symbol = String::from(Symbol::BtcUsdt.name());
        r.round = acc.round;
        put_signed(&mut r, &signed, ts);
        Ok((r, signed))
    }

    /// `order account-check` (design 8.3 step 4): the account payload,
    /// signed at the accepted round's start.
    pub fn account_check(
        &mut self,
        ctx: &RecordCtx,
        acc: TimeAccepted,
        secret: &[u8; 32],
        pub_key: &[u8; 32],
    ) -> Result<(OrderRecord, Signed), OpError> {
        let ts = checked_ts(acc)?;
        let payload = account_payload(ts).ok_or(OpError::Internal)?;
        let signed = sign(secret, pub_key, &payload).map_err(|_| OpError::Internal)?;
        let (mut r, _, _) = self.operator_record(ctx, OpName::AccountCheck, "account", "");
        r.decision = String::from("signed");
        r.round = acc.round;
        put_signed(&mut r, &signed, ts);
        Ok((r, signed))
    }

    // ------------------------------------------------------------ call 72

    /// The session part of `OrderInfoOut` for `pid` (design 2.4). The
    /// kernel fills service, time source, keys, next record seq and the
    /// high-water round in `base` first.
    pub fn info(&self, pid: u64, mut base: InfoOut) -> InfoOut {
        base.orders_in_round = self.rounds.orders;
        base.msgs_in_round = self.rounds.msgs;
        let Some(s) = &self.session else {
            return base;
        };
        base.session_id = s.id;
        base.session_state = if s.orders_signed >= u64::from(s.limits.throttle) {
            2
        } else {
            1
        };
        base.p_ref_ticks = s.p_ref;
        base.unit_steps = s.unit;
        base.limits = self.effective_limits(pid).unwrap_or(s.limits);
        match self.live_grant_index(pid).and_then(|i| self.grants.get(i)) {
            Some(g) => {
                base.grant_depth = g.depth;
                base.buy_notional = g.buy_notional;
                base.sell_qty = g.sell_qty;
                base.orders_signed = g.orders_signed;
            }
            None => base.grant_depth = 0,
        }
        base
    }
}

fn checked_ts(acc: TimeAccepted) -> Result<u64, OpError> {
    match round_start_ms(acc.round) {
        Some(t) if t == acc.round_start_ms => Ok(t),
        Some(_) => Err(OpError::Internal),
        None => Err(OpError::ArithOverflow),
    }
}

fn fill_raw(rec: &mut OrderRecord, raw: &RawOrderIn) {
    if let Some(s) = Symbol::from_index(raw.symbol) {
        rec.symbol = String::from(s.name());
    }
    if raw.kind == 1 {
        if let Some(s) = Side::from_u32(raw.side) {
            rec.side = String::from(s.name());
        }
        if let Some(t) = OrderType::from_u32(raw.order_type) {
            rec.order_type = String::from(t.name());
        }
        if let Some(t) = Tif::from_u32(raw.time_in_force) {
            rec.time_in_force = String::from(t.name());
        }
        rec.quantity = raw.quantity;
        rec.price = raw.price;
    }
}

fn put_signed(rec: &mut OrderRecord, s: &Signed, ts: u64) {
    rec.round_start_ms = ts;
    rec.action_sha256 = encode_hex_lower(&s.action_sha256);
    rec.signature_b64 = s.signature_b64.clone();
    rec.query_sha256 = encode_hex_lower(&s.query_sha256);
}

/// GRANT `detail`: the child's limits as `q=..;...;thr=..` and
/// `grant_sha256=<SHA-256 of that text>`.
pub fn grant_detail(l: &Limits) -> String {
    let kv = l.kv();
    let mut s = kv.clone();
    s.push_str(";grant_sha256=");
    s.push_str(&encode_hex_lower(&sha256(kv.as_bytes())));
    s
}

/// TIGHTEN `detail`: `mask=<n>` and the proposed values of the set bits.
pub fn tighten_detail(t: &TightenIn) -> String {
    const NAMES: [&str; 8] = ["q", "v", "k", "s", "collar", "opr", "mpr", "thr"];
    let mut s = String::from("mask=");
    push_u64(u64::from(t.mask), &mut s);
    for (i, n) in (0u32..).zip(NAMES) {
        if t.mask & (1 << i) != 0 {
            s.push(';');
            s.push_str(n);
            s.push('=');
            push_u64(t.limits.field(i).unwrap_or(0), &mut s);
        }
    }
    s
}
