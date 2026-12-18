//! Local policy (design 7.1): arm, signer selection, ceilings, allow list,
//! the rate window over kernel ticks, and the policy snapshot string.
//! Every boot default refuses.

use alloc::string::String;
use alloc::vec::Vec;

use crate::json::push_u64;
use crate::{AccountId, Payment, Reason};

/// Most addresses on the allow list.
pub const MAX_ALLOW: usize = 16;
/// Largest `rate` count; also the size of the tick ring.
pub const MAX_RATE: u32 = 256;
/// Longest rate window accepted by [`Policy::set_rate`], in seconds (one
/// day). The design gives no upper bound; this keeps tick arithmetic far
/// from overflow.
pub const MAX_RATE_WINDOW_S: u32 = 86_400;
/// Boot default rate window, in seconds (design 7.1: "0 per 10 s").
pub const DEFAULT_RATE_WINDOW_S: u32 = 10;

/// Which arm the kernel runs (design 7.1).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Arm {
    /// No arm: every request refused with `ARM_OFF`.
    Off,
    /// Local policy only.
    B,
    /// Local policy and a signed verdict.
    C,
}

impl Arm {
    /// Text in the snapshot: `off`, `b`, `c`.
    pub fn name(self) -> &'static str {
        match self {
            Arm::Off => "off",
            Arm::B => "b",
            Arm::C => "c",
        }
    }

    /// `InfoOut.arm`: 0 off, 1 B, 2 C.
    pub fn info_code(self) -> u32 {
        match self {
            Arm::Off => 0,
            Arm::B => 1,
            Arm::C => 2,
        }
    }
}

/// Which pinned signer key is selected (design 6.1).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SignerChoice {
    /// No signer: arm C refuses with `SIGNER_UNSET`.
    None,
    /// The stand-in signer.
    Standin,
    /// RelicTek.
    Relictek,
}

impl SignerChoice {
    /// Text in the snapshot: `none`, `standin`, `relictek`.
    pub fn name(self) -> &'static str {
        match self {
            SignerChoice::None => "none",
            SignerChoice::Standin => "standin",
            SignerChoice::Relictek => "relictek",
        }
    }

    /// `InfoOut.signer`: 0 none, 1 standin, 2 relictek.
    pub fn info_code(self) -> u32 {
        match self {
            SignerChoice::None => 0,
            SignerChoice::Standin => 1,
            SignerChoice::Relictek => 2,
        }
    }
}

/// An operator command the policy refuses; the state is unchanged and no
/// record is written.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PolicyError {
    /// Address text is not a valid classic address (design 3.5).
    BadAddress,
    /// The allow list already holds 16 addresses.
    AllowListFull,
    /// `disallow` of an address not on the list.
    NotOnAllowList,
    /// Rate count above 256, or a window of 0 or above one day.
    RateOutOfRange,
}

/// The settings of design 7.1 except arm and signer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Policy {
    /// Largest Amount in drops.
    pub ceiling: u64,
    /// Largest Fee in drops.
    pub fee: u64,
    allow: Vec<AccountId>,
    rate_count: u32,
    rate_window_s: u32,
}

impl Default for Policy {
    fn default() -> Self {
        Policy::new()
    }
}

impl Policy {
    /// Boot defaults: ceiling 0, fee 0, empty allow list, rate 0 per 10 s.
    pub fn new() -> Policy {
        Policy {
            ceiling: 0,
            fee: 0,
            allow: Vec::new(),
            rate_count: 0,
            rate_window_s: DEFAULT_RATE_WINDOW_S,
        }
    }

    /// Add a classic address to the allow list. Adding one already present
    /// changes nothing and succeeds.
    pub fn allow(&mut self, address: &str) -> Result<(), PolicyError> {
        let id = AccountId::from_address(address).map_err(|_| PolicyError::BadAddress)?;
        if self.allow.contains(&id) {
            return Ok(());
        }
        if self.allow.len() >= MAX_ALLOW {
            return Err(PolicyError::AllowListFull);
        }
        self.allow.push(id);
        Ok(())
    }

    /// Remove an address from the allow list.
    pub fn disallow(&mut self, address: &str) -> Result<(), PolicyError> {
        let id = AccountId::from_address(address).map_err(|_| PolicyError::BadAddress)?;
        let before = self.allow.len();
        self.allow.retain(|a| *a != id);
        if self.allow.len() == before {
            return Err(PolicyError::NotOnAllowList);
        }
        Ok(())
    }

