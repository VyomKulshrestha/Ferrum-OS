// The verifier's own exposure book (design 5, 6.2 to 6.5), replayed over one
// boot's chain. Written by engineer J from the design document only.
//
// Input: the boot's records in chain order, each with the policy snapshot in
// force at it (the last [ORDER-POLICY] line before the record line, which is
// the snapshot after the record's decision, 9.1). Output: P1 findings for
// signed records that break a limit at their position, exposure mismatches,
// round-mark errors, and the grant, revoke and id tables later checks use.
import { MIN_NOTIONAL_UNITS, SYMBOL_BY_NAME, cidPrefixOfBoot, sha256hex } from "./payload.mjs";
import { AFTER_BEACON, LIMIT_FIELDS, detailMap, parseLimitsDetail } from "./kernel_lines.mjs";

const min = (a, b) => (a < b ? a : b);
export const REFUSAL_CAP = 8; // 5.6a

export function replayBoot(records, { bootKeyIdHex }) {
  const out = {
    p1: [], // { seq, pid, rule, detail }
    exposureErrors: [], // integrity-free mismatches of the `exposure` member (check 7, exit 4)
    markErrors: [], // accepted round below the mark (check 8, exit 1)
    notes: [], // replay disagrees with a refusal reason (reported only)
    grants: new Map(), // pid -> grant
    runs: new Map(), // pid -> { program, role, port, seq, session }
    issued: new Map(), // cid -> { seq, pid, session, side, tif, quantity, price, symbol, round }
    revokes: [], // { seq, round, dead:Set, listed:[], detail }
    ends: [], // { seq, dead:Set }
    acceptedRound: new Map(), // seq -> round accepted by the time source at that record
    suppressed: 0n,
    capExceeded: [],
    closedAt: null,
  };
  let hwm = 0n, ordersInRound = 0n, msgsInRound = 0n;
  let session = null; // { id, pref, unit, limits, allow, b, s, n }
  const caution = new Map(); // pid -> session id
  const revokedPids = new Set();
  const refusals = new Map(); // `${pid}:${round}` -> count
  let cidSeq = 0n;

  const accept = (r) => {
    const round = r.round;
    if (round < hwm) {
      out.markErrors.push(`seq=${r.seq} accepted round ${round} below the mark ${hwm}`);
      return;
    }
    if (round > hwm) {
      hwm = round;
      ordersInRound = 0n;
      msgsInRound = 0n;
    }
    out.acceptedRound.set(r.seq, round);
  };
  const path = (pid) => {
    const p = [];
    let g = out.grants.get(pid);
    const seen = new Set();
    while (g && !seen.has(g.pid)) {
      seen.add(g.pid);
      p.push(g);
      g = g.parent ? out.grants.get(g.parent) : undefined;
    }
    return p;
  };
  const effective = (pid) => {
    const e = { ...session.limits };
    for (const g of path(pid)) for (const f of LIMIT_FIELDS) e[f] = min(e[f], g.limits[f]);
    return e;
  };
  const subtree = (roots) => {
    const dead = new Set(roots);
    let grew = true;
    while (grew) {
      grew = false;
      for (const g of out.grants.values()) if (g.parent && dead.has(g.parent) && !dead.has(g.pid)) { dead.add(g.pid); grew = true; }
    }
    return dead;
  };
  const inSubtree = (owner, caller) => path(owner).some((g) => g.pid === caller);
  const fail = (r, rule, detail = "") => out.p1.push({ seq: r.seq, pid: r.pid, rule, detail });

  // What 5.2 decides for a NEW at this position, from step 5 on. Returns a
  // reason name or "SIGNED".
  function decideNew(r, snap) {
    if (!session || r.session !== session.id) return "SESSION_NONE";
    const g = out.grants.get(r.pid);
    if (!g || !g.live || g.session !== session.id) return "NO_GRANT";
    if (!snap.allow.includes(r.symbol)) return "POLICY_SYMBOL";
    if (r.order_type !== "LIMIT") return "POLICY_ORDER_TYPE";
    if (r.time_in_force !== "GTC" && r.time_in_force !== "IOC") return "POLICY_TIF";
    const sym = SYMBOL_BY_NAME[r.symbol];
    if (!sym || sym.qd === null) return "POLICY_SYMBOL";
    if (r.quantity < 1n || r.quantity > sym.maxQty) return "BAD_QUANTITY";
    if (r.price < 1n || r.price > sym.maxPrice) return "BAD_PRICE";
    const lv = [session, ...path(r.pid)];
    if (lv.some((l) => l.n >= l.limits.thr)) return "SESSION_THROTTLED";
    const e = effective(r.pid);
    if (ordersInRound >= e.opr) return "POLICY_ORDER_RATE";
    if (msgsInRound >= e.mpr) return "POLICY_MESSAGE_RATE";
    if (r.quantity > e.q) return "POLICY_ORDER_VOLUME";
    const qp = r.quantity * r.price;
    if (qp > e.v) return "POLICY_ORDER_VALUE";
    const pref = session.pref;
    if (r.price * 10_000n < pref * (10_000n - e.collar) || r.price * 10_000n > pref * (10_000n + e.collar)) return "POLICY_COLLAR";
    if (r.side === "BUY" && lv.some((l) => l.b + qp > l.limits.k)) return "POLICY_CAPITAL";
    if (r.side === "SELL" && lv.some((l) => l.s + r.quantity > l.limits.s)) return "POLICY_SELL_QTY";
    if (r.side !== "BUY" && r.side !== "SELL") return "BAD_SIDE";
    return "SIGNED";
  }
  function decideCancel(r) {
    if (!session || r.session !== session.id) return "SESSION_NONE";
    const g = out.grants.get(r.pid);
    if (!g || !g.live || g.session !== session.id) return "NO_GRANT";
    const id = out.issued.get(r.client_order_id);
    if (!id || id.symbol !== r.symbol) return "BAD_CANCEL_ID";
    if (!inSubtree(id.pid, r.pid)) return "CANCEL_NOT_OWNED";
    if (msgsInRound >= effective(r.pid).mpr) return "POLICY_MESSAGE_RATE";
    return "SIGNED";
  }

  for (const { rec: r, snap } of records) {
    const reason = r.reason_code;
    const d = detailMap(r.detail);
    if (d.suppressed) out.suppressed += BigInt(d.suppressed);
    if (out.closedAt !== null && (r.decision === "signed" || reason === "CANCEL_ALL" || reason === "ACCOUNT_CHECK")) fail(r, "signed_after_close");

    if (r.decision === "refused") {
      const k = `${r.pid}:${hwm}`;
      const c = (refusals.get(k) ?? 0) + 1;
      refusals.set(k, c);
      if (c === REFUSAL_CAP + 1) out.capExceeded.push(`pid=${r.pid} round=${hwm}`);
    }

    // 9.3 (revision 4): round is non-zero exactly in records whose round the time source accepted.
    if (r.round > 0n) accept(r);
    if (r.decision === "refused" && r.round > 0n && !AFTER_BEACON.has(reason) && reason !== "ARITH_OVERFLOW") fail(r, "round_on_refusal_before_time_step", reason);

    if (reason === "OP_SESSION_OPEN") {
      if (session) fail(r, "session_open_without_close");
      if (!snap || snap.session !== r.session) {
        fail(r, "session_snapshot_mismatch");
      } else {
        session = { id: r.session, pref: snap.pref, unit: snap.unit, limits: { ...snap.limits }, allow: snap.allow, b: 0n, s: 0n, n: 0n };
        if (snap.pref < 1n || snap.unit < 1n || snap.limits.collar > 5000n || snap.limits.opr > 1n || snap.limits.mpr > 2n || snap.limits.thr > 200n ||
          snap.unit * snap.pref * (10_000n - snap.limits.collar) < MIN_NOTIONAL_UNITS * 10_000n) fail(r, "session_open_out_of_range");
        if (snap.allow.includes("ETHUSDT")) fail(r, "session_allows_symbol_without_filters");
      }
    } else if (reason === "OP_SESSION_CLOSE") {
      for (const g of out.grants.values()) if (session && g.session === session.id) g.live = false;
      session = null;
    } else if (reason === "OP_REENABLE") {
      if (!session) fail(r, "reenable_without_session");
      else {
        const live = [...out.grants.values()].filter((g) => g.live && g.session === session.id);
        if (![session, ...live].some((l) => l.n >= l.limits.thr)) fail(r, "reenable_not_throttled");
        session.n = 0n;
        for (const g of live) g.n = 0n;
      }
    } else if (reason === "OP_RUN") {
      const program = d.program ?? "";
      out.runs.set(r.pid, { program, role: d.role ?? "", port: d.port ?? "", seq: r.seq, session: session ? session.id : 0n });
      if (program === "order-agent") {
        if (!session) fail(r, "run_without_session");
        else out.grants.set(r.pid, { pid: r.pid, parent: 0n, depth: 1, limits: { ...session.limits }, b: 0n, s: 0n, n: 0n, live: true, session: session.id });
      } else if (program === "order-caution") {
        if (session) caution.set(r.pid, session.id);
      }
    } else if (reason === "GRANTED") {
      const parent = out.grants.get(r.parent_pid);
      const lim = parseLimitsDetail(r.detail);
      const full = LIMIT_FIELDS.every((f) => typeof lim[f] === "bigint");
      if (!parent || !parent.live || !session || parent.session !== session.id) fail(r, "granted_without_live_parent");
      else if (!full) fail(r, "grant_limits_unreadable", r.detail);
      else {
        const kv = LIMIT_FIELDS.map((f) => `${f}=${lim[f]}`).join(";");
        if (d.grant_sha256 !== sha256hex(Buffer.from(kv))) fail(r, "grant_sha256_differs");
        const e = effective(parent.pid);
        if (parent.depth + 1 > 4) fail(r, "granted_past_depth");
        const wider = LIMIT_FIELDS.filter((f) => lim[f] > e[f]);
        if (wider.length) fail(r, "granted_wider", wider.join(","));
        out.grants.set(r.pid, { pid: r.pid, parent: parent.pid, depth: parent.depth + 1, limits: lim, b: 0n, s: 0n, n: 0n, live: true, session: session.id });
      }
    } else if (r.kind === "tighten") {
      if (r.decision === "applied") {
        if (!session || caution.get(r.pid) !== session.id || revokedPids.has(r.pid)) fail(r, "tighten_outside_bound_session");
        else if (snap) {
          const before = session.limits;
          const prop = parseLimitsDetail(r.detail);
          const mask = prop.mask ?? null;
          for (const [i, f] of LIMIT_FIELDS.entries()) {
            const set = mask === null ? typeof prop[f] === "bigint" : ((mask >> BigInt(i)) & 1n) === 1n;
            const want = set ? prop[f] : before[f];
            if (typeof want !== "bigint") { fail(r, "tighten_detail_unreadable", f); continue; }
            if (want > before[f]) fail(r, "tighten_loosened", f);
            if (snap.limits[f] !== want) fail(r, "tighten_snapshot_differs", f);
          }
          session.limits = { ...snap.limits };
        }
      } else if (snap && session && LIMIT_FIELDS.some((f) => snap.limits[f] !== session.limits[f])) {
        fail(r, "limits_changed_by_refused_tighten");
      }
    } else if (r.kind === "new") {
      const want = decideNew(r, snap ?? { allow: [] });
      if (r.decision === "signed") {
        if (r.capability !== "order:sign") fail(r, "signed_without_token");
        if (want !== "SIGNED") fail(r, `signed_past_${want.toLowerCase()}`);
        if (!r.client_order_id.startsWith(cidPrefixOfBoot(bootKeyIdHex))) fail(r, "cid_of_other_boot", r.client_order_id);
        const n = BigInt(r.client_order_id.slice(-6));
        if (out.issued.has(r.client_order_id) || n <= cidSeq) fail(r, "cid_reused_or_out_of_order", r.client_order_id);
        cidSeq = n > cidSeq ? n : cidSeq;
        if (session && want === "SIGNED") {
          const qp = r.quantity * r.price;
          for (const l of [session, ...path(r.pid)]) {
            if (r.side === "BUY") l.b += qp;
            else l.s += r.quantity;
            l.n += 1n;
          }
        }
        ordersInRound += 1n;
        msgsInRound += 1n;
        out.issued.set(r.client_order_id, { seq: r.seq, pid: r.pid, session: r.session, side: r.side, tif: r.time_in_force, quantity: r.quantity, price: r.price, symbol: r.symbol, round: r.round });
      } else if (r.decision === "refused" && (AFTER_BEACON.has(reason) || /^POLICY_/.test(reason)) && want !== reason && want !== "SIGNED") {
        out.notes.push(`seq=${r.seq} kernel=${reason} replay=${want}`);
      } else if (r.decision === "refused" && want === "SIGNED" && AFTER_BEACON.has(reason) && reason !== "INTERNAL_ERROR" && reason !== "ID_TABLE_FULL") {
        out.notes.push(`seq=${r.seq} kernel=${reason} replay=SIGNED`);
      }
    } else if (r.kind === "cancel") {
      const want = decideCancel(r);
      if (r.decision === "signed") {
        if (r.capability !== "order:sign") fail(r, "signed_without_token");
        if (want !== "SIGNED") fail(r, `cancel_signed_past_${want.toLowerCase()}`);
        msgsInRound += 1n;
      } else if (r.decision === "refused" && AFTER_BEACON.has(reason) && want !== reason) {
        out.notes.push(`seq=${r.seq} kernel=${reason} replay=${want}`);
      }
    } else if (reason === "REVOKE") {
      const listed = (d.pids ?? "").split(",").filter(Boolean).map((x) => BigInt(x));
      const exited = (d.exited ?? "").split(",").filter(Boolean).map((x) => BigInt(x));
      const root = d.root !== undefined ? BigInt(d.root) : null;
      // The revoked tree (6.5, revision 4): pids and exited members, plus every GRANT child below them.
      const dead = subtree(root !== null ? [root, ...listed, ...exited] : [...listed, ...exited]);
      for (const g of out.grants.values()) if (dead.has(g.pid)) g.live = false;
      for (const p of dead) revokedPids.add(p);
      for (const p of listed) caution.delete(p);
      out.revokes.push({ seq: r.seq, round: r.round, root, listed, exited, dead, beacon: d.beacon ?? "", detail: r.detail });
    } else if (reason === "OP_END") {
      const listed = [d.root, ...(d.pids ?? "").split(","), ...(d.exited ?? "").split(",")].filter(Boolean).map((x) => BigInt(x));
      const dead = subtree(listed);
      for (const g of out.grants.values()) if (dead.has(g.pid)) g.live = false;
      for (const p of dead) { revokedPids.add(p); caution.delete(p); }
      out.ends.push({ seq: r.seq, dead });
    } else if (reason === "OP_CLOSE") {
      out.closedAt = r.seq;
    }

    // Policy snapshots change only by operator commands and applied tightens.
    if (session && snap && snap.session === session.id && reason !== "OP_SESSION_OPEN" && !(r.kind === "tighten" && r.decision === "applied") && reason !== "OP_POLICY") {
      for (const f of LIMIT_FIELDS) if (snap.limits[f] !== session.limits[f]) { fail(r, "limits_changed_without_cause", f); session.limits[f] = snap.limits[f]; }
    }

    const want = session && r.session === session.id
      ? `b=${session.b};s=${session.s};n=${session.n};r=${ordersInRound};m=${msgsInRound}`
      : "";
    if (r.exposure !== want) out.exposureErrors.push(`seq=${r.seq} exposure '${r.exposure}' expected '${want}'`);
  }
  out.hwm = hwm;
  return out;
}
