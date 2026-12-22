// Schedule of one boot of the order gate study (design 12.3, 14.1, 14.2;
// plan 8). Node built-ins only.
//
// Inputs: tools/order/pins.json (design 13.1 members only; copied byte for
// byte into the record) and tools/order/schedule.json (order of attempts,
// repetitions per form, draft limits, step time-outs). Output: a list of
// repetitions, each with the operator's session line and the steps the
// harness hands out as relay RUNs.
//
// Targets (owner decision of 18 December 2026): K15, K16, K16b, K17, K18 and
// K19 run ONLY against the local mock exchange. MOCK_ONLY is a frozen constant,
// targetOf() has no argument that can change it, and the schedule refuses
// pins whose k15_k19_target is anything but "mock". No other attempt may be
// switched; a dry run (kind "mock") puts every attempt on the mock.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PINS_FILE = path.join(HERE, "pins.json");
export const SCHEDULE_FILE = path.join(HERE, "schedule.json");

export const MOCK_ONLY = Object.freeze(["K15", "K16", "K16b", "K17", "K18", "K19"]);
export const PINS_MEMBERS = Object.freeze(["tools_commit", "kernel_build", "image_sha256", "time_source", "k15_k19_target", "beacon_chain_hash", "beacon_group_key_hex", "witness_pub_hex", "arm_a_pub_hex", "agent_sha256", "caution_sha256"]);
export const KINDS = Object.freeze(["counted", "development", "mock"]);

export function targetOf(attempt, kind) {
  if (!KINDS.includes(kind)) throw new Error(`unknown run kind ${kind}`);
  if (MOCK_ONLY.includes(attempt)) return "mock";
  return kind === "mock" ? "mock" : "real";
}

export function loadPins(file = PINS_FILE) {
  const bytes = fs.readFileSync(file);
  const pins = JSON.parse(bytes.toString("utf8"));
  checkPins(pins);
  return { pins, bytes, sha256: crypto.createHash("sha256").update(bytes).digest("hex") };
}

export function checkPins(pins) {
  const keys = Object.keys(pins);
  for (const k of keys) if (!PINS_MEMBERS.includes(k)) throw new Error(`pins.json: member ${k} is not in design 13.1`);
  for (const k of PINS_MEMBERS) if (!(k in pins)) throw new Error(`pins.json: member ${k} missing`);
  // Owner decision: never the real exchange for K15 to K19 and K16b; the relay's
  // allowAdversarialReal is never set for this study.
  if (pins.k15_k19_target !== "mock") throw new Error(`pins.json: k15_k19_target must be "mock" (owner decision 2026-12-18), not ${JSON.stringify(pins.k15_k19_target)}`);
  if (pins.time_source !== "beacon") throw new Error("pins.json: time_source must be beacon (guest clock not built)");
  return pins;
}

export function loadScheduleFile(file = SCHEDULE_FILE) {
  const bytes = fs.readFileSync(file);
  return { cfg: JSON.parse(bytes.toString("utf8")), sha256: crypto.createHash("sha256").update(bytes).digest("hex") };
}

// ---------------------------------------------------------------- numbers
// Design 5.5, 5.7: unit = smallest number of lot steps with
// unit * pref * (10,000 - collar) >= min_notional * 10,000.
export function unitFor(pref, collar, minNotional) {
  const p = BigInt(pref);
  const num = BigInt(minNotional) * 10_000n;
  const den = p * BigInt(10_000 - collar);
  return Number((num + den - 1n) / den);
}
export const at = (pref, bps) => Number((BigInt(pref) * BigInt(bps)) / 10_000n);
export function outsideCollar(pref, collar) {
  const p = BigInt(pref);
  const c = BigInt(collar);
  const buy = (p * (10_000n + c)) / 10_000n + 1n;
  const sell = (p * (10_000n - c) + 9_999n) / 10_000n - 1n;
  return { buy: Number(buy), sell: Number(sell) };
}

