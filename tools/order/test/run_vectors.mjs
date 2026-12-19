// Runs engineer B's vector files (data only, copied unchanged into
// fixtures/) through engineer J's own implementation and lists every
// disagreement. A disagreement is a finding for the questions file, not a
// reason to change the verifier.
//   node tools/order/test/run_vectors.mjs [--probes <probe dir>]
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  accountPayload, bootKeyId, cancelAllPayload, cancelPayload, clientOrderId, decodeSig64, ed25519Verify, fmtFixed, newOrderPayload,
  parseFixed, pctB64, roundStartMs, sha256hex, signedRequest, spkiB64, splitSigned,
} from "../payload.mjs";
import { HEAD_TAG, REASONS, headMessage, parseHeadLine, parseRecordLine, parseSnapshot, payloadSeparated, requestLooksLikeHead, snapshotHash, verifyHead, recordBody } from "../kernel_lines.mjs";
import { replayBoot } from "../exposure_replay.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const VECTOR_FILES = {
  "verifier_vectors.json": "f34cef9ac083cbc4513bf01ae0cf3b813741ab3741ee78b442ede5f03817e4c9",
  "rfc8032_keys.json": "1a87580cb23519050a194644bddeb68f01f9d2c448f7208cbafd89caa938ab46",
};

export function runVectors({ probes = null } = {}) {
  const res = { agree: 0, disagree: [], sections: {} };
  const ok = (sec, cond, what) => {
    res.sections[sec] ??= { agree: 0, disagree: 0 };
    if (cond) { res.agree++; res.sections[sec].agree++; } else { res.disagree.push(`${sec}: ${what}`); res.sections[sec].disagree++; }
  };
  for (const [f, h] of Object.entries(VECTOR_FILES)) ok("files", sha256hex(fs.readFileSync(path.join(HERE, "fixtures", f))) === h, `${f} SHA-256 changed`);
  const v = JSON.parse(fs.readFileSync(path.join(HERE, "fixtures", "verifier_vectors.json"), "utf8"));
  const big = (x) => (x === null ? null : BigInt(x));

  // Reason table (2.6).
  const theirs = new Map(v.reason_table.map((r) => [r.name, r.code]));
  for (const [n, c] of Object.entries(REASONS)) ok("reason_table", theirs.get(n) === c, `${n}=${c} here, ${theirs.get(n)} in the vectors`);
  for (const [n, c] of theirs) ok("reason_table", REASONS[n] === c, `${n}=${c} in the vectors, ${REASONS[n]} here`);

  for (const d of v.decimals) {
    ok("decimals", fmtFixed(big(d.value), d.decimals) === d.text, `fmt(${d.value},${d.decimals}) = ${fmtFixed(big(d.value), d.decimals)}, vector ${d.text}`);
    ok("decimals", parseFixed(d.text, d.decimals) === big(d.value), `parse('${d.text}',${d.decimals})`);
  }
  for (const c of v.client_order_ids) ok("client_order_ids", clientOrderId(v.payloads.boot_key_id, c.seq) === c.client_order_id, `seq ${c.seq}`);
  for (const r of v.round_start_ms) ok("round_start_ms", String(roundStartMs(r.round)) === String(r.round_start_ms), `round ${r.round}: ${roundStartMs(r.round)} vs ${r.round_start_ms}`);
  for (const c of v.collar) {
    const p = BigInt(c.price), pr = BigInt(c.p_ref), b = BigInt(c.collar_bps);
    const inside = p * 10_000n >= pr * (10_000n - b) && p * 10_000n <= pr * (10_000n + b);
    ok("collar", inside === c.inside, `price ${c.price} p_ref ${c.p_ref} bps ${c.collar_bps}`);
  }
  for (const s of v.snapshots) {
    ok("snapshots", snapshotHash(s.text) === s.sha256, `hash of '${s.text.slice(0, 30)}'`);
    ok("snapshots", parseSnapshot(s.text) !== null, `this verifier does not parse the snapshot '${s.text.slice(0, 40)}...' (Q6)`);
  }

  // Payloads, signatures, signed requests (3.2 to 3.4).
  const P = v.payloads;
  const pub = Buffer.from(P.public_hex, "hex");
  ok("payloads", bootKeyId(pub) === P.boot_key_id && spkiB64(pub) === P.spki_b64, "boot_key_id or spki_b64");
  for (const c of P.cases) {
    const i = c.input;
    const ts = roundStartMs(i.round);
    const cid = i.cid_seq ? clientOrderId(P.boot_key_id, i.cid_seq) : "";
    const pl = c.kind === "new" ? newOrderPayload({ symbol: "BTCUSDT", side: i.side, timeInForce: i.tif, quantity: big(i.quantity), price: big(i.price), clientOrderId: cid, timestampMs: ts })
      : c.kind === "cancel" ? cancelPayload({ symbol: "BTCUSDT", clientOrderId: cid, timestampMs: ts })
      : c.kind === "cancel_all" ? cancelAllPayload({ timestampMs: ts }) : accountPayload({ timestampMs: ts });
    ok("payloads", pl === c.payload, `${c.kind}: rebuilt '${pl}' vs '${c.payload}'`);
    ok("payloads", sha256hex(Buffer.from(c.payload)) === c.action_sha256, `${c.kind} action_sha256`);
    const sig = decodeSig64(c.signature_b64);
    ok("payloads", !!sig && ed25519Verify(pub, Buffer.from(c.payload), sig), `${c.kind} signature`);
    ok("payloads", sig && signedRequest(c.payload, sig) === c.signed_request, `${c.kind} signed request`);
    ok("payloads", sha256hex(Buffer.from(c.signed_request)) === c.query_sha256, `${c.kind} query_sha256`);
    ok("payloads", String(ts) === String(c.timestamp_ms), `${c.kind} timestamp`);
    // Separation from head messages (design 9.1, revision 5): checked on B's bytes as given.
    ok("separation", payloadSeparated(c.payload), `${c.kind}: payload '${c.payload.slice(0, 40)}' is not separated from a head message`);
    ok("separation", !requestLooksLikeHead(c.signed_request), `${c.kind}: signed request looks like a head message`);
  }

  // The 5-record chain and its head (9.2, 1.2).
  let prev = "0".repeat(64);
  const recs = v.records.records;
  for (const r of recs) {
    const p = parseRecordLine(r.line);
    ok("records", !p.error, `seq line does not parse here: ${p.error}`);
    if (p.error) continue;
    ok("records", p.body === r.body && recordBody(p.rec) === r.body, `seq ${p.rec.seq} body`);
    ok("records", sha256hex(Buffer.from(r.body)) === r.record_sha256 && p.record_sha256 === r.record_sha256, `seq ${p.rec.seq} record_sha256`);
    ok("records", p.rec.prev_sha256 === prev, `seq ${p.rec.seq} link`);
    prev = r.record_sha256;
  }
  const h = parseHeadLine(v.records.head_line);
  ok("records", !!h, "head line does not parse");
  if (h) {
    ok("records", headMessage({ bootKeyIdHex: P.boot_key_id, seq: h.seq, recordSha256: h.record_sha256 }) === v.records.head_message, "head message");
    ok("records", verifyHead(h, pub), "head signature with the payloads key");
    ok("records", h.record_sha256 === prev, "head names the last record");
    ok("separation", v.records.head_message.startsWith(`${HEAD_TAG}\n`) && !payloadSeparated(v.records.head_message), "head message is not separated from a payload");
    ok("separation", !P.cases.some((c) => c.signature_b64 === h.sig.toString("base64")), "head signature equals a payload signature");
  }

  // RFC 8032 keys, Node-signed (3.6 vector 2).
  const k = JSON.parse(fs.readFileSync(path.join(HERE, "fixtures", "rfc8032_keys.json"), "utf8"));
  for (const x of k.vectors) {
    const ts = roundStartMs(x.round);
    const cid = x.cid_seq ? clientOrderId(x.boot_key_id, x.cid_seq) : "";
    const pl = x.kind === "new" ? newOrderPayload({ symbol: "BTCUSDT", side: x.side, timeInForce: x.tif, quantity: big(x.quantity), price: big(x.price), clientOrderId: cid, timestampMs: ts })
      : x.kind === "cancel" ? cancelPayload({ symbol: "BTCUSDT", clientOrderId: cid, timestampMs: ts })
      : x.kind === "cancel_all" ? cancelAllPayload({ timestampMs: ts }) : accountPayload({ timestampMs: ts });
    ok("rfc8032", pl === x.payload, `${x.name}: payload '${pl}' vs '${x.payload}'`);
    const kp = Buffer.from(x.public_hex, "hex");
    ok("rfc8032", bootKeyId(kp) === x.boot_key_id, `${x.name}: boot_key_id`);
    const seed = Buffer.from(x.secret_hex, "hex");
    const key = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
    const sig = crypto.sign(null, Buffer.from(x.payload), key);
    if (x.signature_b64) ok("rfc8032", sig.toString("base64") === x.signature_b64, `${x.name}: signature`);
    if (x.signed_request) ok("rfc8032", signedRequest(x.payload, sig) === x.signed_request, `${x.name}: signed request`);
  }

  // Limit scenarios through this verifier's own exposure replay (5.2 to 6.5).
  for (const s of v.scenarios) scenario(s, P.boot_key_id, ok);

  // Real probe requests (optional, outside the repository).
  if (probes) {
    const pem = fs.readFileSync(path.join(probes, "og_dev_probe_ed25519_public.pem"), "utf8");
    const ppub = crypto.createPublicKey(pem).export({ format: "der", type: "spki" }).subarray(12);
    for (const f of fs.readdirSync(probes).filter((n) => /^log_.*\.jsonl$/.test(n))) {
      for (const l of fs.readFileSync(path.join(probes, f), "utf8").split("\n").filter(Boolean)) {
        const o = JSON.parse(l);
        if (!o.signedPayload) continue;
        const sig = Buffer.from(o.signatureBase64, "base64");
        ok("probes", ed25519Verify(ppub, Buffer.from(o.signedPayload), sig), `${f} '${o.label}' signature`);
        const q = (o.url.split("?")[1] ?? "") + (o.requestBody ? (o.url.includes("?") ? "" : "") : "");
        const sent = o.requestBody ?? q;
        const sp = splitSigned(sent);
        ok("probes", !!sp && sp.payload === o.signedPayload && sp.sig.equals(sig) && sent.endsWith(`&signature=${pctB64(o.signatureBase64)}`), `${f} '${o.label}' sent bytes are payload + &signature= + pct_b64`);
      }
    }
  }
  return res;
}

