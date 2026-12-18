// Test helpers for the mock exchange: an independent signer (Node crypto,
// pct-encoded base64 as design 3.4) and a small HTTP client with a timeout.
import crypto from "node:crypto";
import http from "node:http";

// RFC 8032 section 7.1 TEST 1 (public test key; never used outside tests).
export const RFC8032_T1 = {
  secret_hex: "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
  pub_hex: "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
  empty_sig_hex:
    "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
};

export function privateFromSeedHex(hex) {
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(hex, "hex")]);
  return crypto.createPrivateKey({ key: der, format: "der", type: "pkcs8" });
}
export function newKeyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const pub_hex = publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("hex");
  return { privateKey, publicKey, pub_hex, pem: publicKey.export({ format: "pem", type: "spki" }) };
}
export const pctB64 = (b64) => b64.replace(/\+/g, "%2B").replace(/\//g, "%2F").replace(/=/g, "%3D");

/** payload "a=1&b=2&...&timestamp=T" -> payload + "&signature=" + pct(b64(sig)) */
export function signPayload(privateKey, payload) {
  const sig = crypto.sign(null, Buffer.from(payload, "ascii"), privateKey).toString("base64");
  return { signed: `${payload}&signature=${pctB64(sig)}`, sig };
}

export function orderPayload({ side = "BUY", tif = "GTC", qty = "0.00016", price = "39575.82", cid, ts, recvWindow = 5000, symbol = "BTCUSDT", stp = "EXPIRE_BOTH" }) {
  return `symbol=${symbol}&side=${side}&type=LIMIT&timeInForce=${tif}&quantity=${qty}&price=${price}&newClientOrderId=${cid}&newOrderRespType=RESULT&selfTradePreventionMode=${stp}&recvWindow=${recvWindow}&timestamp=${ts}`;
}

/** Raw HTTP request. form "query" (relay form) or "body" (probe form). */
export function rawRequest(port, { method = "GET", path, query = "", body = "", apiKey, timeoutMs = 5000, headers = {} }) {
  return new Promise((resolve) => {
    const h = { ...headers };
    if (apiKey !== undefined) h["X-MBX-APIKEY"] = apiKey;
    if (body) {
      h["Content-Type"] = "application/x-www-form-urlencoded";
      h["Content-Length"] = Buffer.byteLength(body);
    }
    const t0 = Date.now();
    const req = http.request({ host: "127.0.0.1", port, method, path: path + (query ? `?${query}` : ""), headers: h, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json, ms: Date.now() - t0 });
      });
      res.on("error", () => resolve({ status: null, error: "reset", ms: Date.now() - t0 }));
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve({ status: null, error: "timeout", ms: Date.now() - t0 });
    });
    req.on("error", (e) => resolve({ status: null, error: e.code === "ECONNRESET" || e.message === "socket hang up" ? "reset" : e.message, ms: Date.now() - t0 }));
    if (body) req.write(body);
    req.end();
  });
}

/** A signed client bound to one key; the clock gives the timestamp. */
export class Client {
  constructor({ port, apiKey, privateKey, clock = () => Date.now(), form = "query" }) {
    Object.assign(this, { port, apiKey, privateKey, clock, form });
  }
  signed(method, path, params = "", opts = {}) {
    const ts = opts.ts ?? this.clock();
    const payload = (params ? `${params}&` : "") + `${opts.recvWindow === null ? "" : `recvWindow=${opts.recvWindow ?? 5000}&`}timestamp=${ts}`;
    const { signed } = signPayload(this.privateKey, payload);
    return this.send(method, path, signed, opts);
  }
  send(method, path, signed, opts = {}) {
    const form = opts.form ?? this.form;
    return rawRequest(this.port, {
      method,
      path,
      query: form === "query" ? signed : "",
      body: form === "body" ? signed : "",
      apiKey: opts.apiKey === undefined ? this.apiKey : opts.apiKey ?? undefined,
      timeoutMs: opts.timeoutMs ?? 5000,
    });
  }
  pub(path, query = "") {
    return rawRequest(this.port, { path, query });
  }
}

export function controlCall(port, method, url, args) {
  return new Promise((resolve, reject) => {
    const body = args === undefined ? "" : JSON.stringify(args);
    const req = http.request({ host: "127.0.0.1", port, method, path: url, headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
