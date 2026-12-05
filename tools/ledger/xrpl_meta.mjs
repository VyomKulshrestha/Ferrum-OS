// Reads TransactionResult out of binary transaction metadata (the `meta`
// hex that `tx` and `account_tx` return with binary: true). A generic
// STObject walker over the XRPL type codes that metadata of XRP payments uses;
// an unknown type throws, so the verifier reports "could not run" rather than
// guessing.
const FIXED = { 1: 2, 2: 4, 3: 8, 4: 16, 5: 32, 9: 12, 10: 4, 11: 8, 16: 1, 17: 20, 20: 12, 21: 24, 22: 48, 23: 64, 26: 20 };
const VL_TYPES = new Set([7, 8, 19]);

export const RESULT_NAMES = {
  0: "tesSUCCESS", 100: "tecCLAIM", 101: "tecPATH_PARTIAL", 104: "tecUNFUNDED_PAYMENT", 122: "tecNO_DST",
  123: "tecNO_DST_INSUF_XRP", 125: "tecNO_PERMISSION", 128: "tecPATH_DRY", 133: "tecINSUFFICIENT_RESERVE",
};

function readField(b, pos) {
  const h = b[pos++];
  let type = h >> 4;
  let field = h & 15;
  if (type === 0) type = b[pos++];
  if (field === 0) field = b[pos++];
  return { type, field, pos };
}

function readVlLength(b, pos) {
  const b1 = b[pos];
  if (b1 <= 192) return { len: b1, pos: pos + 1 };
  if (b1 <= 240) return { len: 193 + (b1 - 193) * 256 + b[pos + 1], pos: pos + 2 };
  if (b1 <= 254) return { len: 12481 + (b1 - 241) * 65536 + b[pos + 1] * 256 + b[pos + 2], pos: pos + 3 };
  throw new Error("bad VL length");
}

// Walk an object body until `end` (0xE1) or the end of the buffer; collect
// top-level UInt8 fields into `out` when `top` is set.
function walk(b, pos, { top, out }) {
  while (pos < b.length) {
    if (b[pos] === 0xe1) return pos + 1; // ObjectEndMarker
    const f = readField(b, pos);
    pos = f.pos;
    if (FIXED[f.type] !== undefined) {
      if (top && f.type === 16) out[`uint8_${f.field}`] = b[pos];
      pos += FIXED[f.type];
    } else if (f.type === 6) {
      if (b[pos] & 0x80) pos += 48; // issued currency amount
      else if (b[pos] & 0x20) pos += 33; // MPT amount
      else pos += 8;
    } else if (VL_TYPES.has(f.type)) {
      const l = readVlLength(b, pos);
      if (top && f.type === 8 && f.field === 1) {
        out.account = b.subarray(l.pos, l.pos + l.len);
        // Fields are in canonical order and every type before AccountID
        // (UInt*, Hash*, Amount, Blob) is known: stop here when only the
        // Account is wanted, so a later field of an unknown type in someone
        // else's transaction cannot stop the verifier (review 2, n-4 / m-3).
        if (out.stopAtAccount) return pos;
      }
      pos = l.pos + l.len;
    } else if (f.type === 18) {
      // PathSet (review m-3): steps of a type byte (0x01 account, 0x10
      // currency, 0x20 issuer, 20 bytes each), 0xFF between paths, 0x00 at end.
      for (;;) {
        if (pos >= b.length) throw new Error("unterminated PathSet");
        const t = b[pos++];
        if (t === 0x00) break;
        if (t === 0xff) continue;
        if (t & ~0x31) throw new Error("bad PathSet step");
        pos += 20 * ((t & 0x01 ? 1 : 0) + (t & 0x10 ? 1 : 0) + (t & 0x20 ? 1 : 0));
      }
    } else if (f.type === 14) {
      pos = walk(b, pos, { top: false, out });
    } else if (f.type === 15) {
      for (;;) {
        if (pos >= b.length) throw new Error("unterminated array");
        if (b[pos] === 0xf1) {
          pos++;
          break;
        }
        const inner = readField(b, pos);
        if (inner.type !== 14) throw new Error("array element is not an object");
        pos = walk(b, inner.pos, { top: false, out });
      }
    } else throw new Error(`metadata field of type ${f.type} not supported`);
    if (pos > b.length) throw new Error("truncated metadata");
  }
  return pos;
}

export function transactionResult(metaHex) {
  const b = Buffer.from(metaHex, "hex");
  const out = {};
  const end = walk(b, 0, { top: true, out });
  if (end !== b.length) throw new Error("bytes after metadata");
  if (out.uint8_3 === undefined) throw new Error("no TransactionResult in metadata");
  return { code: out.uint8_3, name: RESULT_NAMES[out.uint8_3] ?? `result_${out.uint8_3}` };
}

// The Account field of any serialized transaction (used to tell a boot
// account's own transactions from incoming ones such as the faucet's).
export function transactionAccount(blobHex) {
  const b = Buffer.from(blobHex, "hex");
  const out = { stopAtAccount: true };
  walk(b, 0, { top: true, out });
  if (!out.account || out.account.length !== 20) throw new Error("no Account field");
  return Buffer.from(out.account);
}

// Minimal metadata for the mock ledger: TransactionIndex, an empty
// AffectedNodes array and TransactionResult.
export function mockMeta(index, resultCode) {
  const ti = Buffer.concat([Buffer.from([0x20, 0x1c]), Buffer.alloc(4)]);
  ti.writeUInt32BE(index, 2);
  return Buffer.concat([ti, Buffer.from([0xf8, 0xf1, 0x03, 0x10, resultCode])]).toString("hex").toUpperCase();
}