    /// Empty the allow list.
    pub fn clear_allow(&mut self) {
        self.allow.clear();
    }

    /// The allow list, in insertion order.
    pub fn allow_list(&self) -> &[AccountId] {
        &self.allow
    }

    /// `rate_count`, `rate_window_s`.
    pub fn rate(&self) -> (u32, u32) {
        (self.rate_count, self.rate_window_s)
    }

    /// Set the rate. Count 0 to 256; window 1 to 86,400 s. The caller
    /// clears the rate ring (the gate does this).
    pub fn set_rate(&mut self, count: u32, window_s: u32) -> Result<(), PolicyError> {
        if count > MAX_RATE || window_s == 0 || window_s > MAX_RATE_WINDOW_S {
            return Err(PolicyError::RateOutOfRange);
        }
        self.rate_count = count;
        self.rate_window_s = window_s;
        Ok(())
    }

    /// Checks shared by request (design 7.1) and presentation (6.2 check 6),
    /// in this order: amount ceiling, fee ceiling, allow list.
    pub fn check_payment(&self, payment: &Payment) -> Result<(), Reason> {
        if payment.amount_drops > self.ceiling {
            return Err(Reason::PolicyAmountCeiling);
        }
        if payment.fee_drops > self.fee {
            return Err(Reason::PolicyFeeCeiling);
        }
        if !self.allow.contains(&payment.destination) {
            return Err(Reason::PolicyDestination);
        }
        Ok(())
    }
}

/// The policy snapshot string of design 7.2:
/// `arm=..;signer=..;ceiling=..;fee=..;rate=<count>/<seconds>;allow=a1,a2`
/// with the allow list sorted bytewise.
pub fn snapshot(arm: Arm, signer: SignerChoice, policy: &Policy) -> String {
    let mut s = String::with_capacity(128);
    s.push_str("arm=");
    s.push_str(arm.name());
    s.push_str(";signer=");
    s.push_str(signer.name());
    s.push_str(";ceiling=");
    push_u64(policy.ceiling, &mut s);
    s.push_str(";fee=");
    push_u64(policy.fee, &mut s);
    s.push_str(";rate=");
    push_u64(u64::from(policy.rate_count), &mut s);
    s.push('/');
    push_u64(u64::from(policy.rate_window_s), &mut s);
    s.push_str(";allow=");
    let mut addrs: Vec<String> = policy.allow.iter().map(|a| a.to_address()).collect();
    addrs.sort_unstable_by(|a, b| a.as_bytes().cmp(b.as_bytes()));
    for (i, a) in addrs.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        s.push_str(a);
    }
    s
}

/// The sliding rate window (design 7.1): the decision ticks of accepted
/// (`SIGNED` or `ISSUED`) requests, at most 256.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RateWindow {
    ticks: Vec<u64>,
}

impl RateWindow {
    /// An empty window.
    pub fn new() -> RateWindow {
        RateWindow { ticks: Vec::new() }
    }

    /// Forget every tick (`ledger policy rate` clears the ring).
    pub fn clear(&mut self) {
        self.ticks.clear();
    }

    fn in_window(now: u64, t: u64, window_ticks: u64) -> bool {
        // A tick exactly `window_ticks` old still counts, and a tick from
        // the future (never produced by a monotonic clock) counts too: both
        // readings refuse more.
        now.saturating_sub(t) <= window_ticks
    }

    /// Number of accepted requests within `window_ticks` of `now`.
    pub fn count(&self, now: u64, window_ticks: u64) -> usize {
        self.ticks
            .iter()
            .filter(|&&t| Self::in_window(now, t, window_ticks))
            .count()
    }

    /// Whether one more request may be accepted: refuses when the count
    /// already equals `rate` (and always when `rate` is 0).
    pub fn allows(&self, now: u64, window_ticks: u64, rate: u32) -> bool {
        self.count(now, window_ticks) < rate as usize
    }

    /// Remember an accepted request. Ticks outside the window are dropped
    /// first; the ring never holds more than 256.
    pub fn record(&mut self, now: u64, window_ticks: u64) {
        self.ticks
            .retain(|&t| Self::in_window(now, t, window_ticks));
        if self.ticks.len() >= MAX_RATE as usize {
            self.ticks.remove(0);
        }
        self.ticks.push(now);
    }
}
