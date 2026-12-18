// JSON Canonicalization Scheme (RFC 8785) for the values the ledger gate
// meets: objects, arrays, strings, finite numbers, true, false, null.
// Written for the host tools; independent of userland/ledger-core.
//
// RFC 8785 rules applied:
// - object members sorted by their names as UTF-16 code-unit sequences
//   (JavaScript's default string comparison does exactly that);
// - no whitespace;
// - strings serialized as ECMAScript JSON.stringify does (escapes only `"`,
//   `\` and control characters, `\u00xx` in lowercase hex), which is the
//   RFC's serialization;
// - numbers serialized with ECMAScript Number-to-String, again what
//   JSON.stringify does for finite numbers.
export function canonicalize(value) {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      if (/[\ud800-\udfff]/.test(value) && !value.isWellFormed()) throw new Error("lone surrogate in string");
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new Error("non-finite number");
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
      const keys = Object.keys(value).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(",")}}`;
    }
    default:
      throw new Error(`value of type ${typeof value} has no JSON form`);
  }
}

export const canonicalBytes = (value) => Buffer.from(canonicalize(value), "utf8");
