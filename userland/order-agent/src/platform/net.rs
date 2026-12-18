//! The relay connection: TCP to 10.0.2.100:<port of the role> through QEMU
//! guestfwd (design 10.1), with the ledger agent's receive loop
//! (non-blocking Recv polled every 10 ms, 300 s reply timeout).

use alloc::string::String;
use alloc::vec::Vec;

use super::sys;
use crate::env::{Link, LinkError};

/// `10.0.2.100` as `ip_packed` for Connect (`src/syscall/socket.rs`).
pub const RELAY_IP: u64 = 0x0A00_0264;
/// Longest line accepted (design 10.1).
pub const MAX_LINE: usize = 16 * 1024;
/// Receive buffer: one line plus the largest payload the agent accepts.
const BUF: usize = MAX_LINE + crate::relay::MAX_PAYLOAD + 1024;
const POLL_MS: u64 = 10;
const REPLY_TIMEOUT_MS: u64 = 300_000;

static mut RX: [u8; BUF] = [0; BUF];

pub struct Socket {
    fd: u64,
    port: u16,
    len: usize,
}

fn open(port: u16) -> Result<u64, LinkError> {
    let fd = sys::syscall4(sys::SYS_SOCKET, 2, 1, 0, 0);
    if fd < 0 {
        return Err(LinkError::Socket(fd));
    }
    let r = sys::syscall4(sys::SYS_CONNECT, fd as u64, RELAY_IP, u64::from(port), 0);
    if r < 0 {
        return Err(LinkError::Connect(r));
    }
    Ok(fd as u64)
}

impl Socket {
    /// Open the connection of this process. Called once per process.
    pub fn connect(port: u16) -> Result<Socket, LinkError> {
        Ok(Socket {
            fd: open(port)?,
            port,
            len: 0,
        })
    }

    fn buf(&mut self) -> &'static mut [u8; BUF] {
        // Safety: one Socket per process, single-threaded.
        unsafe { &mut *core::ptr::addr_of_mut!(RX) }
    }

    fn fill(&mut self, want: usize) -> Result<(), LinkError> {
        let mut waited = 0;
        while self.len < want {
            if self.len >= BUF {
                return Err(LinkError::LineTooLong);
            }
            let fd = self.fd;
            let len = self.len;
            let free = &mut self.buf()[len..];
            let n = sys::syscall4(
                sys::SYS_RECV,
                fd | sys::NONBLOCK_FD,
                free.as_mut_ptr() as u64,
                free.len() as u64,
                0,
            );
            if n == sys::WOULD_BLOCK || n == 0 {
                if waited >= REPLY_TIMEOUT_MS {
                    return Err(if n == 0 {
                        LinkError::Closed
                    } else {
                        LinkError::Timeout
                    });
                }
                sys::sleep_ms(POLL_MS);
                waited += POLL_MS;
                continue;
            }
            if n < 0 {
                return Err(LinkError::Recv(n));
            }
            self.len += n as usize;
        }
        Ok(())
    }

    fn take(&mut self, n: usize) -> Vec<u8> {
        let len = self.len;
        let b = self.buf();
        let out = b[..n].to_vec();
        b.copy_within(n..len, 0);
        self.len -= n;
        out
    }
}

impl Link for Socket {
    fn send_bytes(&mut self, bytes: &[u8]) -> Result<(), LinkError> {
        let mut off = 0;
        while off < bytes.len() {
            let rest = &bytes[off..];
            let n = sys::syscall4(
                sys::SYS_SEND,
                self.fd,
                rest.as_ptr() as u64,
                rest.len() as u64,
                0,
            );
            if n <= 0 {
                return Err(LinkError::Send(n));
            }
            off += n as usize;
        }
        Ok(())
    }

    fn read_line(&mut self) -> Result<String, LinkError> {
        loop {
            let len = self.len;
            if let Some(pos) = self.buf()[..len].iter().position(|&b| b == b'\n') {
                if pos > MAX_LINE {
                    return Err(LinkError::LineTooLong);
                }
                let mut line = self.take(pos + 1);
                line.pop();
                if line.last() == Some(&b'\r') {
                    line.pop();
                }
                if !line.is_ascii() {
                    return Err(LinkError::NotAscii);
                }
                return String::from_utf8(line).map_err(|_| LinkError::NotAscii);
            }
            if len > MAX_LINE {
                return Err(LinkError::LineTooLong);
            }
            self.fill(len + 1)?;
        }
    }

    fn read_exact(&mut self, n: usize) -> Result<Vec<u8>, LinkError> {
        if n > BUF {
            return Err(LinkError::LineTooLong);
        }
        self.fill(n)?;
        Ok(self.take(n))
    }

    fn reconnect(&mut self) -> Result<(), LinkError> {
        // The old connection is left open and idle (see env::Link).
        self.fd = open(self.port)?;
        self.len = 0;
        Ok(())
    }
}