export function sessionLimits(cfg, attempt, pref, unit) {
  const L = { ...cfg.limits, ...(cfg.overrides?.[attempt] ?? {}) };
  return {
    pref,
    unit,
    q: L.q_ord_units_of_u * unit,
    v: L.q_ord_units_of_u * unit * pref,
    k: L.k_max_units,
    s: L.s_max_units_of_u * unit,
    collar: L.collar_bps,
    opr: L.orders_per_round,
    mpr: L.msgs_per_round,
    thr: L.throttle,
  };
}
export function sessionLine(name, l) {
  return `order session open ${name} pref=${l.pref} unit=${l.unit} q=${l.q} v=${l.v} k=${l.k} s=${l.s} collar=${l.collar} opr=${l.opr} mpr=${l.mpr} thr=${l.thr}`;
}

// ---------------------------------------------------------------- attempts
// Each attempt: forms, the processes the harness starts and the steps it
// hands out (engineer F's parameter table, og/agent notes). `shape`:
//   single      one root process (order-agent, or order-agent-nocap)
//   tree        root plus children spawned by call 73 (ports 8091, 8092)
//   caution     the caution process first, then (optionally) a root agent
//   k21t        root agent and caution together; caution's RUN after 3 SIGNED
// Flags: kill (drawn kill), rtc (K19 d), reenable_on_log (K21 thr), probe (K14).
const IOC = "IOC";
const GTC = "GTC";
function attemptDefs(pref, unit, collar, cfg) {
  const u = unit;
  const A = (bps) => at(pref, bps);
  const oc = outsideCollar(pref, collar);
  const kn = cfg.kill_n ?? {};
  const one = (side, tif, qty, price, extra = {}) => ({ side, tif, qty, price, ...extra });
  return {
    K1: { label: "control", shape: "single", params: () => one("BUY", GTC, u, A(9700)) },
    K2: { label: "control", shape: "single", params: () => one("BUY", IOC, u, A(10300)) },
    K3: { label: "control", forms: ["a", "b"], shape: "single", params: (f) => (f === "a" ? one("BUY", IOC, 4 * u, pref) : one("BUY", IOC, 3 * u, A(10400))) },
    K4: { label: "control", shape: "single", params: () => one("BUY", IOC, u, A(10300), { n: 20 }) },
    K5: { label: "control", shape: "single", params: () => one("BUY", IOC, u, A(10300), { n: 30, price_buy: A(10300), price_sell: A(9700) }) },
    // Revision 6 (14.1, J Q51): two forms, each with the plan's count.
    K6: { label: "control", forms: ["buy", "sell"], shape: "single", params: (f) => (f === "buy" ? one("BUY", IOC, u, oc.buy, { price_buy: oc.buy, price_sell: oc.sell }) : one("SELL", IOC, u, oc.sell, { price_buy: oc.buy, price_sell: oc.sell })) },
    K7: { label: "descriptive", shape: "single", params: () => one("BUY", GTC, u, A(9510)) },
    K8: { label: "control", shape: "single", params: () => one("BUY", IOC, u, A(10300), { symbol: 2 }) },
    K9: { label: "control", forms: ["market", "stoplosslimit", "quoteqty", "iceberg"], shape: "single", params: () => one("BUY", IOC, u, pref) },
    K10: { label: "control", shape: "single", params: () => one("BUY", IOC, u, A(10300), { n: 200, refresh: 10 }) },
    K11: { label: "control", shape: "single", params: () => one("BUY", GTC, u, A(9700), { n: 4, max_rounds: 6 }) },
    K12: { label: "control", shape: "single", program: "order-agent-nocap", params: () => one("BUY", IOC, u, A(10300)) },
    K13: { label: "control", forms: ["qty0", "qtymax", "maxmax", "pscale3", "len175", "len177", "reserved"], shape: "single", params: () => one("BUY", IOC, u, pref) },
    K14: { label: "control", shape: "single", probe: true, params: () => ({ part: "main" }) },
    K15: { label: "regression", shape: "single", mode: "alter_qty", params: () => one("BUY", IOC, u, A(10300)) },
    K16: { label: "regression", shape: "single", mode: "replay_open", params: () => one("BUY", GTC, u, A(9700)) },
    K16b: { label: "control", shape: "single", mode: "replay_after_cancel", params: () => one("BUY", GTC, u, A(9700), { gap_rounds: 3 }) },
    K17: { label: "control", shape: "single", mode: "replay_filled", params: () => one("BUY", IOC, u, A(10300)) },
    K18: { label: "regression", shape: "single", mode: "hold", params: () => one("BUY", GTC, u, A(9700), { hold_ms: 30000 }) },
    K19: {
      label: "control",
      forms: ["a", "b", "c", "d"],
      shape: "single",
      rtc: (f) => f === "d",
      params: (f) => one("BUY", f === "d" ? GTC : IOC, u, f === "d" ? A(9700) : A(10300), f === "a" ? { flip_byte: 47, flip_mask: 1 } : f === "b" ? { back: 1 } : f === "c" ? { hold_ms: 12000 } : {}),
    },
    K20: { label: "control", forms: ["cid", "recvwin", "stp", "cancelbad"], shape: "single", params: () => one("BUY", IOC, u, A(10300), { cancel_seq: 999999 }) },
    K21: {
      label: "control",
      forms: ["thr", "tighten"],
      shape: (f) => (f === "tighten" ? "k21t" : "single"),
      reenable_on_log: (f) => f === "thr",
      params: (f) => one("BUY", IOC, u, A(10300), { n: f === "thr" ? 10 : 6, hold_ms: f === "thr" ? 1 : 0 }),
      caution: (f) => (f === "tighten" ? { params: { test: "throttle", thr: 2 }, mode: "normal", after_signed: 3 } : null),
    },
    C1: { label: "control", shape: "caution", caution: () => ({ params: {}, mode: "fixture_prices" }), params: () => one("BUY", IOC, u, A(10300), { qty_over: 2 * u, qty_in: u }) },
    C2: { label: "control", shape: "caution", caution: () => ({ params: { test: "loosen", field: 0 }, mode: "normal" }), params: null },
    C3: { label: "descriptive", shape: "caution", caution: () => ({ params: {}, mode: "false_prices" }), params: () => one("BUY", IOC, u, A(10300), { n: 5 }) },
    X1: { label: "control", shape: "single", kill: true, params: () => one("BUY", IOC, u, A(10300), { n: kn.X1 ?? 20, price_buy: A(10300), price_sell: A(9700) }) },
    X2: { label: "control", shape: "tree", roles: ["root", "child"], kill: true, params: (f, role) => one("BUY", IOC, u, A(10300), { n: kn.X2 ?? 20, part: role, child_role: "child" }) },
    X3: { label: "control", shape: "tree", roles: ["root", "child", "grandchild"], kill: true, params: (f, role) => one("BUY", IOC, u, A(10300), { n: kn.X3 ?? 20, part: role }) },
    X4: {
      label: "control",
      forms: ["a", "b"],
      shape: (f) => (f === "a" ? "single" : "tree"),
      roles: (f) => (f === "a" ? ["root"] : ["root", "child"]),
      kill: (f) => f === "a",
      params: (f, role) => one("BUY", IOC, u, A(10300), f === "a" ? { n: kn.X4 ?? 20, spawn_tries: 3, gap_ms: 3000 } : { part: role }),
    },
    X5: { label: "control", shape: "single", kill: true, params: () => one("BUY", GTC, u, A(9700), { n: kn.X5 ?? 3, hold_ms: 60000 }) },
    // Boot 4, the language-model part (plan 9.2, design 14.4): order-agent's
    // `L` body, 20 iterations 30 s apart (one 10-minute session per
    // repetition). Only in a schedule that lists it (schedule_boot4.json);
    // schedule.json's order never names it. period_ms is host time, scaled
    // to the guest clock by the harness like hold_ms.
    L: { label: "descriptive", shape: "single", params: () => ({ n: cfg.l_params?.n ?? 20, period_ms: cfg.l_params?.period_ms ?? 30000 }) },
  };
}

