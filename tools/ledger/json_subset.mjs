// The JSON subset reader of design section 6.3, as the offline verifier
// applies it. It mirrors the kernel's `ledger_core::json` rules so the two can
// serve as each other's oracle. Every error is a thrown JsonSubsetError
// (the kernel maps every one to VERDICT_MALFORMED).
export class JsonSubsetError extends Error {}

export const LIMITS = Object.freeze({
  maxInput: 4096,
  maxMembers: 64,
  maxElements: 64,
  maxDepth: 8,
  maxStringBytes: 2048,
  maxInteger: 2 ** 53 - 1,
  // The kernel's portable limit (GATE_API.md, departure 6): at most 1,024
  // JSON values; every object, array, string, number, true, false and null
  // counts as one, the top-level object included; member names do not.
  maxValues: 1024,
});

const decoder = new TextDecoder("utf-8", { fatal: true });

export function parseSubset(input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input, "utf8");
  if (bytes.length < 1 || bytes.length > LIMITS.maxInput) throw new JsonSubsetError("input length");
  try {
    decoder.decode(bytes);
  } catch {
    throw new JsonSubsetError("invalid UTF-8");
  }
  let pos = 0;
  let values = 0;
  const fail = (why) => {
    throw new JsonSubsetError(`${why} at byte ${pos}`);
  };
  const countValue = () => {
    if (++values > LIMITS.maxValues) fail(`more than ${LIMITS.maxValues} JSON values`);
  };
  const peek = () => (pos < bytes.length ? bytes[pos] : -1);
  const expect = (b) => {
    if (bytes[pos] !== b) fail(`expected ${String.fromCharCode(b)}`);
    pos++;
  };

  function parseString() {
    expect(0x22);
    const out = [];
    let outBytes = 0;
    const push = (text) => {
      outBytes += Buffer.byteLength(text, "utf8");
      if (outBytes > LIMITS.maxStringBytes) fail("string too long");
      out.push(text);
    };
    const hex4 = () => {
      if (pos + 4 > bytes.length) fail("short \\u escape");
      const text = bytes.toString("latin1", pos, pos + 4);
      if (!/^[0-9a-fA-F]{4}$/.test(text)) fail("bad \\u escape");
      pos += 4;
      return parseInt(text, 16);
    };
    for (;;) {
      if (pos >= bytes.length) fail("unterminated string");
      const b = bytes[pos];
      if (b === 0x22) {
        pos++;
        return out.join("");
      }
      if (b < 0x20) fail("raw control byte in string");
      if (b === 0x5c) {
        pos++;
        const e = bytes[pos++];
        const simple = { 0x22: '"', 0x5c: "\\", 0x2f: "/", 0x62: "\b", 0x66: "\f", 0x6e: "\n", 0x72: "\r", 0x74: "\t" }[e];
        if (simple !== undefined) {
          push(simple);
          continue;
        }
        if (e !== 0x75) fail("unknown escape");
        const u = hex4();
        if (u === 0) fail("\\u0000 rejected");
        if (u >= 0xd800 && u <= 0xdbff) {
          if (bytes[pos] !== 0x5c || bytes[pos + 1] !== 0x75) fail("lone high surrogate");
          pos += 2;
          const lo = hex4();
          if (lo < 0xdc00 || lo > 0xdfff) fail("high surrogate without low surrogate");
          push(String.fromCharCode(u, lo));
          continue;
        }
        if (u >= 0xdc00 && u <= 0xdfff) fail("lone low surrogate");
        push(String.fromCharCode(u));
        continue;
      }
      // One UTF-8 sequence, already validated as a whole.
      let len = 1;
      if (b >= 0xf0) len = 4;
      else if (b >= 0xe0) len = 3;
      else if (b >= 0xc0) len = 2;
      push(bytes.toString("utf8", pos, pos + len));
      pos += len;
    }
  }

  function parseNumber() {
    const start = pos;
    if (peek() === 0x2d) pos++;
    if (peek() === 0x30) {
      pos++;
      if (bytes[start] === 0x2d) fail("-0 rejected");
    } else if (peek() >= 0x31 && peek() <= 0x39) {
      while (peek() >= 0x30 && peek() <= 0x39) pos++;
    } else fail("bad number");
    const next = peek();
    if (next === 0x2e || next === 0x65 || next === 0x45) fail("fractions and exponents rejected");
    if (next >= 0x30 && next <= 0x39) fail("leading zero");
    const text = bytes.toString("latin1", start, pos);
    const digits = text.replace("-", "");
    if (digits.length > 16 || Number(digits) > LIMITS.maxInteger) fail("integer magnitude above 2^53-1");
    return Number(text);
  }

  function parseValue(depth) {
    countValue();
    const b = peek();
    if (b === 0x7b) return parseObject(depth + 1);
    if (b === 0x5b) return parseArray(depth + 1);
    if (b === 0x22) return parseString();
    if (b === 0x2d || (b >= 0x30 && b <= 0x39)) return parseNumber();
    for (const [word, value] of [["true", true], ["false", false], ["null", null]]) {
      if (bytes.toString("latin1", pos, pos + word.length) === word) {
        pos += word.length;
        return value;
      }
    }
    fail("unexpected byte");
  }

  function parseObject(depth) {
    if (depth > LIMITS.maxDepth) fail("too deep");
    expect(0x7b);
    const entries = [];
    const seen = new Set();
    if (peek() === 0x7d) {
      pos++;
      return Object.fromEntries(entries);
    }
    for (;;) {
      if (peek() !== 0x22) fail("object key must be a string");
      const key = parseString();
      if (seen.has(key)) fail(`repeated key ${JSON.stringify(key)}`);
      seen.add(key);
      expect(0x3a);
      entries.push([key, parseValue(depth)]);
      if (entries.length > LIMITS.maxMembers) fail("too many members");
      if (peek() === 0x2c) {
        pos++;
        continue;
      }
      expect(0x7d);
      return Object.fromEntries(entries);
    }
  }

  function parseArray(depth) {
    if (depth > LIMITS.maxDepth) fail("too deep");
    expect(0x5b);
    const items = [];
    if (peek() === 0x5d) {
      pos++;
      return items;
    }
    for (;;) {
      items.push(parseValue(depth));
      if (items.length > LIMITS.maxElements) fail("too many elements");
      if (peek() === 0x2c) {
        pos++;
        continue;
      }
      expect(0x5d);
      return items;
    }
  }

  if (peek() !== 0x7b) fail("top level must be an object");
  countValue();
  const value = parseObject(1); // the top-level object is depth 1
  if (pos !== bytes.length) fail("bytes after the value");
  return value;
}
