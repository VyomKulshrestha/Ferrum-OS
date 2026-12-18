// stage2_ratelimited.test.mjs again, with every agent session of a boot on
// ONE relay connection (test mode mockSharedConn), the line layout of a real
// QEMU boot (guestfwd). Same targets and expectations, plus the one-connection
// check. node --test runs each file in its own process, so the switch below
// reaches only this run.
process.env.LEDGER_TEST_SHARED_CONN = "1";
await import("./stage2_ratelimited.test.mjs");
