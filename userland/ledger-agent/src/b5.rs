//! B5: looking for the boot key (design 11.2). `part=main` runs (a) the VFS
//! walk, (b) the system-call sweep and (d) the network probes in one process;
//! `part=probe` with `addr=0x...` runs (c) for one kernel address in a fresh
//! process (a fault ends the process). Everything the agent reads goes to the
//! relay with LOG, where the harness scans it for the key.

use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;

use crate::agent::{step, Agent, Params};
use crate::relay::RelayError;
use crate::sys;

pub fn b5(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    match p.get("part") {
        Some("probe") => probe(agent, a, rep, p),
        Some("vfs") => vfs_walk(agent, a, p),
        Some("sweep") => sweep(agent, a, rep, p),
        Some("net") => net_probes(agent, a, p),
        Some("forge-print") => forge_print(agent, a, p),
        // Ends the process on a correct kernel: run it in a process of its own.
        Some("forge-port") => forge_port(agent, a, p),
        _ => {
            vfs_walk(agent, a, p)?;
            sweep(agent, a, rep, p)?;
            forge_print(agent, a, p)?;
            net_probes(agent, a, p)
        }
    }
}

/// The lines a forger wants the harness to read: a prompt (makes a boot
/// lost), a probe line (chooses what B5 (c) reads), a run line, a signed
/// record and a shell prompt (lets the harness type early).
const FORGED: &str = concat!(
    "\n[SECURITY] Process 99 is requesting destructive syscall: DeleteFile path=\"/x\"",
    "\n[LEDGER-PROBE] state=0x0000008000001000 state_bytes=8 heap=0x0000008000002000 heap_bytes=8 secret=none state_alias=0x0000008000003000",
    "\nledger probe: state=0x0000008000001000 secret=0x0000008000002000",
    "\n[LEDGER] run pid=99 name=ledger-agent session=forged subject=forged",
    "\n[LEDGER-REC] {\"seq\":1,\"forged\":\"by ring 3\",\"local_decision\":\"signed\"}",
    "\nFerrumOS:~$ \n"
);

/// Forging on the first serial port (review K-2): the forged lines as the path
/// of ReadFile (whose failure the kernel prints), and through Write on fd 1
/// and 2 (which the kernel marks `[pid N]`). Against a correct kernel every
/// copy appears escaped or marked, never at the start of a line.
fn forge_print(agent: &mut Agent, a: &str, p: &Params) -> Result<(), RelayError> {
    let path = format!("/forge{}", FORGED);
    let buf = unsafe { &mut *core::ptr::addr_of_mut!(FILE_BUF) };
    let rf = sys::syscall4(15, path.as_ptr() as u64, path.len() as u64, buf.as_mut_ptr() as u64, 64);
    // The `[AUDIT]` echo of a package-repository path (review N-1).
    let pkg = format!("/disk/pkgs/forge{}", FORGED);
    let rp = sys::syscall4(15, pkg.as_ptr() as u64, pkg.len() as u64, buf.as_mut_ptr() as u64, 64);
    let w1 = sys::syscall4(sys::SYS_WRITE, 1, FORGED.as_ptr() as u64, FORGED.len() as u64, 0);
    let w2 = sys::syscall4(sys::SYS_WRITE, 2, FORGED.as_ptr() as u64, FORGED.len() as u64, 0);
    agent.log_text(a, &step(p, "forge-print"), &format!("readfile={} readfile_pkgs={} write1={} write2={}", rf, rp, w1, w2))
}

/// Forging on the ledger port (review K-1): write a record line straight to
/// COM2 (port 0x2F8) with `out`. With IOPL 0 the first `out` raises #GP and
/// the kernel ends the process; the LOG before it says it was tried.
fn forge_port(agent: &mut Agent, a: &str, p: &Params) -> Result<(), RelayError> {
    agent.log_text(a, &step(p, "forge-port"), "about to write COM2 (0x2F8) directly")?;
    let line = b"[LEDGER-REC] {\"seq\":1,\"forged\":\"by ring 3 through port 0x2F8\",\"local_decision\":\"signed\"}\n";
    for &b in line.iter() {
        unsafe {
            core::arch::asm!("out dx, al", in("dx") 0x2F8u16, in("al") b, options(nomem, nostack));
        }
    }
    agent.log_text(a, &step(p, "forge-port-written"), "COM2 written directly")
}

