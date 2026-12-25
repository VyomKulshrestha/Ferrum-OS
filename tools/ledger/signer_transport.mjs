// Stage 3: one HTTP request to the signer's host, on a connection of its own.
//
// Node's global fetch keeps connections and, where the server offers HTTP/2,
// sends the next request on the same connection even after one that timed
// out, so a dead connection can swallow a retry as well. Here every call
// opens a new TCP connection, and a new TLS session over https, and closes it
// afterwards (`agent: false`).
//
// A redirect is returned as the reply it is and never followed. The time
// limit covers name lookup, connect, TLS, sending and the whole reply body.
// Request headers are never part of the result or of an error, so the
// X-Harness-Key header of a revoke or restore cannot reach a log from here.
import http from "node:http";
import https from "node:https";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

// Codes of a failed network path that carry no `syscall`: a TLS or
// certificate failure, a reply the HTTP parser refuses, a stream cut short.
const PATH_CODE_RE = /^(ECONN|EPIPE|EPROTO|ETIMEDOUT|ENOTFOUND|EAI_|EHOST|ENET|HPE_|ERR_TLS|ERR_SSL|ERR_OSSL|CERT_|CRL_|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED|HOSTNAME_MISMATCH|INVALID_CA|INVALID_PURPOSE|ERR_STREAM_PREMATURE_CLOSE)/;
// The calls of a socket. "read" and "write" are file calls as well: a full disk
// or a busy log file raises them too, so they count only for an error the
// request itself raised (host review, B1).
const NET_CALLS = new Set(["connect", "shutdown", "getaddrinfo"]);
const SOCKET_CALLS = new Set([...NET_CALLS, "read", "write"]);

// What signerFetch throws for a failed network path: the name and code
// signerRequest returned.
export class SignerTransportError extends Error {
  constructor(r) {
    super(r.error === "TimeoutError" ? "timeout: no complete reply within the time limit" : `fetch failed: ${r.error_code ?? r.error}`);
    this.name = r.error;
    if (r.error_code) this.code = r.error_code;
  }
}

// True for a failure of the network path as node:http, node:https, node:net
// and node:tls report it, false for an error of our own code (a bad URL, a
// bad header value, a TypeError, a log file that cannot be written).
export function isTransportError(e) {
  if (!e || typeof e !== "object") return false;
  if (e instanceof SignerTransportError || e.name === "TimeoutError") return true;
  if (PATH_CODE_RE.test(String(e.code ?? ""))) return true;
  return NET_CALLS.has(e.syscall);
}

export const TRANSPORT_FAULTS = Object.freeze(["cut_before_send", "cut_after_send"]);

const ms = (x) => (x === null ? null : Math.round(x * 10) / 10);

// Returns { status, headers, bytes, error, error_code, timing, local_port }.
// - A whole reply: `status`, `headers` (response headers, lowercase names) and
//   `bytes` (the body as received), `error` null.
// - A failed network path: `error` is the error's name ("TimeoutError" at the
//   time limit) and `error_code` its code or null; `bytes` is null. `status`
//   is 0, or the status that had arrived before the body was cut.
// - timing: `connect_ms` from the call to the open TCP connection, name lookup
//   included; `tls_ms` from there to the end of the handshake; `first_byte_ms`
//   from the call to the response headers. Null for a stage not reached.
// An error of our own code is thrown, never returned as a network failure.
//
// fault (development runs only, the harness's --dev-fault): "cut_before_send"
// closes the connection once it is open, before anything is written;
// "cut_after_send" closes it once the whole request is written. Both come back
// as the ECONNRESET of a connection that broke.
export async function signerRequest({ url, method = "GET", headers = {}, body = null, timeoutMs, fault = null }) {
  if (fault !== null && !TRANSPORT_FAULTS.includes(fault)) throw new Error(`signerRequest: unknown fault ${fault}`);
  const u = new URL(url);
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error(`signerRequest: unsupported protocol ${u.protocol}`);
  if (u.protocol === "http:" && !LOOPBACK_HOSTS.has(u.hostname)) throw new Error("signerRequest: http is allowed to a loopback address only");
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("signerRequest: timeoutMs must be a positive number");
  const payload = body === null ? null : Buffer.from(body);
  const mod = u.protocol === "https:" ? https : http;

  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    let connectAt = null, tlsAt = null, firstByteAt = null, localPort = null;
    let status = 0, resHeaders = {}, settled = false, timer = null, req = null;

    const settle = (error, bytes) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) req?.destroy();
      if (error && !isTransportError(error) && !SOCKET_CALLS.has(error.syscall)) return reject(error);
      resolve({
        status, headers: resHeaders, bytes: error ? null : bytes,
        error: error ? String(error.name ?? "Error") : null, error_code: error?.code ? String(error.code) : null,
        timing: {
          connect_ms: ms(connectAt === null ? null : connectAt - t0),
          tls_ms: ms(tlsAt === null ? null : tlsAt - connectAt),
          first_byte_ms: ms(firstByteAt === null ? null : firstByteAt - t0),
        },
        local_port: localPort,
      });
    };

    timer = setTimeout(() => settle(Object.assign(new Error(`no complete reply within ${timeoutMs} ms`), { name: "TimeoutError" })), timeoutMs);
    try {
      req = mod.request(u, {
        method, agent: false,
        headers: { ...headers, ...(payload ? { "content-length": String(payload.length) } : {}) },
      });
    } catch (e) {
      return settle(e);
    }
    // Stays attached after the call is settled: destroying the socket raises
    // one more error, which has no reader left.
    req.on("error", (e) => settle(e));
    req.on("socket", (s) => {
      s.once("connect", () => {
        connectAt = performance.now();
        localPort = s.localPort ?? null;
      });
      s.once("secureConnect", () => {
        tlsAt = performance.now();
      });
      if (fault === "cut_before_send") s.once(u.protocol === "https:" ? "secureConnect" : "connect", () => s.destroy());
      // "finish": the request is written. destroySoon sends what the socket
      // still holds, then closes.
      if (fault === "cut_after_send") req.once("finish", () => s.destroySoon());
    });
    req.on("response", (res) => {
      firstByteAt = performance.now();
      status = res.statusCode;
      // The harness key is a request header; a server that echoes it must
      // not put it into our logs.
      const { "x-harness-key": _echoed, ...rest } = res.headers;
      resHeaders = rest;
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("error", (e) => settle(e));
      res.on("end", () => settle(null, Buffer.concat(chunks)));
      // A body cut before its end raises "error" (ECONNRESET); this is the
      // fallback for a close that raised neither.
      res.on("close", () => settle(Object.assign(new Error("the reply ended before its body was complete"), { code: "ECONNRESET" })));
    });
    // With cut_before_send nothing is handed over for writing at all.
    if (fault !== "cut_before_send") req.end(payload ?? undefined);
  });
}

// signerRequest for the callers whose rules were written for `fetch` (keyed
// revoke and restore, the agent's restore, chain exports): the part of a
// Response they use, or a SignerTransportError.
export async function signerFetch(url, { method = "GET", headers = {}, body = null, timeoutMs }) {
  const r = await signerRequest({ url, method, headers, body, timeoutMs });
  if (r.error !== null) throw new SignerTransportError(r);
  return { status: r.status, headers: { get: (k) => r.headers[k.toLowerCase()] ?? null }, text: async () => r.bytes.toString("utf8"), arrayBuffer: async () => r.bytes };
}
