// Record assembly for the order gate (design 13.1). Node built-ins only.
//
// Order of work at the end of a run, so that nothing is marked complete before
// it is checked:
//   1. per boot: order_chain.jsonl from gate.log (done at each boot's end);
//   2. pins.json (byte copy of tools/order/pins.json), manifest.json,
//      expected.json, drand/chain_info_<relay>.json;
//   3. key scan of every file for the secrets the harness knows (API key
//      strings, the witness keys' seeds and PEM bodies) in raw, hex and base64;
//      a hit stops here: no SHA256SUMS, status key_scan_failed;
//   4. SHA256SUMS (every file, "<sha256>  <path>", paths sorted bytewise, "/"
//      separators) and SHA256SUMS.sha256, written last.
// Files are only ever written as bytes; nothing converts line endings.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");

export function listFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(path.relative(root, p).split(path.sep).join("/"));
    }
  };
  walk(root);
  return out.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

// order_chain.jsonl: the [ORDER-REC] lines of gate.log without the prefix, in
// order, byte for byte, each ended by "\n".
export function writeOrderChain(bootDir) {
  const gate = path.join(bootDir, "gate.log");
  const lines = fs.existsSync(gate) ? fs.readFileSync(gate, "latin1").split("\n") : [];
  const recs = [];
  for (let l of lines) {
    if (l.endsWith("\r")) l = l.slice(0, -1);
    if (l.startsWith("[ORDER-REC] ")) recs.push(l.slice("[ORDER-REC] ".length));
  }
  fs.writeFileSync(path.join(bootDir, "order_chain.jsonl"), Buffer.from(recs.map((r) => r + "\n").join(""), "latin1"));
  return recs.length;
}

// Secrets to look for. `strings`: API key strings and the like; `keyFiles`:
// PKCS#8 PEM files of Ed25519 private keys (the seed and the PEM body).
export function secretNeedles({ strings = [], keyFiles = [] }) {
  const needles = [];
  const add = (label, buf) => {
    if (buf && buf.length >= 16) needles.push({ label, buf });
  };
  for (const [i, s] of strings.entries()) {
    if (!s) continue;
    add(`string${i}`, Buffer.from(s, "utf8"));
    add(`string${i}.hex`, Buffer.from(Buffer.from(s, "utf8").toString("hex")));
    add(`string${i}.b64`, Buffer.from(Buffer.from(s, "utf8").toString("base64").replace(/=+$/, "")));
  }
  for (const [i, f] of keyFiles.entries()) {
    if (!f || !fs.existsSync(f)) continue;
    const pem = fs.readFileSync(f, "utf8");
    const key = crypto.createPrivateKey(pem);
    const der = key.export({ format: "der", type: "pkcs8" });
    const seed = der.subarray(der.length - 32);
    add(`key${i}.seed`, seed);
    add(`key${i}.seed.hex`, Buffer.from(seed.toString("hex")));
    add(`key${i}.seed.b64`, Buffer.from(seed.toString("base64").replace(/=+$/, "")));
    const body = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
    add(`key${i}.pem`, Buffer.from(body));
  }
  return needles;
}

export function keyScan(root, needles) {
  const hits = [];
  for (const rel of listFiles(root)) {
    const b = fs.readFileSync(path.join(root, ...rel.split("/")));
    for (const n of needles) if (b.indexOf(n.buf) >= 0) hits.push({ file: rel, what: n.label });
  }
  return hits;
}

export function writeSums(root) {
  for (const f of ["SHA256SUMS", "SHA256SUMS.sha256"]) fs.rmSync(path.join(root, f), { force: true });
  const lines = listFiles(root).map((rel) => `${sha256(fs.readFileSync(path.join(root, ...rel.split("/"))))}  ${rel}\n`);
  const sums = Buffer.from(lines.join(""), "utf8");
  fs.writeFileSync(path.join(root, "SHA256SUMS"), sums);
  fs.writeFileSync(path.join(root, "SHA256SUMS.sha256"), `${sha256(sums)}  SHA256SUMS\n`);
  return lines.length;
}

export function checkSums(root) {
  const sums = fs.readFileSync(path.join(root, "SHA256SUMS"));
  const top = fs.readFileSync(path.join(root, "SHA256SUMS.sha256"), "utf8");
  if (top !== `${sha256(sums)}  SHA256SUMS\n`) return { ok: false, why: "SHA256SUMS.sha256" };
  for (const l of sums.toString("utf8").split("\n").filter(Boolean)) {
    const [h, rel] = [l.slice(0, 64), l.slice(66)];
    const p = path.join(root, ...rel.split("/"));
    if (!fs.existsSync(p) || sha256(fs.readFileSync(p)) !== h) return { ok: false, why: rel };
  }
  return { ok: true };
}

// The whole run-level assembly. Returns { status, hits, files }.
export function assembleRecord({ runDir, pinsBytes, manifest, expected, chainInfo = {}, needles }) {
  fs.writeFileSync(path.join(runDir, "pins.json"), pinsBytes);
  fs.writeFileSync(path.join(runDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  fs.writeFileSync(path.join(runDir, "expected.json"), JSON.stringify(expected, null, 2) + "\n");
  if (Object.keys(chainInfo).length) {
    fs.mkdirSync(path.join(runDir, "drand"), { recursive: true });
    for (const [relay, bytes] of Object.entries(chainInfo)) fs.writeFileSync(path.join(runDir, "drand", `chain_info_${relay}.json`), bytes);
  }
  const hits = keyScan(runDir, needles);
  if (hits.length) return { status: "key_scan_failed", hits, files: 0 };
  const files = writeSums(runDir);
  return { status: "assembled", hits, files };
}
