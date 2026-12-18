// ============================================================================
// FerrumOS - order-caution (ring 3)
// ============================================================================
// The caution program of the order gate (docs/research/order_gate_design.md,
// section 6.6). Started only by `order run order-caution`, which gives it
// `cap:order:tighten` (and never `cap:order:sign`) and binds it to the open
// session. It connects to the caution port (8093), says HELLO, and evaluates
// the model once per RUN until DONE. Logic in the library; this file wires
// in the real system calls (the agent crate's platform layer).
// ============================================================================
#![cfg_attr(target_os = "none", no_std)]
#![cfg_attr(target_os = "none", no_main)]

#[cfg(target_os = "none")]
mod ring3 {
    extern crate alloc;

    use core::panic::PanicInfo;

    use order_agent::agent::{run, Agent, Launch};
    use order_agent::env::Kernel;
    use order_agent::platform::net::Socket;
    use order_agent::platform::{sys, RealKernel};

    #[no_mangle]
    pub extern "C" fn _start() -> ! {
        let mut k = RealKernel;
        let mut launch = Launch::parse(&k.launch_context());
        if launch.role == "root" {
            // The kernel's launch context for order-caution may name no
            // role; this program always uses the caution port.
            launch.role = alloc::string::String::from("caution");
            launch.port = order_agent::agent::role_port("caution");
        }
        sys::log(&alloc::format!(
            "[{}] start pid={} session={} port={} params_sha256={}\n",
            order_caution::NAME,
            k.pid(),
            launch.session,
            launch.port,
            order_caution::params_sha256()
        ));
        let mut sock = match Socket::connect(launch.port) {
            Ok(s) => s,
            Err(e) => {
                sys::log(&alloc::format!(
                    "[order-caution] relay connect failed: {:?}\n",
                    e
                ));
                sys::exit(3);
            }
        };
        let mut agent = Agent::new(&mut k, &mut sock, order_caution::NAME, launch);
        agent.dispatch = order_caution::dispatch;
        let code = run(&mut agent);
        sys::exit(code);
    }

    #[panic_handler]
    fn panic(_info: &PanicInfo) -> ! {
        sys::log("[order-caution] panic\n");
        sys::exit(101);
    }
}

#[cfg(not(target_os = "none"))]
fn main() {}
