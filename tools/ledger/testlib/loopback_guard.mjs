// Preloaded (--import) into a harness process a test starts: every connection
// and name lookup that is not loopback is refused and named on stderr. A test of
// what refuses a start must not reach a live service when that refusal is gone,
// as it is under a mutation.
import dns from "node:dns";
import fs from "node:fs";
import net from "node:net";

const own = (h) => h === undefined || ["127.0.0.1", "localhost", "::1"].includes(h);
const note = (t) => fs.writeSync(2, `GUARD blocked ${t}\n`);
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...a) {
  const o = Array.isArray(a[0]) ? a[0][0] : a[0];
  if (o && typeof o === "object" && o.path && !o.port) return connect.apply(this, a); // a pipe
  const host = o && typeof o === "object" ? o.host ?? o.hostname : typeof a[1] === "string" ? a[1] : undefined;
  if (own(host)) return connect.apply(this, a);
  note(`${host}:${o?.port ?? o}`);
  process.nextTick(() => this.destroy(Object.assign(new Error("blocked by the test's guard"), { code: "ECONNREFUSED", syscall: "connect" })));
  return this;
};
for (const k of ["lookup", "resolve", "resolve4", "resolve6"]) {
  const real = dns[k];
  dns[k] = (h, ...rest) => {
    if (own(h)) return real(h, ...rest);
    note(`dns ${h}`);
    rest.at(-1)(Object.assign(new Error("blocked by the test's guard"), { code: "ENOTFOUND" }));
  };
}
