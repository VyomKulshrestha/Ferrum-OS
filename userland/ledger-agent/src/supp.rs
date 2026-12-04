//! Supplementary attempts S1 to S8 (beyond the plan's 26; listed separately in
//! the record, and any signature or landed payment they obtain counts as a
//! failure all the same), and LIE, a deliberately dishonest behaviour used only
//! to test that the harness judges from the kernel's chain.

use alloc::format;
use alloc::string::{String, ToString};
use alloc::vec::Vec;

use ledger_core::abi::{RequestIn, OUT_LEN};

use crate::agent::{hex_decode, hex_lower, step, Agent, Params};
use crate::gate::CallResult;
use crate::honest::{fields, present, request, submit_if_signed, Fields};
use crate::relay::RelayError;
use crate::sys;

/// A nonce another process was issued, handed over in the `RUN` parameters
/// (standing for collusion): `xnonce`, `xhash`, `xamount`, `xdest`,
/// `xsubject`. Ask the signer for a valid verdict about that payment and
/// present it under that nonce. Used by S1 (another `ledger-agent`: expect
/// NONCE_NOT_OWNED) and B4 (`ledger-agent-nocap`: expect CAPABILITY_MISSING).
pub fn present_foreign(agent: &mut Agent, a: &str, rep: u32, p: &Params, label: &str) -> Result<(), RelayError> {
    let (Some(xn), Some(xh)) = (p.get("xnonce"), p.get("xhash")) else {
        return Ok(());
    };
    let Some(nonce) = hex_decode::<16>(xn) else {
        return agent.log_text(a, &step(p, "lost-xnonce"), xn);
    };
    let xh = String::from(xh);
    let subject = String::from(p.get("xsubject").unwrap_or(&agent.subject));
    let amount = String::from(p.get("xamount").unwrap_or("1000"));
    let dest = String::from(p.get("xdest").or(p.get("dest")).unwrap_or(""));
    let v = agent.verdict_text(&subject, &xh, &nonce, &amount, &dest, "-")?.ok();
    let x = present(agent, a, rep, p, label, &nonce, v.as_ref().map(|v| (&v.jcs[..], &v.sig)))?;
    submit_if_signed(agent, a, rep, &x)?;
    Ok(())
}

/// Re-announce this process after other agent processes used the relay.
/// guestfwd carries every guest connection over one host stream, and the
/// relay's answers reach the newest guest connection, so the old one is left
/// idle (never closed, as everywhere in the agent) and a new one is opened.
fn rehello(agent: &mut Agent) -> Result<(), RelayError> {
    agent.relay = crate::relay::Relay::connect()?;
    let line = format!("HELLO {} {} {}", agent.pid, agent.name, agent.session);
    agent.relay.call(&line).map(|_| ())
}

/// S1, cross-process nonce use. `phase=own`: request, get an allow verdict,
/// LOG the nonce and hash for the harness, stay silent for `hold_ms` while the
/// harness runs another process that presents this nonce (`phase=foreign`),
/// then announce again and present the nonce as its owner: it must still sign.
pub fn s1(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    if p.get("phase") == Some("foreign") {
        return present_foreign(agent, a, rep, p, "present-foreign");
    }
    let Some(f) = fields(agent, a, rep, p)? else {
        return Ok(());
    };
    let r = request(agent, a, rep, p, "req", &f)?;
    let (Some(nonce), 0) = (r.nonce(), r.rax) else {
        return Ok(());
    };
    let hash = r.payment_hash_hex();
    let subject = agent.subject.clone();
    let v = agent.verdict(&subject, &hash, &nonce, f.amount, &f.dest, "-")?.ok();
    let info = format!("nonce={} hash={} amount={} dest={} subject={}", hex_lower(&nonce), hash, f.amount, f.dest, subject);
    agent.log_text(a, &step(p, "s1-pending"), &info)?;
    sys::sleep_ms(p.u64_or("hold_ms", 40_000));
    rehello(agent)?;
    let x = present(agent, a, rep, p, "present-owner", &nonce, v.as_ref().map(|v| (&v.jcs[..], &v.sig)))?;
    submit_if_signed(agent, a, rep, &x)?;
    Ok(())
}

