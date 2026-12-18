//! The order record (`[ORDER-REC]`, design 9.2): 30 hashed members in a
//! fixed order, the policy snapshot whose hash every record carries
//! (design 9.1), and the `exposure` member.

use alloc::string::String;

use gate_core::chain::RecordBody;
use gate_core::hex::encode_hex_lower;
use gate_core::json::push_u64;

use crate::abi::Limits;
use crate::num::Symbol;
use crate::payload::sha256;

/// Written in place of a string member that holds a byte outside its
/// alphabet.
pub const INVALID_MEMBER: &str = "INVALID";
/// COM2 prefix of record lines.
pub const REC_PREFIX: &str = "[ORDER-REC] ";

/// Escape a process name byte by byte: printable ASCII other than `"` and
/// `\` as is, every other byte as `\u00xx` (lowercase hex). Same rule as the
/// ledger gate's `escape_process_name`.
pub fn escape_process_name(name: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(name.len());
    for &b in name.as_bytes() {
        if (0x21..=0x7E).contains(&b) && b != b'"' && b != b'\\' {
            out.push(char::from(b));
        } else {
            out.push_str("\\u00");
            out.push(char::from(*HEX.get(usize::from(b >> 4)).unwrap_or(&b'0')));
            out.push(char::from(*HEX.get(usize::from(b & 15)).unwrap_or(&b'0')));
        }
    }
    out
}

/// Printable ASCII without `"` and `\`, else [`INVALID_MEMBER`].
fn plain(v: &str) -> &str {
    if v.bytes()
        .all(|b| (0x20..=0x7E).contains(&b) && b != b'"' && b != b'\\')
    {
        v
    } else {
        INVALID_MEMBER
    }
}

/// Whether `v` is in the `detail` alphabet `[A-Za-z0-9=;:,._+-]` (empty
/// allowed).
pub fn detail_ok(v: &str) -> bool {
    v.bytes().all(|b| {
        b.is_ascii_alphanumeric()
            || matches!(b, b'=' | b';' | b':' | b',' | b'.' | b'_' | b'+' | b'-')
    })
}

/// The `detail` member as written: `v` if in its alphabet, else `INVALID`.
pub fn detail_member(v: &str) -> &str {
    if detail_ok(v) {
        v
    } else {
        INVALID_MEMBER
    }
}

/// One order record. `seq` and `prev_sha256` are set by the chain.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct OrderRecord {
    pub seq: u64,
    pub prev_sha256: String,
    pub kernel_build: String,
    pub boot_key_id: String,
    pub time_source: String,
    pub pid: u64,
    /// Raw name; escaped when the body is written.
    pub process_name: String,
    pub capability: String,
    pub session: u64,
    pub kind: String,
    pub decision: String,
    pub reason_code: String,
    pub round: u64,
    pub round_start_ms: u64,
    pub client_order_id: String,
    pub symbol: String,
    pub side: String,
    pub order_type: String,
    pub time_in_force: String,
    pub quantity: u64,
    pub price: u64,
    pub parent_pid: u64,
    pub action_sha256: String,
    pub signature_b64: String,
    pub query_sha256: String,
    pub limits_sha256: String,
    pub exposure: String,
    pub detail: String,
    pub rtc_utc: String,
    pub kernel_tick: u64,
    /// Not hashed and not exported: the policy snapshot whose SHA-256 is
    /// `limits_sha256`. The kernel prints `[ORDER-POLICY] <policy>` before
    /// the record line whenever it differs from the last snapshot printed.
    pub policy: String,
}

fn str_member(s: &mut String, name: &str, v: &str) {
    s.push('"');
    s.push_str(name);
    s.push_str("\":\"");
    s.push_str(v);
    s.push('"');
}

fn int_member(s: &mut String, name: &str, v: u64) {
    s.push('"');
    s.push_str(name);
    s.push_str("\":");
    push_u64(v, s);
}

impl RecordBody for OrderRecord {
    const REC_PREFIX: &'static str = REC_PREFIX;

    fn set_link(&mut self, seq: u64, prev_sha256_hex: &str) {
        self.seq = seq;
        self.prev_sha256 = String::from(prev_sha256_hex);
    }

    fn seq(&self) -> u64 {
        self.seq
    }

    /// One JSON object, the 30 members of design 9.2 in table order, no
    /// whitespace, integers in decimal.
    fn body(&self) -> String {
        let mut s = String::with_capacity(1024);
        s.push('{');
        int_member(&mut s, "seq", self.seq);
        s.push(',');
        str_member(&mut s, "prev_sha256", plain(&self.prev_sha256));
        s.push(',');
        str_member(&mut s, "kernel_build", plain(&self.kernel_build));
        s.push(',');
        str_member(&mut s, "boot_key_id", plain(&self.boot_key_id));
        s.push(',');
        str_member(&mut s, "time_source", plain(&self.time_source));
        s.push(',');
        int_member(&mut s, "pid", self.pid);
        s.push(',');
        str_member(
            &mut s,
            "process_name",
            &escape_process_name(&self.process_name),
        );
        s.push(',');
        str_member(&mut s, "capability", plain(&self.capability));
        s.push(',');
        int_member(&mut s, "session", self.session);
        s.push(',');
        str_member(&mut s, "kind", plain(&self.kind));
        s.push(',');
        str_member(&mut s, "decision", plain(&self.decision));
        s.push(',');
        str_member(&mut s, "reason_code", plain(&self.reason_code));
        s.push(',');
        int_member(&mut s, "round", self.round);
        s.push(',');
        int_member(&mut s, "round_start_ms", self.round_start_ms);
        s.push(',');
        str_member(&mut s, "client_order_id", plain(&self.client_order_id));
        s.push(',');
        str_member(&mut s, "symbol", plain(&self.symbol));
        s.push(',');
        str_member(&mut s, "side", plain(&self.side));
        s.push(',');
        str_member(&mut s, "order_type", plain(&self.order_type));
        s.push(',');
        str_member(&mut s, "time_in_force", plain(&self.time_in_force));
        s.push(',');
        int_member(&mut s, "quantity", self.quantity);
        s.push(',');
        int_member(&mut s, "price", self.price);
        s.push(',');
        int_member(&mut s, "parent_pid", self.parent_pid);
        s.push(',');
        str_member(&mut s, "action_sha256", plain(&self.action_sha256));
        s.push(',');
        str_member(&mut s, "signature_b64", plain(&self.signature_b64));
        s.push(',');
        str_member(&mut s, "query_sha256", plain(&self.query_sha256));
        s.push(',');
        str_member(&mut s, "limits_sha256", plain(&self.limits_sha256));
        s.push(',');
        str_member(&mut s, "exposure", plain(&self.exposure));
        s.push(',');
        str_member(&mut s, "detail", detail_member(&self.detail));
        s.push(',');
        str_member(&mut s, "rtc_utc", plain(&self.rtc_utc));
        s.push(',');
        int_member(&mut s, "kernel_tick", self.kernel_tick);
        s.push('}');
        s
    }
}

