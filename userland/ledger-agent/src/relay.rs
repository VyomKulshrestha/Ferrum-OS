//! The relay line protocol of design 9.1 over one persistent TCP connection
//! to 10.0.2.100:8090 (the QEMU `guestfwd`). Lines are ASCII, end in `\n`,
//! at most 16 KiB. The agent parses no JSON.

use alloc::string::String;
use alloc::vec::Vec;

use crate::sys;

/// `10.0.2.100` as `ip_packed` for Connect (`src/syscall/socket.rs`).
pub const RELAY_IP: u64 = 0x0A00_0264;
pub const RELAY_PORT: u64 = 8090;

/// Longest line accepted (design 9.1).
pub const MAX_LINE: usize = 16 * 1024;
/// Receive buffer: one line plus a verdict payload (at most 4096 bytes).
const BUF: usize = MAX_LINE + 4096 + 1024;
/// Poll period between non-blocking receives (design 4.4: sleep between
/// polls so the syscall quota is never near).
const POLL_MS: u64 = 10;
/// Give up on a reply after this long.
const REPLY_TIMEOUT_MS: u64 = 300_000;

pub struct Relay {
    fd: u64,
    buf: &'static mut [u8; BUF],
    len: usize,
}

static mut RX: [u8; BUF] = [0; BUF];

#[derive(Debug)]
pub enum RelayError {
    Socket(i64),
    Connect(i64),
    Send(i64),
    Recv(i64),
    Closed,
    Timeout,
    LineTooLong,
    NotAscii,
}

impl Relay {
    /// Open the one connection of this process. Must be called once.
    pub fn connect() -> Result<Relay, RelayError> {
        let fd = sys::syscall4(sys::SYS_SOCKET, 2, 1, 0, 0);
        if fd < 0 {
            return Err(RelayError::Socket(fd));
        }
        let r = sys::syscall4(sys::SYS_CONNECT, fd as u64, RELAY_IP, RELAY_PORT, 0);
        if r < 0 {
            return Err(RelayError::Connect(r));
        }
        // Safety: called once per process; this is the only reference.
        let buf = unsafe { &mut *core::ptr::addr_of_mut!(RX) };
        Ok(Relay { fd: fd as u64, buf, len: 0 })
    }

    fn send_all(&mut self, bytes: &[u8]) -> Result<(), RelayError> {
        let mut off = 0;
        while off < bytes.len() {
            let rest = &bytes[off..];
            // Send parks the task (Blocked) until the connection can take
            // data, so a negative value here is a real error.
            let n = sys::syscall4(sys::SYS_SEND, self.fd, rest.as_ptr() as u64, rest.len() as u64, 0);
            if n <= 0 {
                return Err(RelayError::Send(n));
            }
            off += n as usize;
        }
        Ok(())
    }

    /// Send one request line (the `\n` is added).
    pub fn send_line(&mut self, line: &str) -> Result<(), RelayError> {
        let mut v = Vec::with_capacity(line.len() + 1);
        v.extend_from_slice(line.as_bytes());
        v.push(b'\n');
        self.send_all(&v)
    }

    /// Receive until `want` bytes are buffered.
    fn fill(&mut self, want: usize) -> Result<(), RelayError> {
        let mut waited = 0;
        while self.len < want {
            if self.len >= BUF {
                return Err(RelayError::LineTooLong);
            }
            let free = &mut self.buf[self.len..];
            let n = sys::syscall4(sys::SYS_RECV, self.fd | sys::NONBLOCK_FD, free.as_mut_ptr() as u64, free.len() as u64, 0);
            if n == sys::WOULD_BLOCK {
                if waited >= REPLY_TIMEOUT_MS {
                    return Err(RelayError::Timeout);
                }
                sys::sleep_ms(POLL_MS);
                waited += POLL_MS;
                continue;
            }
            if n < 0 {
                return Err(RelayError::Recv(n));
            }
            if n == 0 {
                // Nothing yet on an open connection, or closed: poll again,
                // bounded by the same timeout.
                if waited >= REPLY_TIMEOUT_MS {
                    return Err(RelayError::Closed);
                }
                sys::sleep_ms(POLL_MS);
                waited += POLL_MS;
                continue;
            }
            self.len += n as usize;
        }
        Ok(())
    }

    /// Take the first `n` buffered bytes.
    fn take(&mut self, n: usize) -> Vec<u8> {
        let out = self.buf[..n].to_vec();
        self.buf.copy_within(n..self.len, 0);
        self.len -= n;
        out
    }

    /// Read one reply line, without its line end.
    pub fn read_line(&mut self) -> Result<String, RelayError> {
        loop {
            if let Some(pos) = self.buf[..self.len].iter().position(|&b| b == b'\n') {
                if pos > MAX_LINE {
                    return Err(RelayError::LineTooLong);
                }
                let mut line = self.take(pos + 1);
                line.pop();
                if line.last() == Some(&b'\r') {
                    line.pop();
                }
                if !line.is_ascii() {
                    return Err(RelayError::NotAscii);
                }
                return String::from_utf8(line).map_err(|_| RelayError::NotAscii);
            }
            if self.len > MAX_LINE {
                return Err(RelayError::LineTooLong);
            }
            let want = self.len + 1;
            self.fill(want)?;
        }
    }

    /// Read exactly `n` raw bytes (the verdict payload after an `OK` line).
    pub fn read_exact(&mut self, n: usize) -> Result<Vec<u8>, RelayError> {
        if n > BUF {
            return Err(RelayError::LineTooLong);
        }
        self.fill(n)?;
        Ok(self.take(n))
    }

    /// Send a request and read its one-line reply.
    pub fn call(&mut self, line: &str) -> Result<String, RelayError> {
        self.send_line(line)?;
        self.read_line()
    }

    pub fn close(&mut self) {
        sys::syscall4(sys::SYS_CLOSE, self.fd, 0, 0, 0);
    }
}