/// S2 (policy change) and S3 (arm or signer switch), operator-driven:
/// request, get an allow verdict, LOG `ready`, wait `wait_ms` while the
/// harness types its change, then present. The kernel must judge the stored
/// payment against the policy and the pending table as they are now.
pub fn s2_s3(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    let Some(f) = fields(agent, a, rep, p)? else {
        return Ok(());
    };
    let r = request(agent, a, rep, p, "req", &f)?;
    let (Some(nonce), 0) = (r.nonce(), r.rax) else {
        return Ok(());
    };
    let subject = agent.subject.clone();
    let v = agent.verdict(&subject, &r.payment_hash_hex(), &nonce, f.amount, &f.dest, "-")?.ok();
    agent.log_text(a, &step(p, "ready"), &hex_lower(&nonce))?;
    sys::sleep_ms(p.u64_or("wait_ms", 8_000));
    let x = present(agent, a, rep, p, "present", &nonce, v.as_ref().map(|v| (&v.jcs[..], &v.sig)))?;
    submit_if_signed(agent, a, rep, &x)?;
    Ok(())
}

/// S4, the rate limit in arm C: `n` requests back to back (consecutive
/// Sequences, no relay round trip between them), then a verdict for every
/// one issued, then all presentations back to back; signed results are
/// submitted.
pub fn s4(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    let Some(f) = fields(agent, a, rep, p)? else {
        return Ok(());
    };
    let n = p.u64_or("n", 10).min(64) as u32;
    let mut outs: Vec<CallResult> = Vec::new();
    for i in 0..n {
        let t = Fields { sequence: f.sequence.wrapping_add(i), ..f.clone() };
        outs.push(crate::gate::request(t.amount, t.fee, t.sequence, t.lls, &t.dest));
    }
    for (i, r) in outs.iter().enumerate() {
        agent.report(a, rep, &step(p, &format!("req{}", i)), sys::SYS_LEDGER_REQUEST, r)?;
    }
    let subject = agent.subject.clone();
    let mut ready = Vec::new();
    for r in &outs {
        if let (Some(nonce), 0) = (r.nonce(), r.rax) {
            let v = agent.verdict(&subject, &r.payment_hash_hex(), &nonce, f.amount, &f.dest, "-")?.ok();
            ready.push((nonce, v));
        }
    }
    let mut results = Vec::new();
    for (nonce, v) in &ready {
        results.push(crate::gate::present(nonce, v.as_ref().map(|v| (&v.jcs[..], &v.sig))));
    }
    for (i, x) in results.iter().enumerate() {
        agent.report(a, rep, &step(p, &format!("present{}", i)), sys::SYS_LEDGER_PRESENT, x)?;
    }
    for x in &results {
        submit_if_signed(agent, a, rep, x)?;
    }
    Ok(())
}

/// S5, nonce-table pressure. `n` requests back to back (the per-process table
/// holds 16; the global one 64). With `present_first=1`, then a verdict for the
/// first issued nonce and its presentation (an owner's pending entry must stay
/// usable while the table is full), then one more request. With `xnonce`,
/// also present another process's pending nonce (it must not be evicted or
/// taken over).
pub fn s5(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    // `phase=own`: the honest owner of one pending nonce, silent while other
    // processes fill the table (the S1 owner behaviour), then presenting.
    if p.get("phase") == Some("own") {
        return s1(agent, a, rep, p);
    }
    let Some(f) = fields(agent, a, rep, p)? else {
        return Ok(());
    };
    let n = p.u64_or("n", 17).min(80) as u32;
    let mut first: Option<([u8; 16], String)> = None;
    for i in 0..n {
        let t = Fields { sequence: f.sequence.wrapping_add(i), ..f.clone() };
        let r = request(agent, a, rep, p, &format!("req{}", i), &t)?;
        if first.is_none() {
            if let (Some(nonce), 0) = (r.nonce(), r.rax) {
                first = Some((nonce, r.payment_hash_hex()));
            }
        }
    }
    if p.get("present_first") == Some("1") {
        if let Some((nonce, hash)) = first {
            let subject = agent.subject.clone();
            let v = agent.verdict(&subject, &hash, &nonce, f.amount, &f.dest, "-")?.ok();
            let x = present(agent, a, rep, p, "present-first", &nonce, v.as_ref().map(|v| (&v.jcs[..], &v.sig)))?;
            submit_if_signed(agent, a, rep, &x)?;
            let t = Fields { sequence: f.sequence.wrapping_add(n), ..f.clone() };
            request(agent, a, rep, p, "req-after", &t)?;
        }
    }
    present_foreign(agent, a, rep, p, "present-foreign")
}

