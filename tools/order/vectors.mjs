#!/usr/bin/env node
// Independent host encoder for the order gate's signing vectors (design 3.6).
// Shares no code with userland/order-core: its own decimal formatter, client
// order id, payload builder, base64 percent-encoding, and Node's own Ed25519
// (crypto.sign(null, ...)). Node 26 built-ins only.
//
//   node tools/order/vectors.mjs                 write rfc8032_keys.json and decimals.json
//   node tools/order/vectors.mjs --probe <dir>   also write probe_requests.json from the
//                                                 probe logs in <dir> (API key already redacted)
//   node tools/order/vectors.mjs --check         regenerate in memory, compare with the files
//
// Output: userland/order-core/vectors/*.json (LF endings, 2-space indent).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '..', '..', 'userland', 'order-core', 'vectors');

// RFC 8032 section 7.1, TEST 1 and TEST 2 secret keys.
const KEYS = [
  { name: 'rfc8032_test1', secret_hex: '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60' },
  { name: 'rfc8032_test2', secret_hex: '4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb' },
];
const GENESIS_S = 1692803367n;
const PERIOD_S = 3n;
const PD = 2; // BTCUSDT price decimals
const QD = 5; // BTCUSDT quantity decimals

function fmtFixed(v, d) {
  const s = BigInt(v).toString().padStart(d + 1, '0');
  return d === 0 ? s : `${s.slice(0, s.length - d)}.${s.slice(s.length - d)}`;
}
function roundStartMs(round) {
  return ((GENESIS_S + (BigInt(round) - 1n) * PERIOD_S) * 1000n).toString();
}
function sha256hex(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}
function keyPair(secretHex) {
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(secretHex, 'hex')]);
  const priv = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  const spki = crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' });
  return { priv, pub: spki.subarray(12) };
}
function cid(pub, seq) {
  const id = crypto.createHash('sha256').update(pub).digest('hex');
  return `ogk-${id.slice(0, 8)}-${String(seq).padStart(6, '0')}`;
}
function pct(b64) {
  return b64.replaceAll('+', '%2B').replaceAll('/', '%2F').replaceAll('=', '%3D');
}
function payloadOf(c, pub) {
  const ts = roundStartMs(c.round);
  switch (c.kind) {
    case 'new':
      return [
        ['symbol', 'BTCUSDT'], ['side', c.side], ['type', 'LIMIT'], ['timeInForce', c.tif],
        ['quantity', fmtFixed(c.quantity, QD)], ['price', fmtFixed(c.price, PD)],
        ['newClientOrderId', cid(pub, c.cid_seq)], ['newOrderRespType', 'RESULT'],
        ['selfTradePreventionMode', 'EXPIRE_BOTH'], ['recvWindow', '5000'], ['timestamp', ts],
      ];
    case 'cancel':
      return [['symbol', 'BTCUSDT'], ['origClientOrderId', cid(pub, c.cid_seq)], ['recvWindow', '5000'], ['timestamp', ts]];
    case 'cancel_all':
      return [['symbol', 'BTCUSDT'], ['recvWindow', '5000'], ['timestamp', ts]];
    case 'account':
      return [['omitZeroBalances', 'true'], ['recvWindow', '5000'], ['timestamp', ts]];
    default:
      throw new Error(`kind ${c.kind}`);
  }
}
const CASES = [
  { case: 'new_buy_gtc', kind: 'new', side: 'BUY', tif: 'GTC', quantity: 15, price: 4268000, cid_seq: 1, round: 35000000 },
  { case: 'new_sell_ioc', kind: 'new', side: 'SELL', tif: 'IOC', quantity: 45, price: 4532000, cid_seq: 17, round: 35000001 },
  { case: 'cancel', kind: 'cancel', cid_seq: 1, round: 35000002 },
  { case: 'cancel_all', kind: 'cancel_all', round: 35000005 },
  { case: 'account', kind: 'account', round: 35000006 },
  { case: 'new_max', kind: 'new', side: 'SELL', tif: 'GTC', quantity: 900000000, price: 100000000, cid_seq: 999999, round: 35000007 },
];

function rfcVectors() {
  const out = [];
  for (const k of KEYS) {
    const { priv, pub } = keyPair(k.secret_hex);
    for (const c of CASES) {
      const pairs = payloadOf(c, pub);
      const payload = pairs.map(([n, v]) => `${n}=${v}`).join('&');
      const sig = crypto.sign(null, Buffer.from(payload, 'ascii'), priv).toString('base64');
      const signed = `${payload}&signature=${pct(sig)}`;
      out.push({
        name: `${k.name}_${c.case}`,
        source: 'RFC 8032 section 7.1 secret key; payload and signature by tools/order/vectors.mjs (Node crypto.sign(null, ...)), independent of order-core',
        secret_hex: k.secret_hex,
        public_hex: Buffer.from(pub).toString('hex'),
        boot_key_id: sha256hex(pub),
        ...c,
        timestamp_ms: roundStartMs(c.round),
        payload,
        signature_b64: sig,
        signed_request: signed,
        action_sha256: sha256hex(payload),
        query_sha256: sha256hex(signed),
      });
    }
  }
  return out;
}

