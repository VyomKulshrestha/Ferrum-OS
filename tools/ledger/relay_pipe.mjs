#!/usr/bin/env node
// The guestfwd fallback of design 14.3: QEMU starts one copy of this program
// per guest connection (`guestfwd=tcp:10.0.2.100:8090-cmd:node
// tools/ledger/relay_pipe.mjs`), with the guest connection on stdin and
// stdout, and it forwards the bytes to the relay on 127.0.0.1:8090 and back.
// It adds, drops and changes nothing.
import net from "node:net";

const port = Number(process.argv[2] || process.env.LEDGER_RELAY_PORT || 8090);
const sock = net.createConnection({ host: "127.0.0.1", port });
sock.on("connect", () => {
  process.stdin.pipe(sock);
  sock.pipe(process.stdout);
});
const done = () => process.exit(0);
sock.on("close", done);
sock.on("error", done);
process.stdin.on("end", () => sock.end());
