// drand quicknet beacon feed for the order gate relay (design 7.4, 10.1).
// Node built-ins only. The relay may lie and the kernel verifies, so this
// module checks only the reply's form (round, 48-byte signature hex) and
// computes randomness = SHA-256(signature) itself (F57).
//
// Endpoints, checked by hand on 18 December 2026 (notes file): api.drand.sh,
// api2.drand.sh and api3.drand.sh answer the v2 path
// /v2/beacons/quicknet/rounds/<n|latest>; drand.cloudflare.com answers 404 on
// v2 and serves only the v1 path /<chain hash>/public/<n|latest>. A round not
// yet published gets 425 (api.drand.sh) or 404 (Cloudflare). Each relay is
// tried in order with its own 5 s budget; when all fail, get() returns
// { ok: false } and the relay answers ERR BEACON_UNAVAILABLE (the step is
// NOT_EXECUTED, design 10.3). Rounds already fetched are kept (a published
// round never changes), "latest" is never served from that cache.
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import { monoNow, sleep } from "./exchange_client.mjs";
import { sharedDnsCache } from "./dns_cache.mjs";

export const QUICKNET_CHAIN = "52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971";
export const GENESIS_S = 1_692_803_367;
export const PERIOD_S = 3;
export const roundStartMs = (r) => (GENESIS_S + (r - 1) * PERIOD_S) * 1000;
export const roundAt = (ms) => Math.floor((ms - GENESIS_S * 1000) / (PERIOD_S * 1000)) + 1;

// Revision 7 (7.4): every quicknet relay of this section; the amendment fixes
// the list. Requests are raced in groups along it.
export const DEFAULT_RELAYS = [
  { host: "api.drand.sh", base: "https://api.drand.sh", form: "v2" },
  { host: "drand.cloudflare.com", base: "https://drand.cloudflare.com", form: "v1" },
  { host: "api2.drand.sh", base: "https://api2.drand.sh", form: "v2" },
  { host: "api3.drand.sh", base: "https://api3.drand.sh", form: "v2" },
];

export function beaconPath(form, which) {
  return form === "v1" ? `/${QUICKNET_CHAIN}/public/${which}` : `/v2/beacons/quicknet/rounds/${which}`;
}

function get(url, timeoutMs, lookup) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const mod = u.protocol === "https:" ? https : http;
    const req = mod.get(u, { timeout: timeoutMs, ...(lookup ? { lookup } : {}) }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", () => resolve({ status: null, error: "reset" }));
    });
    req.on("timeout", () => {
      req.destroy();
      resolve({ status: null, error: "timeout" });
    });
    req.on("error", (e) => resolve({ status: null, error: String(e.code ?? e.message) }));
  });
}

export class DrandFeed {
  // log(line): beacons.jsonl writer {round, signature, randomness, relay_host, http_status}.
  // race: how many endpoints are asked at once (revision 7, 7.4; 1 = in turn).
  // dns: a DnsCache (cached name lookups), or null for the plain resolver.
  constructor({ relays = DEFAULT_RELAYS, timeoutMs = 5000, log = () => {}, clock = () => Date.now(), nextDelayMs = 500, notYetRetryMs = 250, race = 2, dns = sharedDnsCache, onNote = () => {} } = {}) {
    Object.assign(this, { relays, timeoutMs, log, clock, nextDelayMs, notYetRetryMs, race, dns, onNote });
    this.cache = new Map();
  }

  // spec: "latest", "next" or a round number (string or number).
  async get(spec) {
    let which = spec;
    if (spec === "next") {
      const target = roundAt(this.clock()) + 1;
      await sleep(roundStartMs(target) + this.nextDelayMs - this.clock());
      which = target;
    }
    if (which !== "latest") {
      which = Number(which);
      if (!Number.isSafeInteger(which) || which < 1) return { ok: false, why: "bad_round" };
      const c = this.cache.get(which);
      if (c) return { ...c, cached: true };
    }
    // Raced requests (revision 7, 7.4): endpoints are asked `race` at a time;
    // the first reply that passes the form check wins. Every try writes its
    // own beacons.jsonl line; a valid reply after the winner is logged there
    // too and ignored, and the losers stop retrying.
    const n = Math.max(1, this.race);
    for (let i = 0; i < this.relays.length; i += n) {
      const group = this.relays.slice(i, i + n);
      const token = { done: false };
      const r = await new Promise((resolve) => {
        let left = group.length;
        for (const relay of group) {
          this.fromRelay(relay, which, spec === "next", token).then((x) => {
            if (x.ok && !token.done) {
              token.done = true;
              resolve(x);
            } else if (x.ok) this.onNote(`beacon_race_late host=${relay.host} round=${x.round}`);
            if (--left === 0 && !token.done) resolve({ ok: false });
          });
        }
      });
      if (r.ok) {
        this.cache.set(r.round, r);
        if (this.cache.size > 4096) this.cache.delete(this.cache.keys().next().value);
        return r;
      }
    }
    return { ok: false, why: "all_relays_failed" };
  }

  async fromRelay(relay, which, waitForIt, token = { done: false }) {
    const deadline = this.clock() + this.timeoutMs;
    for (;;) {
      const left = deadline - this.clock();
      if (left <= 0 || token.done) return { ok: false, why: token.done ? "superseded" : "timeout" };
      const r = await get(relay.base + beaconPath(relay.form, which), left, this.dns?.lookup);
      const fail = (why) => {
        this.log({ round: which === "latest" ? null : which, signature: null, randomness: null, relay_host: relay.host, http_status: r.status, error: why });
        return { ok: false, why };
      };
      if (r.status === 200) {
        let j;
        try {
          j = JSON.parse(r.body);
        } catch {
          return fail("bad_json");
        }
        const sig = String(j.signature ?? "");
        if (!Number.isSafeInteger(j.round) || j.round < 1 || !/^[0-9a-f]{96}$/.test(sig)) return fail("bad_form");
        if (which !== "latest" && j.round !== which) return fail("wrong_round");
        const randomness = crypto.createHash("sha256").update(Buffer.from(sig, "hex")).digest("hex");
        if (j.randomness !== undefined && j.randomness !== randomness) return fail("randomness_mismatch");
        const out = { ok: true, round: j.round, sig, randomness, host: relay.host, t_host_ms: this.clock(), t_mono_ms: monoNow() };
        this.log({ round: j.round, signature: sig, randomness, relay_host: relay.host, http_status: 200, error: null });
        return out;
      }
      const notYet = r.status === 425 || (r.status === 404 && which !== "latest");
      if (waitForIt && notYet && !token.done && deadline - this.clock() > this.notYetRetryMs) {
        await sleep(this.notYetRetryMs);
        continue;
      }
      return fail(r.error ?? `http_${r.status}`);
    }
  }
}