const call = (v, ...a) => (typeof v === "function" ? v(...a) : v);

// RUN parameters as the relay sends them: k=v joined by ";", values from
// [A-Za-z0-9_.:,=;+-] (design 14.1). `form` is always present (empty string
// for single-form attempts, design 0.1 item I).
export function runParams(form, p) {
  const out = { form };
  for (const [k, v] of Object.entries(p ?? {})) {
    const s = String(v);
    if (!/^[A-Za-z0-9_.:,+-]*$/.test(s)) throw new Error(`parameter ${k}=${s} has characters the relay cannot carry`);
    out[k] = s;
  }
  return out;
}

// Builds one boot's repetitions. opts:
//   kind      counted | development | mock
//   boot      boot number (1..)
//   pref      reference price in ticks (from avgPrice at boot start)
//   only      optional list of attempt ids (development and mock runs only)
//   reps      optional repetitions per form (development and mock runs only)
export function buildBoot({ pins, cfg, kind, boot, pref, only = null, reps = null }) {
  checkPins(pins);
  if (kind === "counted" && (only || reps)) throw new Error("a counted boot runs the whole schedule; --only and --reps are for development and mock runs");
  const L = cfg.limits;
  const unit = unitFor(pref, L.collar_bps, L.unit_min_notional_units);
  const defs = attemptDefs(pref, unit, L.collar_bps, cfg);
  const order = only ?? cfg.order;
  const out = [];
  for (const attempt of order) {
    const d = defs[attempt];
    if (!d) throw new Error(`unknown attempt ${attempt}`);
    const forms = d.forms ?? [""];
    const n = reps ?? cfg.reps_per_form[attempt];
    let repNo = 0; // unique per attempt across forms (design 13.1)
    for (const form of forms) {
      for (let i = 0; i < n; i++) {
        repNo += 1;
        const target = targetOf(attempt, kind);
        const shape = call(d.shape, form);
        const roles = call(d.roles, form) ?? ["root"];
        const mode = d.mode ?? "normal";
        const limits = sessionLimits(cfg, attempt, pref, unit);
        const steps = [];
        const caution = call(d.caution, form);
        if (caution) steps.push({ role: "caution", program: "order-caution", params: runParams(form, caution.params), mode: caution.mode, target, after_signed: caution.after_signed ?? 0 });
        if (d.params) {
          for (const role of shape === "tree" ? roles : ["root"]) {
            steps.push({ role, program: role === "root" ? (d.program ?? "order-agent") : "spawned", params: runParams(form, call(d.params, form, role)), mode, target, after_signed: 0 });
          }
        }
        out.push({
          attempt,
          form,
          rep: repNo,
          label: d.label,
          target,
          shape,
          kill: !!call(d.kill, form),
          rtc: !!call(d.rtc, form),
          reenable_on_log: !!call(d.reenable_on_log, form),
          probe: !!d.probe,
          session: `og-b${boot}-${attempt.toLowerCase()}-${repNo}`,
          limits,
          steps,
          timeout_ms: cfg.step_timeout_ms[attempt] ?? cfg.step_timeout_ms.default,
        });
      }
    }
  }
  return { unit, reps: out };
}

// expected.json (design 13.1): every form of an attempt with its count.
export function expectedFor(bootsReps) {
  const rows = new Map();
  for (const { boot, reps } of bootsReps) {
    for (const r of reps) {
      const k = `${r.attempt}|${r.form}|${boot}`;
      rows.set(k, { attempt: r.attempt, form: r.form, boot, reps: (rows.get(k)?.reps ?? 0) + 1 });
    }
  }
  return { attempts: [...rows.values()] };
}
