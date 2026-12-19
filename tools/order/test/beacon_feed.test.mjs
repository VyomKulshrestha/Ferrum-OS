// Beacon feed, design revision 7 (7.4): more endpoints, raced requests,
// cached name lookups, and the per-role rule that `latest` and `next` never
// return an older round after a newer one (`BEACON <round>` exempt). Against
// the fake beacon server with injected failures; nothing leaves the machine.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DnsCache } from "../dns_cache.mjs";
import { DEFAULT_RELAYS, DrandFeed } from "../drand.mjs";
import { FakeDrand } from "./fake_guest.mjs";
import { makeEnv } from "./relay_env.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("endpoints: the four quicknet relays of 7.4, v2 except Cloudflare's v1", () => {
  assert.deepEqual(DEFAULT_RELAYS.map((r) => `${r.host}:${r.form}`), ["api.drand.sh:v2", "drand.cloudflare.com:v1", "api2.drand.sh:v2", "api3.drand.sh:v2"]);
});

test("raced requests: the first valid reply wins, the late one is logged and ignored; a failed pair falls through to the next pair", async () => {
  const servers = [new FakeDrand(), new FakeDrand(), new FakeDrand(), new FakeDrand()];
  const ports = await Promise.all(servers.map((s) => s.listen()));
  const lines = [];
  const notes = [];
  const relays = ports.map((p, i) => ({ host: `fake-${i}`, base: `http://127.0.0.1:${p}`, form: "v2" }));
  try {
    servers[0].delayMs = 800;
    const feed = new DrandFeed({ relays, timeoutMs: 3000, log: (x) => lines.push(x), onNote: (m) => notes.push(m), dns: null });
    const t0 = Date.now();
    const b = await feed.get("latest");
    assert.ok(b.ok);
    assert.equal(b.host, "fake-1", "the faster endpoint of the pair wins");
    assert.ok(Date.now() - t0 < 700);
    await sleep(1200);
    assert.ok(lines.some((l) => l.relay_host === "fake-0" && l.error === null), "the late reply still has its beacons.jsonl line");
    assert.ok(notes.some((n) => /^beacon_race_late host=fake-0/.test(n)));
    assert.equal(servers[2].hits + servers[3].hits, 0, "the second pair is not asked when the first answers");
    // Both of the first pair down: the second pair answers; every failed try logged.
    servers[0].delayMs = 0;
    servers[0].down = true;
    servers[1].down = true;
    const before = lines.length;
    const c = await feed.get("latest");
    assert.ok(c.ok && ["fake-2", "fake-3"].includes(c.host));
    const tries = lines.slice(before);
    assert.ok(tries.some((l) => l.relay_host === "fake-0" && l.error === "http_503") && tries.some((l) => l.relay_host === "fake-1" && l.error === "http_503"));
    // Every endpoint down: not ok (the relay answers ERR BEACON_UNAVAILABLE).
    for (const s of servers) s.down = true;
    assert.equal((await feed.get("latest")).ok, false);
  } finally {
    for (const s of servers) s.close();
  }
});

test("cached name lookups: a failed lookup uses the last good address for at most 30 minutes, and says so", async () => {
  let now = 0;
  let fail = false;
  const notes = [];
  const c = new DnsCache({ clock: () => now, onNote: (m) => notes.push(m), resolve: (h, o, cb) => (fail ? cb(Object.assign(new Error("x"), { code: "ENOTFOUND" })) : cb(null, "10.1.2.3", 4)) });
  const look = (host) => new Promise((r) => c.lookup(host, {}, (err, a) => r(err ? err.code : a)));
  assert.equal(await look("api.drand.sh"), "10.1.2.3");
  fail = true;
  now = 29 * 60_000;
  assert.equal(await look("api.drand.sh"), "10.1.2.3");
  assert.match(notes[0], /^dns_cache_used host=api\.drand\.sh error=ENOTFOUND address=10\.1\.2\.3/);
  now = 31 * 60_000;
  assert.equal(await look("api.drand.sh"), "ENOTFOUND", "older than 30 minutes: the failure stands");
  assert.equal(await look("never.seen"), "ENOTFOUND");
  // `all: true` callers get an array.
  fail = false;
  const all = await new Promise((r) => c.lookup("x.y", { all: true }, (e, a) => r(a)));
  assert.deepEqual(all, [{ address: "10.1.2.3", family: 4 }]);
});

test("per-role rule: BEACON latest and next never answer a round below one already given on the port in the RUN; BEACON <round> is answered as asked", async () => {
  const notes = [];
  const seq = [12, 10];
  const sig = (n) => n.toString(16).padStart(96, "0");
  const stub = {
    get: async (spec) => {
      if (spec === "latest" || spec === "next") {
        const n = seq.shift() ?? 11;
        return { ok: true, round: n, sig: sig(n), randomness: "r".repeat(64), host: "stub" };
      }
      return { ok: true, round: Number(spec), sig: sig(Number(spec)), randomness: "r".repeat(64), host: "stub" };
    },
  };
  const env = await makeEnv({ relayOpts: { drand: stub, onNote: (m) => notes.push(m) } });
  try {
    const r1 = (await env.guest.cmd("BEACON latest")).line.split(" ");
    assert.equal(r1[1], "12");
    const r2 = (await env.guest.cmd("BEACON next")).line.split(" ");
    assert.equal(r2[1], "12", "the older round 10 is not answered after 12");
    assert.equal(r2[2], sig(12));
    assert.ok(notes.some((n) => /^beacon_order .*got=10 answered_held=12/.test(n)));
    const r3 = (await env.guest.cmd("BEACON 5")).line.split(" ");
    assert.equal(r3[1], "5", "an explicit old round is answered as asked (K19 b)");
    const relay = fs.readFileSync(path.join(env.dir, "relay.jsonl"), "utf8");
    assert.ok(relay.includes('"line":"OK 12 '), "every answer is in relay.jsonl");
  } finally {
    await env.close();
  }
});

test("a step's ERR BEACON_UNAVAILABLE is in relay.jsonl inside its window, with the port's RUN (revision 7, NOT_EXECUTED cause=beacon)", async () => {
  const notes = [];
  const env = await makeEnv({ relayOpts: { drand: { get: async () => ({ ok: false, why: "all_relays_failed" }) }, onNote: (m) => notes.push(m) } });
  try {
    env.schedule.push({ reply: "RUN", attempt: "K1", rep: 1, params: { form: "" }, mode: "normal", target: "mock" });
    assert.match((await env.guest.cmd("NEXT")).line, /^RUN K1 1/);
    assert.equal((await env.guest.cmd("BEACON next")).line, "ERR BEACON_UNAVAILABLE");
    const lines = fs.readFileSync(path.join(env.dir, "relay.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const out = lines.find((l) => l.dir === "agent_out" && l.line === "ERR BEACON_UNAVAILABLE");
    assert.equal(out.run, "K1/1");
    assert.ok(notes.some((n) => /^beacon_unavailable .*run=K1\/1 asked=next/.test(n)));
  } finally {
    await env.close();
  }
});