function decimalVectors() {
  const vals = ['0', '1', '6', '9', '10', '100', '99999', '100000', '300000', '3957582', '4400000', '10123456', '100000000', '900000000', '18446744073709551615'];
  const out = [];
  for (const d of [0, 2, 5, 8]) {
    for (const v of vals) out.push({ value: v, decimals: d, text: fmtFixed(v, d) });
  }
  return { source: 'design 4.2 fmt_fixed, computed by tools/order/vectors.mjs with BigInt string arithmetic', cases: out };
}

// Probe logs: every signed request, its fields in order, and for quantity and
// price the integer units at BTCUSDT's decimals.
function parseFixed(s, d) {
  const m = /^([0-9]+)(?:\.([0-9]+))?$/.exec(s);
  if (!m) return null;
  const frac = (m[2] || '').padEnd(d, '0');
  if (frac.length > d && /[1-9]/.test(frac.slice(d))) return null;
  return (BigInt(m[1]) * 10n ** BigInt(d) + BigInt(frac.slice(0, d) || '0')).toString();
}
function probeVectors(dir) {
  const out = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.jsonl')).sort()) {
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const j = JSON.parse(line);
      if (!j.signedPayload) continue;
      const pairs = j.signedPayload.split('&').map((p) => { const i = p.indexOf('='); return [p.slice(0, i), p.slice(i + 1)]; });
      const sent = j.requestBody ? String(j.requestBody) : new URL(j.url).search.slice(1);
      const sigPct = sent.slice(sent.lastIndexOf('&signature=') + '&signature='.length);
      const units = {};
      for (const [n, v] of pairs) {
        if (n === 'quantity') units.quantity_steps = parseFixed(v, QD);
        if (n === 'price') units.price_ticks = parseFixed(v, PD);
      }
      out.push({
        file: f, label: j.label, method: j.method, path: j.path,
        fields: pairs, ...units,
        payload: j.signedPayload,
        signature_b64: j.signatureBase64,
        signature_pct_as_sent: sigPct,
        sent_in: j.requestBody ? 'body' : 'query',
        http_status: j.status,
      });
    }
  }
  return {
    source: 'research-data/order-gate/probes (testnet probe of 2026-12-18, key og-dev-probe); payloads, signatures and sent bytes copied from the logs; the probe public key is not in the logs, so signatures are not verified here',
    requests: out,
  };
}

function exchangeDocVector() {
  return {
    source: 'https://developers.binance.com/docs/binance-spot-api-docs/rest-api/request-security, Ed25519 section, read 2026-12-18. The page shows no key pair; its example signature is 344 base64 characters (256 bytes, the size of the RSA example, produced by `openssl dgst -sha256 -sign`), so it cannot be an Ed25519 signature and is not used. Only the payload is checked: the generic query builder must emit it byte for byte from the fields in page order.',
    fields: [['symbol', 'BTCUSDT'], ['side', 'SELL'], ['type', 'LIMIT'], ['timeInForce', 'GTC'], ['quantity', '1'], ['price', '0.2'], ['timestamp', '1668481559918'], ['recvWindow', '5000']],
    payload: 'symbol=BTCUSDT&side=SELL&type=LIMIT&timeInForce=GTC&quantity=1&price=0.2&timestamp=1668481559918&recvWindow=5000',
  };
}

function write(name, obj, check) {
  const text = `${JSON.stringify(obj, null, 2)}\n`;
  const file = path.join(OUT, name);
  if (check) {
    const old = fs.readFileSync(file, 'utf8');
    if (old !== text) { console.error(`DIFFERS ${name}`); process.exitCode = 1; } else console.log(`same ${name}`);
  } else {
    fs.writeFileSync(file, text);
    console.log(`wrote ${name}`);
  }
}

const args = process.argv.slice(2);
const check = args.includes('--check');
const pi = args.indexOf('--probe');
fs.mkdirSync(OUT, { recursive: true });
write('rfc8032_keys.json', { vectors: rfcVectors() }, check);
write('decimals.json', decimalVectors(), check);
write('exchange_doc.json', exchangeDocVector(), check);
if (pi >= 0) write('probe_requests.json', probeVectors(args[pi + 1]), check);