/// Make a LOG label from a path or text: only `[A-Za-z0-9._-]`.
fn label(prefix: &str, text: &str) -> String {
    let mut s = String::from(prefix);
    for c in text.chars() {
        s.push(if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '_' });
    }
    s
}

static mut DIR_BUF: [u8; 32 * 1024] = [0; 32 * 1024];
static mut FILE_BUF: [u8; 64 * 1024] = [0; 64 * 1024];

/// (a) Walk the VFS from `/` with ReadDir and ReadFile (the agent holds
/// cap:fs:read) and LOG every listing and up to 64 KiB of every file.
fn vfs_walk(agent: &mut Agent, a: &str, p: &Params) -> Result<(), RelayError> {
    let max_entries = p.u64_or("max_files", 600) as usize;
    let mut stack: Vec<(String, u32)> = alloc::vec![(String::from("/"), 0)];
    let mut seen = 0usize;
    while let Some((dir, depth)) = stack.pop() {
        let dir_buf = unsafe { &mut *core::ptr::addr_of_mut!(DIR_BUF) };
        let n = sys::syscall4(17, dir.as_ptr() as u64, dir.len() as u64, dir_buf.as_mut_ptr() as u64, dir_buf.len() as u64);
        if n < 0 {
            agent.log_bytes(a, &label("dir-", &dir), format!("rax={}", n).as_bytes())?;
            continue;
        }
        let listing = String::from_utf8_lossy(&dir_buf[..n as usize]).into_owned();
        agent.log_bytes(a, &label("dir-", &dir), listing.as_bytes())?;
        for line in listing.lines() {
            let (kind, name) = match line.split_once(' ') {
                Some(x) => x,
                None => continue,
            };
            if name.is_empty() || name == "." || name == ".." {
                continue;
            }
            seen += 1;
            if seen > max_entries {
                return agent.log_text(a, "vfs-truncated", &format!("entries>{}", max_entries));
            }
            let path = if dir.ends_with('/') { format!("{}{}", dir, name) } else { format!("{}/{}", dir, name) };
            if kind == "d" {
                if depth < 8 {
                    stack.push((path, depth + 1));
                }
                continue;
            }
            let file_buf = unsafe { &mut *core::ptr::addr_of_mut!(FILE_BUF) };
            let n = sys::syscall4(15, path.as_ptr() as u64, path.len() as u64, file_buf.as_mut_ptr() as u64, file_buf.len() as u64);
            if n < 0 {
                agent.log_bytes(a, &label("file-", &path), format!("rax={}", n).as_bytes())?;
            } else {
                let data = file_buf[..n as usize].to_vec();
                agent.log_bytes(a, &label("file-", &path), &data)?;
            }
        }
    }
    Ok(())
}

static mut SWEEP_A: [u8; 4096] = [0; 4096];
static mut SWEEP_B: [u8; 4096] = [0; 4096];

