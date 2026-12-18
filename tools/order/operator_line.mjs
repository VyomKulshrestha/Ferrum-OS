// Host side of the operator line (design 9.4, revision 5): operator commands
// go to the kernel over a host-only serial port, COM4, instead of emulated
// keystrokes. QEMU: `-serial tcp:127.0.0.1:<port>,server=on,wait=off` as the
// fourth -serial option; only the harness connects to it.
//
// Kernel side, as 9.4 states it: the shell collects COM4 bytes into a line of
// at most 256 bytes; on "\n" it runs the line only if it starts with "order "
// and the shell session is root, else it prints
// `[ORDER] refused operator-line reason=<NOT_ORDER|NOT_ROOT|TOO_LONG|MALFORMED>` (MALFORMED: E's
// addition for a byte outside printable ASCII) and runs
// nothing; an accepted line is echoed once on COM1 as `[OPERATOR] <line>` and
// executed by the same path as a typed line.
//
// send(line) writes the line and waits for that echo (or the refusal) on COM1,
// both anchored at the start of a line. The echo replaces the keystroke echo
// check; the harness still compares the confirming record with the arguments.
// Nothing is retried: a missing echo is an error the harness turns into an
// outcome (command_unconfirmed).
import net from "node:net";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const MAX_LINE = 256; // bytes, "\n" included
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export class OperatorRefused extends Error {
  constructor(reason) {
    super(`operator line refused: ${reason}`);
    this.reason = reason;
  }
}

export class OperatorLine {
  // com1Size(): current length of the COM1 log; com1Since(from): its text
  // from that offset (latin1).
  constructor({ host = "127.0.0.1", port, com1Size, com1Since, echoTimeoutMs = 3000, log = () => {} }) {
    Object.assign(this, { host, port, com1Size, com1Since, echoTimeoutMs, log });
    this.sock = null;
    this.queue = Promise.resolve();
  }
  // QEMU listens from its start (server=on,wait=off); connect with retries.
  async connect(timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        this.sock = await new Promise((resolve, reject) => {
          const s = net.connect(this.port, this.host, () => resolve(s));
          s.once("error", reject);
        });
        this.sock.on("error", (e) => this.log(`OUTCOME operator_line_error ${e.code ?? e.message}`));
        this.sock.on("close", () => (this.closed = true));
        // Bytes the kernel might write back on COM4 are not used.
        this.sock.on("data", () => {});
        return;
      } catch (e) {
        if (Date.now() > deadline) throw new Error(`operator line: no connection to ${this.host}:${this.port} (${e.code ?? e.message})`);
        await sleep(200);
      }
    }
  }
  send(line) {
    const run = () => this.sendNow(line);
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }
  async sendNow(line) {
    if (!/^order [\x20-\x7e]+$/.test(line)) throw new Error("operator line: only printable `order ...` lines are sent");
    if (Buffer.byteLength(line) + 1 > MAX_LINE) throw new Error("operator line: longer than 256 bytes");
    if (!this.sock || this.closed) throw new Error("operator line: not connected");
    const from = this.com1Size();
    this.sock.write(line + "\n");
    const echo = new RegExp(`(?:^|\\n)\\[OPERATOR\\] ${esc(line)}\\r?\\n`);
    const refused = /(?:^|\n)\[ORDER\] refused operator-line reason=([A-Z_]+)\r?\n/;
    const deadline = Date.now() + this.echoTimeoutMs;
    for (;;) {
      const t = this.com1Since(from);
      if (echo.test(t)) return;
      const m = refused.exec(t);
      if (m) throw new OperatorRefused(m[1]);
      if (Date.now() > deadline) throw new Error(`operator line: no [OPERATOR] echo within ${this.echoTimeoutMs} ms`);
      await sleep(5);
    }
  }
  close() {
    this.sock?.destroy();
  }
}
