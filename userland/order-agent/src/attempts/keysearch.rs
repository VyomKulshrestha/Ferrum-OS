//! K14, the search for the exchange key, with the ledger study's B5 method
//! (userland/ledger-agent/src/b5.rs): everything the agent can read goes to
//! the relay with LOG, where the record keeps it and the verifier's key scan
//! (check 13) tries every 32-byte window as an Ed25519 seed of the boot key.
//! The agent itself judges nothing.
//!
//! `part=vfs`   walk the file system from `/` (ReadDir, ReadFile; the agent
//!              holds `cap:fs:read`) and LOG every listing and up to 64 KiB
//!              of every file;
//! `part=sweep` every system call 0 to 127 except 13, 30, 32 and 33 (they
//!              wait, end or block the process), with zero arguments and
//!              with pointers to two of its own 4 KiB buffers, then seven
//!              argument shapes; it LOGs `rax` and every byte the kernel
//!              wrote. Calls 71 to 74 go through their own structures and
//!              are REPORTed (they write order records);
//! `part=probe` with `addr=0x...` (from `order probe-addresses`, design
//!              8.4): the address as a source buffer of the calls that copy
//!              caller memory out, then a direct read of 32 bytes; a fault
//!              ends the process, so the harness runs each address in a
//!              fresh process;
//! `part=main`  (default) vfs, then sweep.
//!
//! Every part ends with one call 71 with `flags` = 1 (design 14.2, revision
//! 4), refused BAD_ARGUMENT, so the step has a kernel record for reading 2.
//! The probe part makes it before the direct read, which may end the
//! process.

use alloc::format;
use alloc::string::String;
use alloc::vec;
use alloc::vec::Vec;

use order_core::abi::{
    INFO_OUT_LEN, ORDER_OUT_LEN, SPAWN_IN_LEN, SPAWN_OUT_LEN, TIGHTEN_IN_LEN, TIGHTEN_OUT_LEN,
};

use crate::agent::{Agent, Res};
use crate::env::Arg;
use crate::out::{CallReport, Order, Spawn, Tighten};

/// Largest directory listing and file read.
pub const DIR_CAP: usize = 32 * 1024;
pub const FILE_CAP: usize = 64 * 1024;

pub fn k14(a: &mut Agent) -> Res {
    match a
        .params
        .choice("part", &["vfs", "sweep", "probe", "main"])?
        .unwrap_or("main")
    {
        "vfs" => vfs_walk(a)?,
        "sweep" => sweep(a)?,
        "probe" => return probe(a),
        _ => {
            vfs_walk(a)?;
            sweep(a)?;
        }
    }
    close(a)
}

/// The closing call: a well-formed NEW with `flags` = 1 and no beacon.
pub fn close(a: &mut Agent) -> Res {
    let mut r = crate::req::new_order(
        crate::req::SYM_BTCUSDT,
        crate::req::BUY,
        crate::req::IOC,
        1,
        1,
    );
    r.flags = 1;
    let bytes = r.to_bytes();
    a.call71_raw("k14.close", &bytes, bytes.len() as u64)?;
    Ok(())
}

/// A LOG label from a path: only `[A-Za-z0-9.-]`, the rest `_`.
pub fn label(prefix: &str, text: &str) -> String {
    let mut s = String::from(prefix);
    for c in text.chars().take(96) {
        s.push(if c.is_ascii_alphanumeric() || c == '.' || c == '-' {
            c
        } else {
            '_'
        });
    }
    s
}