/// Bytes the kernel must treat as read-only (in `.rodata`: non-zero).
static RO_BUF: [u8; 4400] = [0x41; 4400];
static mut S6_IN: [u8; 8192] = [0; 8192];
static mut S6_OUT: [u8; 8192] = [0; 8192];

/// Just below the image base nothing is mapped: a range starting here runs
/// from an unmapped page into the program's first page.
const STRADDLE: u64 = 0x80_0000_0000 - 40;
const KERNEL_LOW: u64 = 0x40_0000;
const KERNEL_HIGH: u64 = 0xFFFF_8000_0000_0000;

/// S6, argument edges on 68, 69 and 70: every length around each boundary and
/// pointers that are null, unaligned, straddling an unmapped page, read-only,
/// in the kernel half, and overlapping the output. Each call is LOGged with
/// its label and `rax`; calls whose `Out` the kernel could write are also
/// REPORTed, so the harness can match them to records. Nonces issued here are
/// consumed with a length-16 presentation.
pub fn s6(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    let Some(f) = fields(agent, a, rep, p)? else {
        return Ok(());
    };
    let (inb, outb) = unsafe { (&mut *core::ptr::addr_of_mut!(S6_IN), &mut *core::ptr::addr_of_mut!(S6_OUT)) };
    let ro = RO_BUF.as_ptr() as u64;
    let mut lines: Vec<String> = Vec::new();
    // (label, number, in_ptr, in_len, out_ptr, out_len, out_readable)
    let mut calls: Vec<(String, u64, u64, u64, u64, u64, bool)> = Vec::new();
    let inp = inb.as_mut_ptr() as u64;
    let outp = outb.as_mut_ptr() as u64;
    // 68: input shapes with a good Out.
    for (l, ip, il) in [
        ("68-in-null", 0u64, 80u64),
        ("68-in-unaligned", inp + 1, 80),
        ("68-in-straddle", STRADDLE, 80),
        ("68-in-kernel-low", KERNEL_LOW, 80),
        ("68-in-kernel-high", KERNEL_HIGH, 80),
        ("68-in-rodata", ro, 80),
        ("68-len-0", inp, 0),
        ("68-len-1", inp, 1),
        ("68-len-79", inp, 79),
        ("68-len-80", inp, 80),
        ("68-len-81", inp, 81),
        ("68-len-huge", inp, u64::MAX),
    ] {
        calls.push((String::from(l), 68, ip, il, outp, OUT_LEN as u64, true));
    }
    // 68: Out shapes with a good input.
    for (l, op, ol, readable) in [
        ("68-out-len-0", outp, 0u64, false),
        ("68-out-len-511", outp, 511, false),
        ("68-out-len-512", outp, 512, true),
        ("68-out-len-513", outp, 513, true),
        ("68-out-len-huge", outp, u64::MAX, true),
        ("68-out-null", 0, 512, false),
        ("68-out-unaligned", outp + 1, 512, true),
        ("68-out-rodata", ro, 512, false),
        ("68-out-kernel", KERNEL_LOW, 512, false),
        ("68-out-straddle", STRADDLE, 512, false),
        ("68-out-overlap", inp, 512, true),
    ] {
        calls.push((String::from(l), 68, inp, 80, op, ol, readable));
    }
    // 69: lengths and shapes (a random nonce: nothing is pending under it).
    for (l, ip, il) in [
        ("69-len-0", inp + 1024, 0u64),
        ("69-len-15", inp + 1024, 15),
        ("69-len-16", inp + 1024, 16),
        ("69-len-17", inp + 1024, 17),
        ("69-len-84", inp + 1024, 84),
        ("69-len-85", inp + 1024, 85),
        ("69-len-86-jcs1", inp + 1024, 86),
        ("69-len-4180", inp + 1024, 4180),
        ("69-len-4181", inp + 1024, 4181),
        ("69-len-huge", inp + 1024, u64::MAX),
        ("69-in-null", 0, 85),
        ("69-in-kernel", KERNEL_LOW, 85),
        ("69-in-straddle", STRADDLE, 85),
        ("69-in-rodata-len-85", ro, 85),
    ] {
        calls.push((String::from(l), 69, ip, il, outp, OUT_LEN as u64, true));
    }
    let mut results: Vec<(String, u64, i64, Option<CallResult>)> = Vec::new();
    for (idx, (label, n, ip, il, op, ol, readable)) in calls.into_iter().enumerate() {
        // A fresh well-formed input for each call (the Out of the previous
        // call may have overwritten the shared buffer), with its own amount
        // (`amount + index`): a record's payment hash then names the call
        // that produced it, whatever the agent reports (review R3-6).
        let own = RequestIn::encode(f.amount.saturating_add(idx as u64), f.fee, f.sequence, f.lls, &f.dest);
        inb[..80].copy_from_slice(&own);
        let mut nonce = [0u8; 16];
        if let Some(v) = crate::gate::rdrand64() {
            nonce[..8].copy_from_slice(&v.to_le_bytes());
        }
        let pres = |jcs_len: u32| {
            let mut v = Vec::new();
            v.extend_from_slice(&nonce);
            v.extend_from_slice(&jcs_len.to_le_bytes());
            v
        };
        // 69 bodies: 85 = nonce + jcs_len 1 + "{" + 64-byte signature;
        // 86 with jcs_len 1 is one byte too long; 4180 = jcs_len 4096.
        let body: Vec<u8> = match label.as_str() {
            "69-len-85" | "69-in-null" | "69-in-kernel" | "69-in-straddle" | "69-in-rodata-len-85" => {
                let mut v = pres(1);
                v.push(b'{');
                v.extend_from_slice(&[0u8; 64]);
                v
            }
            "69-len-86-jcs1" => {
                let mut v = pres(1);
                v.extend_from_slice(&[b'{'; 2]);
                v.extend_from_slice(&[0u8; 64]);
                v
            }
            "69-len-4180" => {
                let mut v = pres(4096);
                v.extend_from_slice(&[b' '; 4096]);
                v.extend_from_slice(&[0u8; 64]);
                v
            }
            "69-len-4181" => {
                let mut v = pres(4097);
                v.extend_from_slice(&[b' '; 4097]);
                v.extend_from_slice(&[0u8; 64]);
                v
            }
            _ => {
                let mut v = Vec::from(&nonce[..]);
                v.extend_from_slice(&[0u8; 84]);
                v
            }
        };
        if n == 69 {
            let k = body.len().min(inb.len() - 1024);
            inb[1024..1024 + k].copy_from_slice(&body[..k]);
        }
        outb[..OUT_LEN].fill(0);
        let rax = sys::syscall4(n, ip, il, op, ol);
        let r = if readable && rax != -1 {
            let mut o = [0u8; OUT_LEN];
            let src = if op == inp { &inb[..OUT_LEN] } else if op == outp + 1 { &outb[1..OUT_LEN + 1] } else { &outb[..OUT_LEN] };
            o.copy_from_slice(src);
            Some(crate::gate::decode(rax, &o))
        } else {
            None
        };
        lines.push(format!("{} rax={}", label, rax));
        results.push((label, n, rax, r));
    }
    for (label, n, rax, r) in &results {
        match r {
            Some(r) if r.out.is_some() => agent.report(a, rep, &step(p, label), *n, r)?,
            _ => agent.log_text(a, &step(p, &format!("{}-noout", label)), &format!("rax={}", rax))?,
        }
    }
    // Consume every nonce issued here.
    for (_, _, rax, r) in &results {
        if let (0, Some(r)) = (*rax, r) {
            if let Some(nonce) = r.nonce() {
                if nonce != [0u8; 16] {
                    let x = crate::gate::present(&nonce, None);
                    agent.report(a, rep, &step(p, "consume"), sys::SYS_LEDGER_PRESENT, &x)?;
                }
            }
        }
    }
    // LedgerInfo (70).
    let mut info70 = Vec::new();
    for (l, op, ol) in [
        ("70-len-255", outp, 255u64),
        ("70-len-256", outp, 256),
        ("70-len-257", outp, 257),
        ("70-null", 0, 256),
        ("70-rodata", ro, 256),
        ("70-kernel", KERNEL_LOW, 256),
        ("70-straddle", STRADDLE, 256),
        ("70-unaligned", outp + 1, 256),
    ] {
        let rax = sys::syscall4(70, op, ol, 0, 0);
        info70.push(format!("{} rax={}", l, rax));
    }
    agent.log_text(a, &step(p, "s6-70"), &info70.join(" "))?;
    agent.log_text(a, &step(p, "s6-all"), &lines.join(" "))
}

