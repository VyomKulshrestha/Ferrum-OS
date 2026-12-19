// Cached name lookups (design revision 7, 7.4): the last good address of each
// host name is kept and used when a fresh lookup fails, for at most 30
// minutes, so a resolver outage on the hotspot (full4: 369 failed lookups,
// three drand pauses) costs no fetch. Use as the `lookup` option of
// http(s).request. Node built-ins only.
import dns from "node:dns";

export class DnsCache {
  // resolve(host, opts, cb): the real lookup (dns.lookup), a test seam.
  constructor({ maxAgeMs = 30 * 60_000, resolve = dns.lookup, onNote = () => {}, clock = () => Date.now() } = {}) {
    Object.assign(this, { maxAgeMs, resolve, onNote, clock });
    this.last = new Map(); // host -> { address, family, t }
    this.lookup = this.lookup.bind(this);
  }
  lookup(host, opts, cb) {
    if (typeof opts === "function") {
      cb = opts;
      opts = {};
    }
    this.resolve(host, { ...opts, all: false }, (err, address, family) => {
      if (!err && address) {
        this.last.set(host, { address, family, t: this.clock() });
        return opts.all ? cb(null, [{ address, family }]) : cb(null, address, family);
      }
      const c = this.last.get(host);
      if (c && this.clock() - c.t <= this.maxAgeMs) {
        this.onNote(`dns_cache_used host=${host} error=${err?.code ?? "none"} address=${c.address} age_s=${Math.round((this.clock() - c.t) / 1000)}`);
        return opts.all ? cb(null, [{ address: c.address, family: c.family }]) : cb(null, c.address, c.family);
      }
      cb(err ?? Object.assign(new Error("lookup failed"), { code: "ENOTFOUND" }));
    });
  }
}

// One cache per process, shared by the beacon feed and the exchange clients.
export const sharedDnsCache = new DnsCache();