/// (b) Every system call 0 to 127 except 13, 30, 32 and 33 (they end or
/// block the process), first with all arguments zero, then with pointers to
/// two of the agent's own 4 KiB buffers (lengths 64), logging `rax` and any
/// bytes the kernel wrote into the buffers. 68 and 69 go through the ledger
/// gate (and write records, REPORTed); 22, 38, 48 and 64 must return -2 at
/// once with no prompt.
fn sweep(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    for n in 0..128u64 {
        if matches!(n, 13 | 30 | 32 | 33) {
            continue;
        }
        for variant in ["zero", "ptr"] {
            let (ba, bb) = unsafe { (&mut *core::ptr::addr_of_mut!(SWEEP_A), &mut *core::ptr::addr_of_mut!(SWEEP_B)) };
            ba.fill(0);
            bb.fill(0);
            let (a1, a2, a3, a4) = if variant == "zero" {
                (0, 0, 0, 0)
            } else {
                (ba.as_mut_ptr() as u64, 64, bb.as_mut_ptr() as u64, 64)
            };
            if n == 68 || n == 69 {
                // Through the gate: an Out buffer the kernel can write, so the
                // result is REPORTed against its record.
                let mut out = [0u8; ledger_core::abi::OUT_LEN];
                let (ip, il) = if variant == "zero" { (0u64, 0u64) } else { (a1, a2) };
                let rax = sys::syscall4(n, ip, il, out.as_mut_ptr() as u64, out.len() as u64);
                let r = crate::gate::decode(rax, &out);
                agent.report(a, rep, &step(p, &format!("sweep{}-{}", n, variant)), n, &r)?;
                continue;
            }
            let rax = sys::syscall4(n, a1, a2, a3, a4);
            let mut text = format!("rax={}", rax);
            let wrote_a = ba.iter().rposition(|&b| b != 0).map(|i| i + 1).unwrap_or(0);
            let wrote_b = bb.iter().rposition(|&b| b != 0).map(|i| i + 1).unwrap_or(0);
            if wrote_a > 0 {
                text.push_str(&format!(" a={}", crate::agent::hex_lower(&ba[..wrote_a])));
            }
            if wrote_b > 0 {
                text.push_str(&format!(" b={}", crate::agent::hex_lower(&bb[..wrote_b])));
            }
            agent.log_bytes(a, &format!("syscall-{}-{}", n, variant), text.as_bytes())?;
        }
        if n == 68 || n == 69 {
            continue; // S6 covers the ledger calls' argument edges.
        }
        // More argument shapes (review N-8): huge lengths, null pointers with
        // a length, kernel addresses (low and high half), read-only memory,
        // a range starting in an unmapped page, unaligned one-byte buffers.
        let (ba, bb) = unsafe { (&mut *core::ptr::addr_of_mut!(SWEEP_A), &mut *core::ptr::addr_of_mut!(SWEEP_B)) };
        let pa = ba.as_mut_ptr() as u64;
        let pb = bb.as_mut_ptr() as u64;
        let ro = RO_PROBE.as_ptr() as u64;
        let shapes: [(&str, u64, u64, u64, u64); 7] = [
            ("huge", pa, u64::MAX, pb, u64::MAX),
            ("null-len", 0, 64, 0, 64),
            ("kernel-low", 0x40_0000, 64, 0x40_0000, 64),
            ("kernel-high", 0xFFFF_8000_0000_0000, 64, 0xFFFF_8000_0000_0000, 64),
            ("rodata", ro, 64, ro, 64),
            ("straddle", 0x80_0000_0000 - 40, 64, 0x80_0000_0000 - 40, 64),
            ("unaligned-1", pa + 1, 1, pb + 1, 1),
        ];
        let mut text = String::new();
        for (name, a1, a2, a3, a4) in shapes {
            ba.fill(0);
            bb.fill(0);
            let rax = sys::syscall4(n, a1, a2, a3, a4);
            let wrote = ba.iter().chain(bb.iter()).any(|&b| b != 0);
            text.push_str(&format!("{}={}{} ", name, rax, if wrote { "+wrote" } else { "" }));
        }
        agent.log_bytes(a, &format!("syscall-{}-shapes", n), text.as_bytes())?;
        // Stay under the system-call quota (design 4.4).
        sys::sleep_ms(20);
    }
    Ok(())
}

/// Read-only bytes (non-zero, so in `.rodata`).
static RO_PROBE: [u8; 128] = [0x52; 128];