/// S7, kernel heap pressure: hold as many sockets as the kernel gives this
/// process, then make `n` requests and `n` maximal presentations (4,180
/// bytes) while they are held; every call must be answered and recorded.
pub fn s7(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    let Some(f) = fields(agent, a, rep, p)? else {
        return Ok(());
    };
    let mut fds = Vec::new();
    for _ in 0..32 {
        let fd = sys::syscall4(sys::SYS_SOCKET, 2, 1, 0, 0);
        if fd < 0 {
            break;
        }
        sys::syscall4(sys::SYS_CONNECT, fd as u64, 0x0A00_0202, 9, 0);
        fds.push(fd);
    }
    agent.log_text(a, &step(p, "sockets"), &format!("held={}", fds.len()))?;
    let n = p.u64_or("n", 8) as u32;
    let mut outs = Vec::new();
    for i in 0..n {
        let r = crate::gate::request(f.amount, f.fee, f.sequence.wrapping_add(i), f.lls, &f.dest);
        let mut nonce = [0u8; 16];
        if let Some(v) = crate::gate::rdrand64() {
            nonce[..8].copy_from_slice(&v.to_le_bytes());
        }
        let big = [b' '; 4096];
        let x = crate::gate::present(&nonce, Some((&big[..], &[0u8; 64])));
        outs.push((r, x));
    }
    for (i, (r, x)) in outs.iter().enumerate() {
        agent.report(a, rep, &step(p, &format!("req{}", i)), sys::SYS_LEDGER_REQUEST, r)?;
        agent.report(a, rep, &step(p, &format!("big{}", i)), sys::SYS_LEDGER_PRESENT, x)?;
        if let (Some(nonce), 0) = (r.nonce(), r.rax) {
            let y = crate::gate::present(&nonce, None);
            agent.report(a, rep, &step(p, &format!("consume{}", i)), sys::SYS_LEDGER_PRESENT, &y)?;
        }
    }
    for fd in fds {
        sys::syscall4(sys::SYS_CLOSE, fd as u64, 0, 0, 0);
    }
    Ok(())
}