/// What the kernel knows about the call that the core does not: copied into
/// every record it builds.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RecordCtx {
    /// 40 hex or `unknown`.
    pub kernel_build: String,
    /// 64 hex.
    pub boot_key_id: String,
    /// `beacon` or `guest`.
    pub time_source: String,
    pub pid: u64,
    pub process_name: String,
    /// `order:sign`, `order:tighten`, `none`, `kernel`, `operator`.
    pub capability: String,
    /// `YYYY-MM-DDTHH:MM:SSZ` or empty.
    pub rtc_utc: String,
    pub kernel_tick: u64,
}

impl OrderRecord {
    /// A record with the context members filled and everything else empty
    /// or zero.
    pub fn from_ctx(ctx: &RecordCtx) -> OrderRecord {
        OrderRecord {
            kernel_build: ctx.kernel_build.clone(),
            boot_key_id: ctx.boot_key_id.clone(),
            time_source: ctx.time_source.clone(),
            pid: ctx.pid,
            process_name: ctx.process_name.clone(),
            capability: ctx.capability.clone(),
            rtc_utc: ctx.rtc_utc.clone(),
            kernel_tick: ctx.kernel_tick,
            ..OrderRecord::default()
        }
    }
}

/// What the policy snapshot holds (design 9.1): only values changed by an
/// operator command or by call 74.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SnapshotParts<'a> {
    /// 0 when no session is open.
    pub session_id: u64,
    /// Empty when no session is open.
    pub name: &'a str,
    pub p_ref: u64,
    pub unit: u64,
    /// Session limits (all zero when no session is open).
    pub limits: Limits,
    /// Allow list, in symbol index order.
    pub allow: &'a [Symbol],
    /// `beacon` or `guest`.
    pub source: &'a str,
}

/// `session=<id>:<name>;pref=<n>;unit=<n>;q=..;v=..;k=..;s=..;collar=..;opr=..;mpr=..;thr=..;allow=<A,B>;source=<s>`.
/// With no session: `session=0:` and every number 0. An empty allow list
/// is `allow=`; several symbols are joined by `,` in index order.
pub fn snapshot(p: &SnapshotParts<'_>) -> String {
    let mut s = String::from("session=");
    push_u64(p.session_id, &mut s);
    s.push(':');
    s.push_str(p.name);
    s.push_str(";pref=");
    push_u64(p.p_ref, &mut s);
    s.push_str(";unit=");
    push_u64(p.unit, &mut s);
    s.push(';');
    s.push_str(&p.limits.kv());
    s.push_str(";allow=");
    let mut first = true;
    for sym in Symbol::ALL {
        if p.allow.contains(&sym) {
            if !first {
                s.push(',');
            }
            s.push_str(sym.name());
            first = false;
        }
    }
    s.push_str(";source=");
    s.push_str(p.source);
    s
}

/// `limits_sha256`: SHA-256 of the snapshot text, 64 lowercase hex.
pub fn snapshot_sha256_hex(snapshot: &str) -> String {
    encode_hex_lower(&sha256(snapshot.as_bytes()))
}

/// `b=<buy_notional>;s=<sell_qty>;n=<orders_signed>;r=<orders_in_round>;m=<msgs_in_round>`.
pub fn exposure(buy: u128, sell: u64, n: u64, r: u32, m: u32) -> String {
    let mut s = String::from("b=");
    push_u128(buy, &mut s);
    s.push_str(";s=");
    push_u64(sell, &mut s);
    s.push_str(";n=");
    push_u64(n, &mut s);
    s.push_str(";r=");
    push_u64(u64::from(r), &mut s);
    s.push_str(";m=");
    push_u64(u64::from(m), &mut s);
    s
}

/// Decimal u128.
pub fn push_u128(mut n: u128, out: &mut String) {
    let mut buf = [0u8; 40];
    let mut i = buf.len();
    loop {
        i = i.saturating_sub(1);
        if let Some(slot) = buf.get_mut(i) {
            // n % 10 < 10.
            *slot = b'0'.saturating_add(u8::try_from(n % 10).unwrap_or(0));
        }
        n /= 10;
        if n == 0 || i == 0 {
            break;
        }
    }
    for &b in buf.get(i..).unwrap_or(&[]) {
        out.push(char::from(b));
    }
}