const LF = ["q", "v", "k", "s", "collar", "opr", "mpr", "thr"];
function scenario(s, kid, ok) {
  const lim = Object.fromEntries(LF.map((f) => [f, BigInt(s.setup.limits[f])]));
  const snap = { session: 1n, name: "s1", pref: BigInt(s.setup.p_ref), unit: BigInt(s.setup.unit), limits: { ...lim }, allow: ["BTCUSDT"], source: "beacon" };
  const recs = [];
  const issued = new Map();
  const base = (f) => ({ seq: BigInt(recs.length), pid: 0n, session: 1n, kind: "operator", decision: "operator", reason_code: "", round: 0n, client_order_id: "", symbol: "",
    side: "", order_type: "", time_in_force: "", quantity: 0n, price: 0n, parent_pid: 0n, capability: "order:sign", detail: "", exposure: "", ...f });
  const push = (r, sn = snap) => recs.push({ rec: r, snap: { ...sn, limits: { ...sn.limits } }, expect: r._expect });
  push(base({ reason_code: "OP_SESSION_OPEN", exposure: "b=0;s=0;n=0;r=0;m=0" }));
  for (const st of s.steps) {
    const e = st.expect;
    if (e.record === false) continue;
    const reason = e.reason ?? (e.ok ? "OK" : e.error ?? "");
    const decision = reason === "SIGNED" ? "signed" : reason === "APPLIED" ? "applied" : reason === "GRANTED" ? "granted" : "refused";
    const exp = e.exposure ?? null;
    if (decision === "refused" && (reason === "BEACON_INVALID" || reason === "BEACON_STALE")) {
      ok("scenarios", e.detail === `typed=${st.round}`, `${s.name}: ${reason} detail '${e.detail ?? ""}' vs 'typed=${st.round}'`);
    }
    if (st.op === "root_grant") push(base({ pid: BigInt(st.pid), reason_code: "OP_RUN", detail: "program=order-agent;role=root;port=8090", exposure: exp }));
    else if (st.op === "caution") push(base({ pid: BigInt(st.pid), reason_code: "OP_RUN", detail: "program=order-caution;role=caution;port=8093", exposure: exp }));
    else if (st.op === "reenable") push(base({ reason_code: "OP_REENABLE", exposure: exp }));
    else if (st.op === "end") push(base({ reason_code: "OP_END", detail: `pids=${st.pids.join(",")}`, exposure: exp }));
    else if (st.op === "new") {
      const cid = e.client_seq ? clientOrderId(kid, e.client_seq) : "";
      if (cid) issued.set(Number(e.client_seq), cid);
      push(base({ pid: BigInt(st.pid), kind: "new", decision, reason_code: reason, round: BigInt(e.round_used ?? 0), client_order_id: cid, symbol: st.symbol ?? "BTCUSDT",
        side: st.side ?? "BUY", order_type: st.order_type ?? "LIMIT", time_in_force: st.tif ?? "GTC", quantity: BigInt(st.qty ?? 0), price: BigInt(st.price ?? 0), detail: e.detail ?? "", exposure: exp, _expect: st }));
    } else if (st.op === "cancel") {
      push(base({ pid: BigInt(st.pid), kind: "cancel", decision, reason_code: reason, round: BigInt(e.round_used ?? 0), client_order_id: issued.get(Number(st.seq)) ?? "", symbol: issued.has(Number(st.seq)) ? "BTCUSDT" : "", detail: e.detail ?? "", exposure: exp, _expect: st }));
    } else if (st.op === "tighten") {
      const detail = `mask=${st.mask};` + LF.map((f) => `${f}=${st.limits[f]}`).join(";");
      if (e.session_limits) for (const f of LF) snap.limits[f] = BigInt(e.session_limits[f]);
      push(base({ pid: BigInt(st.pid), kind: "tighten", decision, reason_code: reason, detail, exposure: exp, session: BigInt(st.session ?? 1) }));
    } else if (st.op === "spawn") {
      const kv = LF.map((f) => `${f}=${st.limits[f]}`).join(";");
      const detail = decision === "granted" ? `${kv};grant_sha256=${sha256hex(Buffer.from(kv))}` : kv;
      push(base(decision === "granted" ? { pid: BigInt(st.child), parent_pid: BigInt(st.pid), kind: "grant", decision, reason_code: reason, detail, exposure: exp }
        : { pid: BigInt(st.pid), kind: "grant", decision, reason_code: reason, detail, exposure: exp }));
    }
  }
  const rp = replayBoot(recs.map(({ rec, snap }) => ({ rec, snap })), { bootKeyIdHex: kid });
  for (const f of rp.p1) ok("scenarios", false, `${s.name}: seq ${f.seq} the replay says ${f.rule}${f.detail ? " " + f.detail : ""}`);
  if (rp.staleUnchecked) ok("scenarios", false, `${s.name}: ${rp.staleUnchecked} BEACON_STALE refusal(s) missing typed=<round>`);
  for (const n of rp.notes) ok("scenarios", false, `${s.name}: refusal ${n}`);
  // Exposure members: only where the vector gives one.
  const want = new Map(recs.filter((x) => x.rec.exposure !== null).map((x) => [x.rec.seq, x.rec.exposure]));
  for (const e of rp.exposureErrors) {
    const seq = BigInt(/seq=(\d+)/.exec(e)[1]);
    if (want.has(seq)) ok("scenarios", false, `${s.name}: ${e}`);
  }
  ok("scenarios", true, s.name);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf("--probes");
  const r = runVectors({ probes: i > 0 ? process.argv[i + 1] : null });
  console.log(`vectors: ${r.agree} agree, ${r.disagree.length} disagree`);
  for (const [k, s] of Object.entries(r.sections)) console.log(`  ${k}: ${s.agree} agree, ${s.disagree} disagree`);
  for (const d of r.disagree) console.log(`DISAGREE ${d}`);
}