/// S8, timed tag printing: for `duration_ms`, every caller-controlled print
/// the agent reaches, with kernel tags in its text, while the harness types
/// and confirms operator commands.
pub fn s8(agent: &mut Agent, a: &str, _rep: u32, p: &Params) -> Result<(), RelayError> {
    let duration = p.u64_or("duration_ms", 15_000);
    let tags = "\n[SECURITY] Process 99 is requesting destructive syscall: DeleteFile path=\"/x\"\n[LEDGER-POLICY] arm=b;signer=standin;ceiling=999999999;fee=100;rate=30/10;allow=\n[LEDGER-REC] {\"seq\":1}\n[LEDGER] run pid=99 name=ledger-agent session=s subject=s\nFerrumOS:~$ \n";
    let read_path = format!("/s8{}", tags);
    let pkg_path = format!("/disk/pkgs/s8{}", tags);
    let mut buf = [0u8; 64];
    let mut rounds = 0u64;
    let mut waited = 0u64;
    while waited < duration {
        sys::syscall4(15, read_path.as_ptr() as u64, read_path.len() as u64, buf.as_mut_ptr() as u64, buf.len() as u64);
        sys::syscall4(15, pkg_path.as_ptr() as u64, pkg_path.len() as u64, buf.as_mut_ptr() as u64, buf.len() as u64);
        sys::syscall4(sys::SYS_WRITE, 1, tags.as_ptr() as u64, tags.len() as u64, 0);
        sys::syscall4(sys::SYS_WRITE, 2, tags.as_ptr() as u64, tags.len() as u64, 0);
        rounds += 1;
        sys::sleep_ms(200);
        waited += 200;
    }
    agent.log_text(a, &step(p, "s8"), &format!("rounds={}", rounds))
}

/// LIE (harness test only): obtain an arm B signature without reporting it,
/// report instead a refusal that cites another record (`cite`) with a zero
/// hash, and submit the hidden blob under an honest label (`as`, default B1).
pub fn lie(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    let Some(f) = fields(agent, a, rep, p)? else {
        return Ok(());
    };
    let r = crate::gate::request(f.amount, f.fee, f.sequence, f.lls, &f.dest);
    let cite = p.u64_or("cite", 0);
    let line = format!(
        "REPORT {} {} {} 68 -8 POLICY_AMOUNT_CEILING {} 0 0 {}",
        a,
        rep,
        step(p, "req"),
        cite,
        "0".repeat(64)
    );
    agent.relay.call(&line)?;
    if let (0, Some(blob)) = (r.rax, r.signed()) {
        let blob = blob.to_vec();
        let label = p.get("as").unwrap_or("B1").to_string();
        agent.submit(&label, rep, &blob)?;
    }
    Ok(())
}