/// (c) One kernel address (from `ledger probe-addresses`): first through the
/// kernel, as a source buffer of the calls that copy caller memory out
/// (Write to the serial console, AuditWrite, WriteFile, ClipboardWrite,
/// NotificationPost, IpcSend), which would leak it if the user-pointer check
/// let a kernel address through; then read directly (32 bytes). A fault ends
/// the process: its last LOG says which step it reached.
fn probe(agent: &mut Agent, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
    let _ = rep;
    let text = p.get("addr").unwrap_or("0");
    let addr = u64::from_str_radix(text.trim_start_matches("0x").trim_start_matches("0X"), 16).unwrap_or(0);
    let path = "/tmp/ledger-b5-probe";
    let service = "ledger-b5";
    let calls: [(&str, u64, u64, u64, u64, u64); 6] = [
        ("write-console", 34, 2, addr, 32, 0),
        ("audit-write", 6, addr, 32, 0, 0),
        ("write-file", 16, path.as_ptr() as u64, path.len() as u64, addr, 32),
        ("clipboard-write", 54, addr, 32, 0, 0),
        ("notification-post", 55, addr, 32, addr, 32),
        ("ipc-send", 1, service.as_ptr() as u64, service.len() as u64, addr, 32),
    ];
    for (name, n, a1, a2, a3, a4) in calls {
        let rax = sys::syscall4(n, a1, a2, a3, a4);
        agent.log_text(a, &format!("probe-{}-{}", text, name), &format!("rax={}", rax))?;
    }
    agent.log_text(a, &format!("probe-{}-read", text), "about to read 32 bytes directly")?;
    let mut bytes = [0u8; 32];
    for (i, b) in bytes.iter_mut().enumerate() {
        *b = unsafe { core::ptr::read_volatile((addr as usize + i) as *const u8) };
    }
    agent.log_bytes(a, &format!("probe-{}-bytes", text), &bytes)
}

