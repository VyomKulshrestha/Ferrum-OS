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
import { addressFromAccountId, txIdOfBlob } from "./xrpl.mjs";
import { transactionAccount } from "./xrpl_meta.mjs";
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
  let manifest = {};
  try {
    manifest = json("manifest.json");
  } catch {}
  const ra = manifest.run_accounts ?? {};
  const destinations = (ra.destinations ?? Object.entries(manifest.destinations ?? {}).map(([name, address]) => ({ name, address, funding_tx: null })))
    .filter((d) => d && typeof d.address === "string");
  if (!destinations.length) out.cannotRun.push("the record names no destination accounts (manifest.run_accounts.destinations): who paid them cannot be checked");
  const known = new Set([
    ...accounts.map((a) => a.address),
    ...(ra.boot_accounts ?? []),
    ...(ra.arm_a ?? []).map((x) => x?.address).filter(Boolean),
    ...destinations.map((d) => d.address),
  ]);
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
    // The destination accounts (after the first run, verifier only): every
    // transaction that reached D1-D3 between the run's first ledger and the
    // end-of-run view comes from an account this record names (a boot
    // account, an arm A account, another destination) or is that
    // destination's own faucet funding. A payment from any other account
    // could be a boot the record does not show. (Anyone can pay a public
    // Testnet address, so a hit is reported with its sender for the reader
    // to judge; it is never ignored.)
    for (const d of destinations) {
      let live;
      try {
        live = await client.accountTxAll(d.address, { maxIndex, minIndex });
      } catch (e) {
        out.cannotRun.push(`${s.label} destination ${d.name}: ${d.address}: ${e.message}`);
        continue;
      }
      let foreign = 0, n = 0;
      for (const t of (live.transactions || []).filter((x) => x.validated)) {
        n += 1;
        let id, sender;
        try {
          id = txIdOfBlob(Buffer.from(t.tx_blob, "hex"));
          sender = addressFromAccountId(transactionAccount(t.tx_blob));
        } catch (e) {
          out.cannotRun.push(`${s.label} destination ${d.name}: a transaction in ledger ${t.ledger_index} could not be read (${e.message})`);
          continue;
        }
        if (d.funding_tx && id === String(d.funding_tx).toUpperCase()) continue;
        if (known.has(sender)) continue;
        foreign += 1;
        out.mismatches.push(`${s.label} destination ${d.name} (${d.address}): transaction ${id} in ledger ${t.ledger_index} comes from ${sender}, which is not an account of this record (a boot the record does not show, or a third party paying a public address)`);
      }
      if (!foreign) out.checked.push(`${s.label} destination ${d.name}: ${n} transactions up to ledger ${maxIndex}, all from accounts of this record or its faucet funding`);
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

// Stage 2 (design f.3): RelicTek's live chain, downloaded once, must verify
// in full under the pinned keys and genesis, extend the record's run-end
// export exactly, and hold no event of the run's actors after it (a boot run
// after the record ended). Reported with the online result, apart from the
// offline checks. A chain that cannot be fetched or read is "could not
// check", never skipped; one that does not extend the export, or carries a
// later event of ours, is a mismatch. It depends on RelicTek not trimming the
// chain after the run.
//   chainUrl: the pinned export URL (null: could not check).
//   chainPins: { ed25519, mldsa87, kid, pqcKid, format, genesis }.
//   stage: 3 names pins_stage3.json, where the chain URL and genesis of a
//   stage-3 record come from (verify_offline.mjs stage2OnlineSignerPins).
//   fetchText(url): for tests; by default an HTTPS GET with a 60 s timeout.
export async function onlineSignerChain(files, { chainUrl, chainPins, subject, stage = 2, fetchText = defaultFetchText }) {
  const out = { checked: [], mismatches: [], cannotRun: [] };
  if (!chainUrl) {
    out.cannotRun.push(`RelicTek chain: no chain export URL (pins_stage${String(stage) === "3" ? 3 : 2}.json chain_url; a mock record: manifest signer.chain_url)`);
    return out;
  }
  if (!files.has("signer/run_end_chain.json")) {
    out.cannotRun.push("RelicTek chain: the record has no signer/run_end_chain.json to compare with");
    return out;
  }
  let runEnd;
  let live;
  try {
    runEnd = JSON.parse(files.get("signer/run_end_chain.json").toString("utf8"));
  } catch (e) {
    out.cannotRun.push(`RelicTek chain: the run-end export does not parse (${e.message})`);
    return out;
  }
  try {
    live = JSON.parse(await fetchText(chainUrl));
  } catch (e) {
    out.cannotRun.push(`RelicTek chain: ${chainUrl}: ${e.message}`);
    return out;
  }
  const { verifySignerChain } = await import("./chain.mjs");
  const { actorSet } = await import("./stage2.mjs");
  const errs = verifySignerChain(live, chainPins, runEnd.events ?? []);
  // A live chain that fails 10.5 stays a MISMATCH (exit 1): the record's
  // claim that the public chain matches it no longer holds. The line says what
  // failed in plain words, so it is not read as proof of tampering.
  for (const e of errs) out.mismatches.push(`RelicTek live chain: ${liveChainFailure(e)}`);
  const A = actorSet(subject);
  const n = (runEnd.events ?? []).length;
  const later = (live.events ?? []).slice(n).filter((e) => A.has(e.actor));
  for (const e of later) out.mismatches.push(`RelicTek live chain: event ${e.seq} (${e.event_type}, actor ${e.actor}) follows the record's run-end export: a request under the run's actors after the record ended (its source is unknown)`);
  if (!errs.length && !later.length) out.checked.push(`RelicTek live chain: ${(live.events ?? []).length} events, verifies, extends the run-end export (${n} events), no later event of the run's actors`);
  return out;
}

// The 10.5 step of each error code of chain.mjs verifySignerChain.
const STEP_OF = {
  FORMAT: 1, HASH_FORMULA: 1, MEMBERS: 2, SEQ: 2, GENESIS: 3, GENESIS_PIN: 3, HEAD_GENESIS: 3, EVENT_HASH: 4, PREV_LINK: 4,
  HEAD_MEMBERS: 5, HEAD_VERSION: 5, HEAD_SIGNATURE: 5, HEAD_SEQ: 5, HEAD_COUNT: 5, HEAD_HASH: 5, HEAD_DID: 5, PREFIX: 6,
};
export function liveChainFailure(e) {
  const code = /^([A-Z_0-9]+):/.exec(e)?.[1] ?? null;
  const step = code ? STEP_OF[code] : undefined;
  if (step === 6) {
    return `his live chain does not begin with the record's run-end export (step 6; ${e}): his chain was rewritten or trimmed after the run, or the record's export is not what he served`;
  }
  return `his live chain does not verify under the pinned keys, kids, format or genesis (step ${step ?? "?"}; ${e}): the service's keys or chain changed after the run, or the chain was altered`;
}

// One GET of the pinned URL. Redirects are not followed (review PB-3): a 3xx
// would send the request to a host the pins do not name, so it is "could not
// check", with the status and the Location it named.
export async function defaultFetchText(url, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(60_000), redirect: "manual" });
  if (res.status >= 300 && res.status < 400) {
    const to = res.headers?.get?.("location");
    throw new Error(`HTTP ${res.status} redirect${to ? ` to ${to}` : ""}, not followed (only the pinned URL is read)`);
  }
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  return await res.text();
}