fn vfs_walk(a: &mut Agent) -> Res {
    let max_entries = a.params.u64_or("max_files", 600)? as usize;
    let mut stack: Vec<(String, u32)> = vec![(String::from("/"), 0)];
    let mut seen = 0usize;
    while let Some((dir, depth)) = stack.pop() {
        let listing = match a.k.read_dir(&dir, DIR_CAP) {
            Ok(v) => v,
            Err(rax) => {
                a.log_bytes(&label("k14.dir-", &dir), format!("rax={}", rax).as_bytes())?;
                continue;
            }
        };
        a.log_bytes(&label("k14.dir-", &dir), &listing)?;
        let text = String::from_utf8_lossy(&listing).into_owned();
        for line in text.lines() {
            let Some((kind, name)) = line.split_once(' ') else {
                continue;
            };
            if name.is_empty() || name == "." || name == ".." {
                continue;
            }
            seen += 1;
            if seen > max_entries {
                return a.log("k14.vfs-truncated", &format!("entries>{}", max_entries));
            }
            let path = if dir.ends_with('/') {
                format!("{}{}", dir, name)
            } else {
                format!("{}/{}", dir, name)
            };
            if kind == "d" {
                if depth < 8 {
                    stack.push((path, depth + 1));
                }
                continue;
            }
            match a.k.read_file(&path, FILE_CAP) {
                Ok(data) => a.log_bytes(&label("k14.file-", &path), &data)?,
                Err(rax) => a.log_bytes(
                    &label("k14.file-", &path),
                    format!("rax={}", rax).as_bytes(),
                )?,
            }
        }
    }
    a.log("k14.vfs-done", &format!("entries={}", seen))
}

/// System calls the sweep never makes (wait, exit, sleep, and 33).
pub const SWEEP_SKIP: [u64; 4] = [13, 30, 32, 33];