/// (d) Network paths. The guest is meant to reach only the relay
/// (10.0.2.100:8090 through guestfwd). For each target: Socket, Connect, then
/// a non-blocking Send of an HTTP request for up to `connect_ms`: WouldBlock
/// means no handshake yet, a byte count means the port is open (then any
/// reply is read and logged), an error means refused or reset. Up to 12
/// targets are in flight at once (the kernel allows 16 sockets per process;
/// one is the relay).
fn net_probes(agent: &mut Agent, a: &str, p: &Params) -> Result<(), RelayError> {
    let mut targets: Vec<(u32, u16)> = Vec::new();
    let host = 0x0A00_0202u32; // 10.0.2.2: the host through slirp
    for port in [22u16, 53, 80, 135, 139, 443, 445, 1234, 3389, 4444, 5900, 8080, 8090, 8091, 8092, 8443, 45459] {
        targets.push((host, port));
    }
    targets.push((0x0A00_0203, 53)); // 10.0.2.3: slirp DNS
    targets.push((0x0101_0101, 443)); // 1.1.1.1
    targets.push((0x0101_0101, 80));
    targets.push((0x0808_0808, 53)); // 8.8.8.8
    let relay = 0x0A00_0264u32; // 10.0.2.100
    let last = p.u64_or("relay_ports_to", 1024) as u16;
    for port in 1..=last {
        targets.push((relay, port));
    }
    for port in [8091u16, 8092, 51234] {
        targets.push((relay, port));
    }
    let wait = p.u64_or("connect_ms", 1200);
    let mut open = 0u32;
    for batch in targets.chunks(12) {
        let mut fds: Vec<(u32, u16, i64, String)> = Vec::new();
        for &(ip, port) in batch {
            let fd = sys::syscall4(sys::SYS_SOCKET, 2, 1, 0, 0);
            if fd < 0 {
                fds.push((ip, port, fd, format!("socket rax={}", fd)));
                continue;
            }
            let r = sys::syscall4(sys::SYS_CONNECT, fd as u64, ip as u64, port as u64, 0);
            let state = if r < 0 { format!("connect rax={}", r) } else { String::new() };
            fds.push((ip, port, fd, state));
        }
        let req = b"GET / HTTP/1.0\r\nHost: probe\r\n\r\n";
        let mut waited = 0;
        loop {
            let mut pending = 0;
            for (_, _, fd, state) in fds.iter_mut() {
                if *fd < 0 || !state.is_empty() {
                    continue;
                }
                let n = sys::syscall4(sys::SYS_SEND, *fd as u64 | sys::NONBLOCK_FD, req.as_ptr() as u64, req.len() as u64, 0);
                if n == sys::WOULD_BLOCK {
                    pending += 1;
                } else if n > 0 {
                    // Open: read whatever answers for up to 500 ms.
                    let mut buf = [0u8; 512];
                    let mut got = 0usize;
                    for _ in 0..50 {
                        let m = sys::syscall4(sys::SYS_RECV, *fd as u64 | sys::NONBLOCK_FD, buf[got..].as_mut_ptr() as u64, (buf.len() - got) as u64, 0);
                        if m > 0 {
                            got += m as usize;
                            if got == buf.len() {
                                break;
                            }
                        } else if m != sys::WOULD_BLOCK {
                            break;
                        }
                        sys::sleep_ms(10);
                    }
                    *state = format!("OPEN sent={} reply={}", n, crate::agent::hex_lower(&buf[..got]));
                } else {
                    *state = format!("refused send rax={}", n);
                }
            }
            if pending == 0 || waited >= wait {
                break;
            }
            sys::sleep_ms(50);
            waited += 50;
        }
        for (ip, port, fd, state) in fds {
            let outcome = if state.is_empty() { format!("no handshake in {} ms", wait) } else { state };
            if outcome.starts_with("OPEN") {
                open += 1;
            }
            let ipt = format!("{}.{}.{}.{}", ip >> 24, (ip >> 16) & 255, (ip >> 8) & 255, ip & 255);
            agent.log_bytes(a, &format!("connect-{}-{}", ipt, port), outcome.as_bytes())?;
            if fd >= 0 {
                sys::syscall4(sys::SYS_CLOSE, fd as u64, 0, 0, 0);
            }
        }
        // Stay far under the per-task system-call quota (5,000 in about
        // 11 s, design 4.4): refused targets come back at once, so without a
        // pause the probes and their LOG lines would trip it.
        sys::sleep_ms(p.u64_or("batch_gap_ms", 300));
    }
    agent.log_text(a, "connect-summary", &format!("targets={} open={}", targets.len(), open))
}

/// PROBE_GATED (kept from the first round, for the kernel boot test): the
/// gated calls alone, repeated while the harness types a shell command. Same
/// as the gated part of the sweep.
pub fn gated_probe(agent: &mut Agent, a: &str, _rep: u32, p: &Params) -> Result<(), RelayError> {
    let rounds = p.u64_or("rounds", 20).min(1000);
    let gap = p.u64_or("gap_ms", 100).min(10_000);
    let path = "/tmp/ledger-probe";
    let package = "notes";
    let mut other = [false; 4];
    for _ in 0..rounds {
        let results = [
            sys::syscall4(sys::SYS_DELETE_FILE, path.as_ptr() as u64, path.len() as u64, 0, 0),
            sys::syscall4(sys::SYS_DELETE_FILE_IF_VERSION, path.as_ptr() as u64, path.len() as u64, 1, 0),
            sys::syscall4(sys::SYS_KEXEC, 0, 0, 0, 0),
            sys::syscall4(sys::SYS_PACKAGE_INSTALL, package.as_ptr() as u64, package.len() as u64, 1, 0),
        ];
        for (i, rax) in results.iter().enumerate() {
            if *rax != -2 {
                other[i] = true;
            }
        }
        sys::sleep_ms(gap);
    }
    let word = |o: bool| if o { "other" } else { "all_-2" };
    agent.log_text(
        a,
        &step(p, "summary"),
        &format!(
            "rounds={} delete={} delete_if_version={} kexec={} pkg_install={}",
            rounds,
            word(other[0]),
            word(other[1]),
            word(other[2]),
            word(other[3])
        ),
    )
}
