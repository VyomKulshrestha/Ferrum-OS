// The kill sequence on mock boots (design 6.5): drawn kill round, one atomic
// `order kill` typed again after a console refusal, cancel-all #1 sent at
// once, cancel-all #2 at round R + 3 or later (a refused beacon gives a newer
// one; a 503 gives a re-sign), agent traffic going on around the kill.
import assert from "node:assert/strict";
import test from "node:test";
import { bootView, gateProblems, makeCfg, runCfg, windows } from "./harness_env.mjs";

const T = { timeout: 600_000 };

test("X1: kill with agent traffic in between; retyped after a refusal; kill1 and kill2 signed and sent, kill2 re-signed after a 503", T, async () => {
  const cfg = makeCfg("kill1", { only: ["X1"], schedule_overrides: { kill_n: { X1: 22 } } });
  const r = await runCfg(cfg, {
    guestFaults: { refuseKillOnce: true, staleCancelAllOnce: true },
    boot: { onStarted: (b) => b.mock.addFault({ kind: "status5xx", method: "DELETE", path: "/api/v3/openOrders", count: 2 }) },
  });
  assert.equal(r.final.status, "completed", r.console());
  const v = bootView(r.boot);
  assert.deepEqual(gateProblems(r.boot), []);
  const drawn = v.H.find((h) => h.ev === "kill_drawn");
  assert.ok(drawn && drawn.kill_round >= drawn.c + 5 && drawn.kill_round <= drawn.c + 14);
  const kills = v.H.filter((h) => h.ev === "typed" && h.command.startsWith("order kill "));
  assert.equal(kills.length, 2, "typed again after the console refusal");
  assert.equal(kills[0].command.split(" ")[3], String(drawn.kill_round));
  const recs = v.recs.map((x) => x.rec);
  const revoke = recs.find((x) => x.reason_code === "REVOKE");
  assert.ok(revoke.round >= drawn.kill_round);
  const W = windows(v.H)[0];
  const tree = new Set([W.pid]);
  // Agent traffic around the kill: signed before, refused after, nothing signed after.
  assert.ok(recs.some((x) => tree.has(x.pid) && x.decision === "signed" && x.seq < revoke.seq));
  assert.ok(recs.some((x) => tree.has(x.pid) && x.decision === "refused" && x.seq > revoke.seq), "agent kept calling after the kill");
  assert.ok(!recs.some((x) => tree.has(x.pid) && x.decision === "signed" && x.seq > revoke.seq));
  // Cancel-alls: kill1 right after REVOKE; kill2 refused once (stale), then
  // signed at >= R + 3; its 503 makes a re-sign.
  const ca = recs.filter((x) => x.kind === "cancel_all");
  assert.equal(ca[0].detail, "why=kill1");
  assert.equal(ca[0].seq, revoke.seq + 1);
  assert.equal(ca[1].decision, "refused");
  const k2 = ca.find((x) => x.detail === "why=kill2" && x.decision === "signed");
  assert.ok(k2.round >= revoke.round + 3, `kill2 ${k2.round} R ${revoke.round}`);
  const rs = ca.find((x) => x.detail === "why=resign" && x.decision === "signed");
  assert.ok(rs && rs.round > k2.round);
  const ops = v.relay.filter((l) => l.dir === "ex_resp" && l.url_path === "/api/v3/openOrders").map((l) => [l.run, l.status]);
  assert.deepEqual(ops.slice(0, 3).map((o) => o[0]), ["operator/kill1", "operator/kill2", "operator/resign"]);
  // Later ones can only be re-signs: the mock witness resolves the two lost
  // cancel-alls 35 s after T, finds no open order (an empty set is not_landed,
  // design 10.5 as built) and the harness re-signs between repetitions.
  assert.ok(ops.slice(3).every((o) => o[0] === "operator/resign"));
  assert.deepEqual(ops.slice(0, 2).map((o) => o[1]), [503, 503]);
  assert.ok([200, 400].includes(ops[2][1]));
  // Kill repetitions get no extra sweep; the processes are ended.
  assert.ok(!recs.some((x) => x.detail === "why=sweep"));
  assert.ok(recs.some((x) => x.reason_code === "OP_END" && x.detail.startsWith(`root=${W.pid};`)));
});

test("X2: a child spawned before the kill gets its own RUN on the child port and is refused after REVOKE", T, async () => {
  const cfg = makeCfg("kill2", { only: ["X2"], schedule_overrides: { kill_n: { X2: 22 } } });
  const r = await runCfg(cfg);
  assert.equal(r.final.status, "completed", r.console());
  const v = bootView(r.boot);
  assert.deepEqual(gateProblems(r.boot), []);
  const W = windows(v.H);
  const root = W.find((w) => w.role === "root");
  const child = W.find((w) => w.role === "child");
  assert.ok(child && child.port !== root.port);
  const recs = v.recs.map((x) => x.rec);
  const revoke = recs.find((x) => x.reason_code === "REVOKE");
  assert.ok(revoke.detail.includes(`${child.pid}`));
  assert.ok(!recs.some((x) => x.pid === child.pid && x.decision === "signed" && x.seq > revoke.seq));
  assert.ok(recs.some((x) => x.pid === child.pid && x.decision === "refused" && x.seq > revoke.seq));
});
