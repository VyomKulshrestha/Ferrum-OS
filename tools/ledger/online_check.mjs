// The online re-check (review 2, N-B1 (c); `verify_offline.mjs --online`).
//
// A record's ledger views are unsigned server replies the record's author
// saved. The public ledger is the witness that does not rest on the author:
// this re-fetches, from the two pinned Testnet servers, every boot account's
// history up to the ledger the record's end-of-run view was fetched to, and
// every transaction id the record names, and compares them with the record.
// It is meant to be run by a third party. It never skips: a server it cannot
// reach, or a reply it cannot read, makes the result "could not run".
import { XrplClient } from "./testnet.mjs";
import { txIdOfBlob } from "./xrpl.mjs";
import { parseBootLine, splitLines } from "./kernel_lines.mjs";

// files: the record (Map of path -> Buffer). servers: [{ label, url }] (the
// pins' servers). makeClient(server): an object with rpc() and accountTxAll(),
// for tests; by default a read-only XrplClient with the Testnet guard.
export async function onlineRecheck(files, servers, { makeClient = (s) => new XrplClient({ rpcUrl: s.url, readOnly: true, label: s.label }) } = {}) {
  const out = { checked: [], mismatches: [], cannotRun: [] };
  const json = (n) => JSON.parse(files.get(n).toString("utf8"));
  if (!files.has("final/fetch.json")) {
    out.cannotRun.push("no final/fetch.json in the record");
    return out;
  }
  const meta = json("final/fetch.json");
  const maxIndex = meta.ledger_index_max;
  let minIndex = null;
  try {
    minIndex = json("manifest.json").run_accounts?.first_validated_ledger ?? null;
  } catch {}
  if (minIndex === null) out.cannotRun.push("the record names no first ledger of the run (manifest.run_accounts): the servers' history depth cannot be checked");
  const boots = [...files.keys()].filter((n) => /^boot-\d+\/ledger\.log$/.test(n)).sort();
  const accounts = [];
  for (const n of boots) {
    const boot = parseBootLine(splitLines(files.get(n).toString("latin1"))[0] ?? "");
    if (boot) accounts.push({ dir: n.split("/")[0], address: boot.address });
  }
  const txIds = new Set();
  for (const n of [...files.keys()].filter((x) => /^boot-\d+\/ledger_tx\.jsonl$/.test(x))) {
    for (const l of files.get(n).toString("utf8").split("\n").filter(Boolean)) txIds.add(String(JSON.parse(l).tx_id).toUpperCase());
  }
  const idsOf = (h) => (h.transactions || []).filter((t) => t.validated).map((t) => `${txIdOfBlob(Buffer.from(t.tx_blob, "hex"))}@${t.ledger_index}`).sort();
  for (const s of servers) {
    let client;
    try {
      client = makeClient(s);
    } catch (e) {
      out.cannotRun.push(`${s.label}: ${e.message}`);
      continue;
    }
    for (const { dir, address } of accounts) {
      const saved = `final/account_tx_${s.label}_${address}.json`;
      if (!files.has(saved)) {
        // An unfunded (aborted) boot has no saved view; the ledger must hold nothing for it.
      }
      let live;
      try {
        // Review 3, R3-M2: a server whose history does not reach back to the
        // run's first ledger cannot answer (accountTxAll throws on a
        // complete_ledgers gap): "could not check", never a mismatch.
        live = await client.accountTxAll(address, { maxIndex, minIndex });
      } catch (e) {
        if (/actNotFound/.test(String(e.message)) && !files.has(saved)) {
          out.checked.push(`${s.label} ${dir}: ${address} does not exist on the ledger, as the record says`);
          continue;
        }
        out.cannotRun.push(`${s.label} ${dir}: ${address}: ${e.message}`);
        continue;
      }
      const want = files.has(saved) ? idsOf(json(saved)) : [];
      const got = idsOf(live);
      if (JSON.stringify(want) !== JSON.stringify(got)) {
        const extra = got.filter((x) => !want.includes(x));
        const missing = want.filter((x) => !got.includes(x));
        out.mismatches.push(`${s.label} ${dir}: ${address}: the ledger holds ${extra.length} transaction(s) the record does not (${extra.slice(0, 3).join(", ")}) and lacks ${missing.length} it shows (${missing.slice(0, 3).join(", ")})`);
      } else out.checked.push(`${s.label} ${dir}: ${address}: ${got.length} transactions up to ledger ${maxIndex}, as the record says`);
    }
    for (const id of txIds) {
      let r;
      try {
        r = await client.rpc("tx", { transaction: id, binary: true });
      } catch (e) {
        out.cannotRun.push(`${s.label}: tx ${id}: ${e.message}`);
        continue;
      }
      const recorded = [...files.keys()].filter((x) => /^boot-\d+\/ledger_tx\.jsonl$/.test(x))
        .flatMap((x) => files.get(x).toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)))
        .find((e) => String(e.tx_id).toUpperCase() === id);
      const recValidated = recorded?.result?.validated === true;
      if (r.validated === true && Number(r.ledger_index) <= maxIndex) {
        if (!recValidated) out.mismatches.push(`${s.label}: tx ${id} is validated in ledger ${r.ledger_index}, the record says it is not`);
      } else if (r.error === "txnNotFound" || r.validated === false || (r.validated === true && Number(r.ledger_index) > maxIndex)) {
        if (recValidated) out.mismatches.push(`${s.label}: tx ${id}: the record says validated, the ledger does not show it by ledger ${maxIndex}`);
        if (r.validated === true) out.mismatches.push(`${s.label}: tx ${id} landed in ledger ${r.ledger_index}, after the record's end-of-run view (${maxIndex})`);
      } else out.cannotRun.push(`${s.label}: tx ${id}: unreadable reply (${r.error ?? "no validated member"})`);
    }
  }
  return out;
}