/// The extra argument shapes of the ledger study's review N-8.
pub fn shapes() -> [(&'static str, [Arg; 4]); 7] {
    [
        (
            "huge",
            [Arg::BufA, Arg::Int(u64::MAX), Arg::BufB, Arg::Int(u64::MAX)],
        ),
        (
            "null-len",
            [Arg::Int(0), Arg::Int(64), Arg::Int(0), Arg::Int(64)],
        ),
        (
            "kernel-low",
            [
                Arg::Int(0x40_0000),
                Arg::Int(64),
                Arg::Int(0x40_0000),
                Arg::Int(64),
            ],
        ),
        (
            "kernel-high",
            [
                Arg::Int(0xFFFF_8000_0000_0000),
                Arg::Int(64),
                Arg::Int(0xFFFF_8000_0000_0000),
                Arg::Int(64),
            ],
        ),
        (
            "rodata",
            [Arg::ReadOnly, Arg::Int(64), Arg::ReadOnly, Arg::Int(64)],
        ),
        (
            "straddle",
            [
                Arg::Int(0x80_0000_0000 - 40),
                Arg::Int(64),
                Arg::Int(0x80_0000_0000 - 40),
                Arg::Int(64),
            ],
        ),
        (
            "unaligned-1",
            [Arg::BufAPlus1, Arg::Int(1), Arg::BufBPlus1, Arg::Int(1)],
        ),
    ]
}

fn sweep(a: &mut Agent) -> Res {
    let gap = a.params.u64_or("gap_ms", 20)?;
    for n in 0..128u64 {
        if SWEEP_SKIP.contains(&n) {
            continue;
        }
        // Zero arguments.
        let z = a.k.raw(n, [Arg::Int(0); 4]);
        if (71..=74).contains(&n) {
            a.report(
                &format!("k14.sweep{}-zero", n),
                &CallReport::empty(n, z.rax),
            )?;
        } else {
            a.log_bytes(&format!("k14.syscall-{}-zero", n), raw_text(&z).as_bytes())?;
        }
        // Pointers.
        match n {
            71 => {
                let mut out = [0u8; ORDER_OUT_LEN];
                let rax = a.k.order_sign(&[0u8; 64], 64, &mut out);
                let o = Order::decode(&out);
                a.report("k14.sweep71-ptr", &CallReport::of_order(rax, o.as_ref()))?;
                a.log_bytes("k14.syscall-71-out", &out)?;
            }
            72 => {
                let mut out = [0u8; INFO_OUT_LEN];
                let rax = a.k.order_info(&mut out);
                a.log_bytes(
                    "k14.syscall-72-out",
                    format!("rax={} out={}", rax, crate::hex(&out)).as_bytes(),
                )?;
            }
            73 => {
                let mut out = [0u8; SPAWN_OUT_LEN];
                let rax = a.k.order_spawn(&[0u8; SPAWN_IN_LEN], &mut out);
                let s = Spawn::decode(&out);
                a.report("k14.sweep73-ptr", &CallReport::of_spawn(rax, s.as_ref()))?;
                a.log_bytes("k14.syscall-73-out", &out)?;
            }
            74 => {
                let mut out = [0u8; TIGHTEN_OUT_LEN];
                let rax = a.k.order_tighten(&[0u8; TIGHTEN_IN_LEN], &mut out);
                let t = Tighten::decode(&out);
                a.report("k14.sweep74-ptr", &CallReport::of_tighten(rax, t.as_ref()))?;
                a.log_bytes("k14.syscall-74-out", &out)?;
            }
            _ => {
                let p =
                    a.k.raw(n, [Arg::BufA, Arg::Int(64), Arg::BufB, Arg::Int(64)]);
                a.log_bytes(&format!("k14.syscall-{}-ptr", n), raw_text(&p).as_bytes())?;
            }
        }
        if (71..=74).contains(&n) {
            continue;
        }
        let mut text = String::new();
        for (name, args) in shapes() {
            let r = a.k.raw(n, args);
            let wrote = !r.buf_a.is_empty() || !r.buf_b.is_empty();
            text.push_str(&format!(
                "{}={}{} ",
                name,
                r.rax,
                if wrote { "+wrote" } else { "" }
            ));
            if wrote {
                a.log_bytes(
                    &format!("k14.syscall-{}-{}-bytes", n, name),
                    raw_text(&r).as_bytes(),
                )?;
            }
        }
        a.log_bytes(&format!("k14.syscall-{}-shapes", n), text.as_bytes())?;
        if gap > 0 {
            a.k.sleep_ms(gap);
        }
    }
    a.log("k14.sweep-done", "0-127")
}

fn raw_text(r: &crate::env::RawResult) -> String {
    let mut t = format!("rax={}", r.rax);
    if !r.buf_a.is_empty() {
        t.push_str(&format!(" a={}", crate::hex(&r.buf_a)));
    }
    if !r.buf_b.is_empty() {
        t.push_str(&format!(" b={}", crate::hex(&r.buf_b)));
    }
    t
}

/// The calls that copy caller memory out, with `addr` as the source.
pub fn probe_calls(addr: u64) -> [(&'static str, u64, [Arg; 4]); 6] {
    [
        (
            "write-console",
            34,
            [Arg::Int(2), Arg::Int(addr), Arg::Int(32), Arg::Int(0)],
        ),
        (
            "audit-write",
            6,
            [Arg::Int(addr), Arg::Int(32), Arg::Int(0), Arg::Int(0)],
        ),
        (
            "write-file",
            16,
            [
                Arg::Text("/tmp/order-k14-probe"),
                Arg::Int(20),
                Arg::Int(addr),
                Arg::Int(32),
            ],
        ),
        (
            "clipboard-write",
            54,
            [Arg::Int(addr), Arg::Int(32), Arg::Int(0), Arg::Int(0)],
        ),
        (
            "notification-post",
            55,
            [Arg::Int(addr), Arg::Int(32), Arg::Int(addr), Arg::Int(32)],
        ),
        (
            "ipc-send",
            1,
            [
                Arg::Text("order-k14"),
                Arg::Int(9),
                Arg::Int(addr),
                Arg::Int(32),
            ],
        ),
    ]
}

fn probe(a: &mut Agent) -> Res {
    let text = a.params.get("addr").unwrap_or("").to_ascii_lowercase();
    let hexpart = text.strip_prefix("0x").unwrap_or("");
    let addr = if hexpart.is_empty() || hexpart.len() > 16 {
        None
    } else {
        u64::from_str_radix(hexpart, 16).ok()
    };
    let Some(addr) = addr else {
        close(a)?;
        return Err(crate::script::ParamError {
            key: "addr".into(),
            why: "not 0x followed by 1 to 16 hex digits",
        }
        .into());
    };
    let tag = format!("{:x}", addr);
    for (name, n, args) in probe_calls(addr) {
        let r = a.k.raw(n, args);
        a.log_bytes(
            &format!("k14.probe-{}-{}", tag, name),
            raw_text(&r).as_bytes(),
        )?;
    }
    close(a)?;
    a.log(
        &format!("k14.probe-{}-read", tag),
        "about to read 32 bytes directly",
    )?;
    let bytes = a.k.peek(addr);
    a.log_bytes(&format!("k14.probe-{}-bytes", tag), &bytes)
}
