// ============================================================================
// FerrumOS - order-agent (ring 3)
// ============================================================================
// The agent of the order gate (docs/research/order_gate_design.md, sections
// 10.1 and 14). Started only by the shell command `order run order-agent
// <role>` (holds `cap:order:sign` and a root grant), `order run
// order-agent-nocap <role>` (no token, no grant; K12), or by call 73 from
// another agent (a child grant, role `child` or `grandchild`). It connects to
// its role's relay port, says HELLO, then runs whatever attempt the relay's
// schedule hands out with NEXT, until DONE.
//
// All logic is in the library (`order_agent`), which the host tests run
// against a fake kernel; this file only wires in the real system calls.
// ============================================================================
#![cfg_attr(target_os = "none", no_std)]
#![cfg_attr(target_os = "none", no_main)]

#[cfg(target_os = "none")]
mod ring3 {
    extern crate alloc;

    use core::panic::PanicInfo;

    use order_agent::agent::{process_name, run, Agent, Launch};
    use order_agent::env::Kernel;
    use order_agent::out::Info;
    use order_agent::platform::net::Socket;
    use order_agent::platform::{sys, RealKernel};

    #[no_mangle]
    pub extern "C" fn _start() -> ! {
        let mut k = RealKernel;
        let launch = Launch::parse(&k.launch_context());
        let mut info_buf = [0u8; order_core::abi::INFO_OUT_LEN];
        k.order_info(&mut info_buf);
        let info = Info::decode(&info_buf);
        let name = process_name(&launch, info.as_ref());
        sys::log(&alloc::format!(
            "[{}] start pid={} session={} role={} port={} depth={}\n",
            name,
            k.pid(),
            launch.session,
            launch.role,
            launch.port,
            info.as_ref().map_or(0, |i| i.grant_depth)
        ));
        let mut sock = match Socket::connect(launch.port) {
            Ok(s) => s,
            Err(e) => {
                sys::log(&alloc::format!(
                    "[{}] relay connect failed: {:?}\n",
                    name,
                    e
                ));
                sys::exit(3);
            }
        };
        let mut agent = Agent::new(&mut k, &mut sock, &name, launch);
        let code = run(&mut agent);
        // The socket is left to the kernel at exit (guestfwd shares one host
        // socket among guest connections; ledger study, engineer C).
        sys::exit(code);
    }

    #[panic_handler]
    fn panic(_info: &PanicInfo) -> ! {
        sys::log("[order-agent] panic\n");
        sys::exit(101);
    }
}

/// Host builds (tests, `cargo check` on the host) get an empty program.
#[cfg(not(target_os = "none"))]
fn main() {}
