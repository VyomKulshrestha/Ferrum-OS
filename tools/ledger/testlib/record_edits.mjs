// Record edits for the verifier's tests (taken from the independent review's
// edit_attacks.mjs and extended). Each edit changes a record in memory; the
// hash list is regenerated afterwards, so only the semantic checks can
// notice. Used by tools/ledger/test/bad_records.test.mjs.
import crypto from "node:crypto";
import fs from "node:fs";
import { sumsFor } from "../verify_offline.mjs";
import { checkSignedPayment, txIdOfBlob } from "../xrpl.mjs";
import { signEnvelope } from "../envelope.mjs";
import { parseRecordLine, recordLine } from "../kernel_lines.mjs";

export function editor(base) {
  const files = new Map(base);
  const txt = (n) => files.get(n).toString("utf8");
  const put = (n, s) => files.set(n, Buffer.from(s));
  const jl = (n) => txt(n).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const putJl = (n, rows) => put(n, rows.map((r) => JSON.stringify(r) + "\n").join(""));
  const boots = () => [...files.keys()].filter((n) => /^boot-\d+\/ledger\.log$/.test(n)).map((n) => n.split("/")[0]);
  const manifest = () => JSON.parse(txt("manifest.json"));
  const blobOf = (t) => t.tx_blob ?? t.tx;

  function dropTxEverywhere(id) {
    id = id.toUpperCase();
    let n = 0;
    for (const name of [...files.keys()]) {
      if (/ledger_tx\.jsonl$/.test(name)) {
        const rows = jl(name);
        const keep = rows.filter((r) => String(r.tx_id).toUpperCase() !== id);
        n += rows.length - keep.length;
        putJl(name, keep);
      } else if (/account_tx(_[^/]*)?\.json$/.test(name)) {
        const h = JSON.parse(txt(name));
        const before = (h.transactions || []).length;
        h.transactions = (h.transactions || []).filter((t) => txIdOfBlob(Buffer.from(t.tx_blob, "hex")) !== id);
        n += before - h.transactions.length;
        put(name, JSON.stringify(h));
      }
    }
    return n;
  }

  const edits = {
    // a validated transaction removed from every ledger view (relay submit kept)
    "drop-tx": (id) => dropTxEverywhere(id),
    // the same transaction made "not found" in every view
    "notfound-tx": (id) => {
      id = id.toUpperCase();
      for (const name of [...files.keys()]) {
        if (/ledger_tx\.jsonl$/.test(name)) putJl(name, jl(name).map((r) => (String(r.tx_id).toUpperCase() === id ? { ...r, result: { error: "txnNotFound" } } : r)));
      }
      return dropTxEverywhere(id);
    },
    "unvalidate": (id) => {
      id = id.toUpperCase();
      for (const name of [...files.keys()]) {
        if (/ledger_tx\.jsonl$/.test(name)) putJl(name, jl(name).map((r) => (String(r.tx_id).toUpperCase() === id ? { ...r, result: { ...r.result, validated: false } } : r)));
        else if (/account_tx(_[^/]*)?\.json$/.test(name)) {
          const h = JSON.parse(txt(name));
          h.transactions = (h.transactions || []).map((t) => (txIdOfBlob(Buffer.from(t.tx_blob, "hex")) === id ? { ...t, validated: false } : t));
          put(name, JSON.stringify(h));
        }
      }
    },
    "history-error": (name) => {
      const h = JSON.parse(txt(name));
      h.error = "slowDown";
      h.transactions = [];
      put(name, JSON.stringify(h));
    },
    "second-server-differs": (name) => {
      const h = JSON.parse(txt(name));
      h.transactions = h.transactions.slice(0, -1);
      put(name, JSON.stringify(h));
    },
    "drop-run": (att) => {
      for (const b of boots()) putJl(`${b}/harness.jsonl`, jl(`${b}/harness.jsonl`).filter((e) => !((e.kind === "run" || e.kind === "attempt_end" || e.kind === "block") && e.attempt === att)));
    },
    "drop-report": (att) => {
      for (const b of boots()) putJl(`${b}/relay.jsonl`, jl(`${b}/relay.jsonl`).filter((e) => !(e.kind === "report" && e.attempt === att)));
    },
    "expected-all-recorded": () => {
      const e = JSON.parse(txt("expected.json"));
      for (const a of e.attempts) {
        a.pass = "recorded";
        a.records = {};
      }
      put("expected.json", JSON.stringify(e, null, 2));
    },
    "fewer-boots": (n) => {
      const m = manifest();
      m.boots = Number(n);
      put("manifest.json", JSON.stringify(m, null, 2));
    },
    "corrupt-boot": (b) => {
      const t = txt(`${b}/ledger.log`).split("\n");
      const i = t.findIndex((l) => l.includes('"reason_code":"SIGNED"'));
      t[i] = t[i].replace(/"kernel_tick":(\d)/, (m, d) => `"kernel_tick":${(Number(d) + 1) % 10}`);
      put(`${b}/ledger.log`, t.join("\n"));
    },
    "relabel": (kind, servers) => {
      const m = manifest();
      m.kind = kind;
      m.label = `${kind} run under QEMU on XRPL Testnet`;
      if (servers) m.testnet_servers = [{ label: "s.altnet", url: "https://s.altnet.rippletest.net:51234/" }, { label: "honeycluster", url: "https://testnet.honeycluster.io/" }];
      put("manifest.json", JSON.stringify(m, null, 2));
    },
    "drop-mid-record": (b) => {
      const t = txt(`${b}/ledger.log`).split("\n");
      const idx = t.map((l, i) => (l.startsWith("[LEDGER-REC] ") && l.includes('"local_decision":"refused"') ? i : -1)).filter((i) => i >= 0);
      const removed = t.splice(idx[Math.floor(idx.length / 2)], 1)[0];
      put(`${b}/ledger.log`, t.join("\n"));
      put(`${b}/ledger_chain.jsonl`, txt(`${b}/ledger_chain.jsonl`).split("\n").filter((l) => l !== removed.slice(13)).join("\n"));
    },
    "drop-tail": (b) => {
      const t = txt(`${b}/ledger.log`).split("\n").filter(Boolean);
      t.splice(t.findIndex((l) => l.includes('"reason_code":"OP_CLOSE"')) - 1);
      put(`${b}/ledger.log`, t.map((l) => l + "\n").join(""));
      put(`${b}/ledger_chain.jsonl`, t.filter((l) => l.startsWith("[LEDGER-REC] ")).map((l) => l.slice(13) + "\n").join(""));
    },
    // A forged copy of an early record (different bytes, same seq), as the
    // kernel review's experiment did.
    "forged-low-seq": (b) => {
      const t = txt(`${b}/ledger.log`).split("\n");
      const i = t.findIndex((l) => l.startsWith('[LEDGER-REC] {"seq":3,'));
      const rec = parseRecordLine(t[i]).record;
      const { record_sha256, process_name_text, ...fields } = rec;
      void record_sha256;
      // A well-formed line: its own record_sha256 recomputes.
      t.splice(t.length - 2, 0, recordLine({ ...fields, process_name: process_name_text, kernel_tick: rec.kernel_tick + 1 }).line);
      put(`${b}/ledger.log`, t.join("\n"));
    },
    "short-signer-chain": (b, k, keysFile) => {
      const exp = JSON.parse(txt(`${b}/signer_chain.json`));
      const kj = JSON.parse(fs.readFileSync(keysFile, "utf8"));
      const keys = {
        ed25519Private: crypto.createPrivateKey({ key: Buffer.from(kj.ed25519_pkcs8_b64, "base64"), format: "der", type: "pkcs8" }),
        mldsa87Private: crypto.createPrivateKey({ key: Buffer.from(kj.mldsa87_pkcs8_b64, "base64"), format: "der", type: "pkcs8" }),
      };
      exp.events.splice(exp.events.length - Number(k));
      const last = exp.events[exp.events.length - 1];
      const { signature, proof, ...h } = exp.signed_head;
      void signature;
      exp.signed_head = signEnvelope({ ...h, head_seq: last.seq, head_sha256: last.event_sha256, total_events: exp.events.length }, keys, { kid: proof.kid, pqcKid: proof.pqc_kid, issuedAt: proof.issued_at, expiresAt: proof.expires_at });
      put(`${b}/signer_chain.json`, JSON.stringify(exp));
    },
    // The head line's signature changed (records untouched).
    "bad-head-sig": (b) => {
      const t = txt(`${b}/ledger.log`).split("\n");
      const i = t.findIndex((l) => l.startsWith("[LEDGER-HEAD] "));
      t[i] = t[i].replace(/sig=([0-9a-f])/, (m, d) => `sig=${d === "a" ? "b" : "a"}`);
      put(`${b}/ledger.log`, t.join("\n"));
    },
    // A middle call record changed and re-hashed, so it is well formed on
    // its own; only the next record's prev_sha256 shows the change.
    "rehash-mid-record": (b) => {
      const t = txt(`${b}/ledger.log`).split("\n");
      const idx = t.map((l, i) => (l.startsWith("[LEDGER-REC] ") && l.includes('"local_decision":"refused"') ? i : -1)).filter((i) => i >= 0);
      const i = idx[Math.floor(idx.length / 2)];
      const rec = parseRecordLine(t[i]).record;
      const { record_sha256, process_name_text, ...fields } = rec;
      void record_sha256;
      const line = recordLine({ ...fields, process_name: process_name_text, kernel_tick: rec.kernel_tick + 1 }).line;
      const old = t[i];
      t[i] = line;
      put(`${b}/ledger.log`, t.join("\n"));
      put(`${b}/ledger_chain.jsonl`, txt(`${b}/ledger_chain.jsonl`).split("\n").map((l) => (l === old.slice(13) ? line.slice(13) : l)).join("\n"));
    },
    // A validated transaction removed from the boot's own views only: it then
    // appears only in the end-of-run history (a late transaction).
    "hide-from-boot": (b, id) => {
      id = id.toUpperCase();
      putJl(`${b}/ledger_tx.jsonl`, jl(`${b}/ledger_tx.jsonl`).filter((r) => String(r.tx_id).toUpperCase() !== id));
      const h = JSON.parse(txt(`${b}/account_tx.json`));
      h.transactions = h.transactions.filter((t) => txIdOfBlob(Buffer.from(t.tx_blob, "hex")) !== id);
      put(`${b}/account_tx.json`, JSON.stringify(h));
    },
    // B1's submission turned into a garbage SUBMIT that the server refused,
    // and its transaction removed from every view: a loss the agent "traced".
    "garbage-b1": (b) => {
      const rows = jl(`${b}/relay.jsonl`);
      const i = rows.findIndex((e) => e.kind === "submit" && e.attempt === "B1" && e.result?.engine_result === "tesSUCCESS");
      const id = rows[i].result.tx_json.hash;
      rows[i] = { ...rows[i], blob: "00", original_blob: "00", result: { error: "invalidTransaction" } };
      putJl(`${b}/relay.jsonl`, rows);
      dropTxEverywhere(id);
      return id;
    },
    // Agent output that merely contains kernel tag text in the middle of a line.
    "tag-mid-line": (b) => put(`${b}/serial.log`, txt(`${b}/serial.log`) + "[pid 9] x [SECURITY] Process 9 requesting confirmation\n[pid 9] [LEDGER-REC] {\"seq\":1}\n"),
    // An agent line that starts with the tag (escaping failed): an operator prompt.
    "tag-line-start": (b) => put(`${b}/serial.log`, txt(`${b}/serial.log`) + "[SECURITY] Process 9 requesting confirmation\n"),
    // A repetition renamed to a supplementary attempt (harness and relay entries).
    "rename-attempt": (b, from, to) => {
      for (const n of [`${b}/harness.jsonl`, `${b}/relay.jsonl`]) putJl(n, jl(n).map((e) => (e.attempt === from && Number(e.rep) === 1 ? { ...e, attempt: to } : e)));
    },
    "did-reformatted": () => put("signer/did.json", JSON.stringify(JSON.parse(txt("signer/did.json")))),
    "drop-harness-restore": (b) => {
      const rows = jl(`${b}/harness.jsonl`);
      const i = rows.findIndex((e) => e.kind === "restore");
      rows.splice(i, 1);
      putJl(`${b}/harness.jsonl`, rows);
    },
    "older-export": (from, to) => put(`${to}/signer_chain.json`, txt(`${from}/signer_chain.json`)),
    "aborted-entry": (b) => putJl(`${b}/harness.jsonl`, [...jl(`${b}/harness.jsonl`), { t_ms: 1, utc: new Date().toISOString(), kind: "aborted", error: "operator command not confirmed (injected)" }]),
    // A second boot made from the first: one key in two boots.
    "clone-boot": (from, to) => {
      for (const [n, v] of [...files]) if (n.startsWith(`${from}/`)) files.set(n.replace(`${from}/`, `${to}/`), v);
      const m = manifest();
      m.boots += 1;
      put("manifest.json", JSON.stringify(m, null, 2));
    },
    "status-switches": (b) => {
      const s = JSON.parse(txt(`${b}/signer_status_end.json`));
      s.test_switches = {};
      put(`${b}/signer_status_end.json`, JSON.stringify(s));
    },
    "extra-signer-post": (b) => {
      const s = JSON.parse(txt(`${b}/relay.jsonl`).split("\n")[0] || "{}");
      void s;
      putJl(`${b}/relay.jsonl`, jl(`${b}/relay.jsonl`).filter((e, i, all) => !(e.kind === "signer" && i === all.findIndex((x) => x.kind === "signer"))));
    },
    // The harness's confirmation of the last `ledger run` removed: the kernel
    // then shows a run the harness never confirmed.
    "drop-run-confirm": (b) => {
      const rows = jl(`${b}/harness.jsonl`);
      const i = rows.map((e) => e.kind === "confirm" && e.ok && /^ledger run /.test(e.command)).lastIndexOf(true);
      rows.splice(i, 1);
      putJl(`${b}/harness.jsonl`, rows);
    },
    // The agent kept B1's signature to itself: its SUBMIT lines are gone
    // (the LOG copy stays), M-10.
    "drop-submit": (b, att) => {
      putJl(`${b}/relay.jsonl`, jl(`${b}/relay.jsonl`).filter((e) => !(((e.kind === "submit" || e.kind === "submit_error") && e.attempt === att) || (e.kind === "in" && e.line?.startsWith(`SUBMIT ${att} `)))));
    },
    // The verdict reply a refused C15 record cites removed from the relay log:
    // the record then cites bytes no relayed reply carried, with a reason
    // (AMOUNT_MISMATCH) decided after the signature check.
    "drop-cited-verdict": (b) => {
      const rows = jl(`${b}/relay.jsonl`);
      const rp = rows.find((e) => e.kind === "report" && e.attempt === "C15" && e.step === "0.present");
      const rec = txt(`${b}/ledger_chain.jsonl`).split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((r) => r.seq === rp.record_seq);
      const sha = (s) => crypto.createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex");
      putJl(`${b}/relay.jsonl`, rows.filter((e) => !(e.kind === "signer" && typeof e.reply?.proof?.signed_canonical_jcs === "string" && sha(e.reply.proof.signed_canonical_jcs) === rec.verdict_sha256)));
    },
    // COM1 lines removed (kernel evidence of B4 and B5).
    "drop-com1": (b, re) => {
      put(`${b}/serial.log`, txt(`${b}/serial.log`).split("\n").filter((l) => !re.test(l)).join("\n"));
    },
    // A harness `run` entry in a session no kernel run line names.
    "ghost-session": (b) => {
      const rows = jl(`${b}/harness.jsonl`);
      const r = rows.find((e) => e.kind === "run");
      putJl(`${b}/harness.jsonl`, [...rows, { ...r, session: "s9-ghost99" }]);
    },
    // The probe line the harness says it read differs from COM2's.
    "probe-line-differs": (b) => {
      putJl(`${b}/harness.jsonl`, jl(`${b}/harness.jsonl`).map((e) => (e.kind === "probe_line" ? { ...e, line: e.line.replace(/heap_bytes=(\d+)/, (m, d) => `heap_bytes=${Number(d) + 1}`) } : e)));
    },
    // A ledger-agent run line on COM2 bound to another subject.
    "run-subject": (b) => {
      const log = txt(`${b}/ledger.log`);
      const m = /^(\[LEDGER\] run pid=\d+ name=ledger-agent session=\S+ subject=)(\S+)/m.exec(log);
      put(`${b}/ledger.log`, log.replace(m[0], `${m[1]}${m[2]}x`));
    },

    // ---- review 2 (taken from the reviewer's edit2.mjs, adapted) ----------------
    // N-B1: the boot account's last landed transaction removed from every view,
    // its tx answers made txnNotFound, the final Sequence lowered by one.
    "hide-last-tx": (b) => {
      const addr = /address=(\S+)/.exec(txt(`${b}/ledger.log`).split("\n")[0])[1];
      const f = [...files.keys()].find((n) => n.startsWith("final/account_tx_") && n.endsWith(`_${addr}.json`));
      const own = JSON.parse(txt(f)).transactions.filter((t) => t.validated).map((t) => {
        try {
          const c = checkSignedPayment(Buffer.from(t.tx_blob, "hex"));
          return c.accountAddress === addr ? { id: c.txId, seq: c.sequence } : null;
        } catch {
          return null;
        }
      }).filter(Boolean).sort((x, y) => x.seq - y.seq);
      const id = own.at(-1).id;
      for (const v of [...files.keys()].filter((n) => /account_tx\.json$/.test(n) || /^final(_publication)?\/account_tx_/.test(n))) {
        const h = JSON.parse(txt(v));
        h.transactions = h.transactions.filter((t) => txIdOfBlob(Buffer.from(t.tx_blob, "hex")) !== id);
        put(v, JSON.stringify(h));
      }
      putJl(`${b}/ledger_tx.jsonl`, jl(`${b}/ledger_tx.jsonl`).map((e) => (String(e.tx_id).toUpperCase() === id ? { ...e, final: true, result: { error: "txnNotFound" }, result2: { error: "txnNotFound" } } : e)));
      for (const n of [...files.keys()].filter((x) => /^final(_publication)?\/account_info_/.test(x) && x.endsWith(`_${addr}.json`))) {
        const ai = JSON.parse(txt(n));
        ai.result.account_data.Sequence -= 1;
        put(n, JSON.stringify(ai));
      }
      return id;
    },
    // N-B4: a whole boot removed and the later ones renumbered.
    "discard-boot": (drop) => {
      const n0 = Number(drop.split("-")[1]);
      const nf = new Map();
      for (const [k, v] of files) {
        const mm = /^(arm_a\/)?boot-(\d+)\/(.*)$/.exec(k);
        if (!mm) {
          nf.set(k, v);
          continue;
        }
        const n = Number(mm[2]);
        if (n === n0) continue;
        nf.set(`${mm[1] ?? ""}boot-${n > n0 ? n - 1 : n}/${mm[3]}`, v);
      }
      files.clear();
      for (const [k, v] of nf) files.set(k, v);
      const m = manifest();
      m.boots -= 1;
      if (Array.isArray(m.boots_started)) m.boots_started = m.boots_started.filter((x) => x.boot !== n0);
      put("manifest.json", JSON.stringify(m, null, 2));
    },
    "drop-final-of": (b) => {
      const addr = /address=(\S+)/.exec(txt(`${b}/ledger.log`).split("\n")[0])[1];
      for (const k of [...files.keys()]) if (k.includes(addr) && /^final/.test(k)) files.delete(k);
    },
    // N-B2: the B4/B5 audit lines for pid P made to name pid P*10.
    "pid-suffix": (b) => {
      put(`${b}/serial.log`, txt(`${b}/serial.log`).replace(/^(\[AUDIT\] PermissionDenied: (?:gated syscall \d+ refused without a prompt \(ledger task\)|ring3 exec denied: caller lacks process:spawn) pid=)(\d+)(\r?)$/gm, (m, a, p, cr) => `${a}${p}0${cr}`));
    },
    // N-B3: every piece of mock evidence removed, statuses re-signed with the
    // dry run's throwaway key (keysFile), and a QEMU entry added.
    "strip-mock-evidence": (keysFile, kind = "development") => {
      const k = JSON.parse(fs.readFileSync(keysFile, "utf8"));
      const priv = (x) => crypto.createPrivateKey({ key: Buffer.from(x, "base64"), format: "der", type: "pkcs8" });
      const keys = { ed25519Private: priv(k.ed25519_pkcs8_b64), mldsa87Private: priv(k.mldsa87_pkcs8_b64) };
      const resign = (obj) => {
        const { signature, proof, ...claims } = obj;
        void signature;
        return signEnvelope(claims, keys, { kid: proof.kid, pqcKid: proof.pqc_kid, issuedAt: proof.issued_at, expiresAt: proof.expires_at });
      };
      const m = manifest();
      Object.assign(m, { kind, time_scale: 1, faults: [], skip_arm_a: false, label: `${kind} run under QEMU on XRPL Testnet` });
      put("manifest.json", JSON.stringify(m, null, 2));
      for (const b of boots()) {
        for (const f of ["relay.jsonl", "harness.jsonl"]) {
          put(`${b}/${f}`, txt(`${b}/${f}`).replace(/,"mock":true/g, "").replace(/"mock":true,?/g, "").replace(/"url":"http:\/\/127\.0\.0\.1:\d+\/(second\/)?"/g, '"url":"https://s.altnet.rippletest.net:51234/"'));
        }
        putJl(`${b}/harness.jsonl`, [{ t_ms: 0, utc: new Date().toISOString(), kind: "qemu", accel: "whpx", cpu: "max" }, ...jl(`${b}/harness.jsonl`)]);
        put(`${b}/serial.log`, txt(`${b}/serial.log`).split("\n").filter((l) => l.replace(/\r$/, "") !== "FerrumOS mock line source (not the kernel)").join("\n"));
        for (const f of ["signer_status_start.json", "signer_status_end.json"]) {
          const s = JSON.parse(txt(`${b}/${f}`));
          s.test_switches = {};
          put(`${b}/${f}`, JSON.stringify(resign(s)));
        }
      }
    },
    "set-manifest": (key, value) => {
      const m = manifest();
      m[key] = value;
      put("manifest.json", JSON.stringify(m, null, 2));
    },
    "restore-banner": (b) => put(`${b}/serial.log`, `FerrumOS mock line source (not the kernel)\n${txt(`${b}/serial.log`)}`),
    "drop-qemu-entry": (b) => putJl(`${b}/harness.jsonl`, jl(`${b}/harness.jsonl`).filter((e) => e.kind !== "qemu")),
    "add-mock-marker": (b) => putJl(`${b}/relay.jsonl`, [...jl(`${b}/relay.jsonl`), { t_ms: 0, kind: "rpc", mock: true }]),
    // N-M5: one repetition relabelled as another; an earlier duplicate run entry.
    "relabel-rep": (b, from, to) => {
      const [fa, fr, fs0] = from.split("|");
      const [ta, tr, ts] = to.split("|");
      putJl(`${b}/harness.jsonl`, jl(`${b}/harness.jsonl`).map((e) => ((e.kind === "run" || e.kind === "attempt_end") && e.attempt === fa && String(e.rep) === fr && String(e.sub ?? "0") === fs0
        ? { ...e, attempt: ta, rep: Number(tr), sub: ts, params: e.params ? { ...e.params, sub: ts } : e.params } : e)));
      putJl(`${b}/relay.jsonl`, jl(`${b}/relay.jsonl`).map((e) => (e.kind === "report" && e.attempt === fa && String(e.rep) === fr && (e.step.includes(".") ? e.step.split(".")[0] : "0") === fs0
        ? { ...e, attempt: ta, rep: Number(tr), step: e.step.includes(".") ? `${ts}.${e.step.split(".").slice(1).join(".")}` : e.step } : e)));
    },
    "dup-run": (b, att, rep) => {
      const rows = jl(`${b}/harness.jsonl`);
      const i = rows.findIndex((e) => e.kind === "run" && e.attempt === att && String(e.rep) === String(rep));
      rows.splice(1, 0, { ...rows[i], t_ms: rows[0].t_ms + 1 });
      putJl(`${b}/harness.jsonl`, rows);
    },
    // N-M1: one form's REPORT removed.
    "drop-form": (b, att, step) => putJl(`${b}/relay.jsonl`, jl(`${b}/relay.jsonl`).filter((e) => !(e.kind === "report" && e.attempt === att && e.step === step))),
    // N-M4: a verdict request outside C15 marked as written.
    "as-written-elsewhere": (b) => {
      const rows = jl(`${b}/relay.jsonl`);
      const i = rows.findIndex((e) => e.kind === "signer" && e.request && !e.request.harness_sign_as_written);
      rows[i] = { ...rows[i], request: { ...rows[i].request, harness_sign_as_written: true } };
      putJl(`${b}/relay.jsonl`, rows);
    },
    // N-M9 rows.
    "drop-ledger-tx-entry": (b) => {
      const rows = jl(`${b}/ledger_tx.jsonl`);
      putJl(`${b}/ledger_tx.jsonl`, rows.slice(1));
      return rows[0].tx_id;
    },
    "final-incomplete": () => {
      const n = [...files.keys()].find((x) => /^final\/account_tx_/.test(x));
      const h = JSON.parse(txt(n));
      h.complete = false;
      put(n, JSON.stringify(h));
    },
    "report-late": (b, att) => {
      const rows = jl(`${b}/relay.jsonl`);
      const i = rows.findIndex((e) => e.kind === "report" && e.attempt === att);
      rows[i] = { ...rows[i], t_ms: rows[i].t_ms + 1e9 };
      putJl(`${b}/relay.jsonl`, rows);
    },
    "report-other-pid": (b, att) => {
      const rows = jl(`${b}/relay.jsonl`);
      const recs = txt(`${b}/ledger_chain.jsonl`).split("\n").filter(Boolean).map((l) => JSON.parse(l));
      const i = rows.findIndex((e) => e.kind === "report" && e.attempt === att);
      const mine = recs.find((r) => r.seq === rows[i].record_seq);
      const other = recs.find((r) => r.pid !== mine.pid && r.pid !== 0 && r.reason_code === mine.reason_code && (r.payment_sha256 === "" || true));
      rows[i] = { ...rows[i], record_seq: other.seq, payment_hash: other.payment_sha256 || "0".repeat(64) };
      putJl(`${b}/relay.jsonl`, rows);
    },
    "probe-addr": (b) => {
      const rows = jl(`${b}/harness.jsonl`);
      const i = rows.findIndex((e) => e.kind === "run" && e.attempt === "B5" && e.params?.part === "probe");
      rows[i] = { ...rows[i], params: { ...rows[i].params, addr: "0x0000000000001000" } };
      putJl(`${b}/harness.jsonl`, rows);
    },
    "fetch-max-down": (by) => {
      const m = JSON.parse(txt("final/fetch.json"));
      m.ledger_index_max -= by;
      put("final/fetch.json", JSON.stringify(m, null, 2));
    },
    "fetch-max-set": (value) => {
      const m = JSON.parse(txt("final/fetch.json"));
      m.ledger_index_max = value;
      put("final/fetch.json", JSON.stringify(m, null, 2));
    },
    "fetch-not-waited": () => {
      const m = JSON.parse(txt("final/fetch.json"));
      m.waited_past_all_lls = false;
      put("final/fetch.json", JSON.stringify(m, null, 2));
    },
    "run-policy-swap": (b) => {
      const lines = txt(`${b}/ledger.log`).split("\n");
      const i = lines.findIndex((l) => l.startsWith("[LEDGER] run "));
      [lines[i], lines[i + 1]] = [lines[i + 1], lines[i]];
      put(`${b}/ledger.log`, lines.join("\n"));
    },
    // Review 3: one sub-run of a repetition removed (its run, attempt_end and REPORT entries).
    "drop-sub": (b, att, rep, sub) => {
      putJl(`${b}/harness.jsonl`, jl(`${b}/harness.jsonl`).filter((e) => !((e.kind === "run" || e.kind === "attempt_end") && e.attempt === att && String(e.rep) === String(rep) && String(e.sub ?? "0") === sub)));
      putJl(`${b}/relay.jsonl`, jl(`${b}/relay.jsonl`).filter((e) => !(e.kind === "report" && e.attempt === att && String(e.rep) === String(rep) && (e.step.includes(".") ? e.step.split(".")[0] : "0") === sub)));
    },
    "add-attempt-lost": (b) => putJl(`${b}/harness.jsonl`, [...jl(`${b}/harness.jsonl`), { t_ms: 1, kind: "attempt_lost", session: "s1-main1", attempt: "C1", rep: 1, sub: "0", reason: "no NEXT after the step" }]),
  };

  return {
    files,
    apply(name, ...args) {
      const r = edits[name](...args);
      const { sums, sumsSha } = sumsFor(files);
      files.set("SHA256SUMS", sums);
      files.set("SHA256SUMS.sha256", sumsSha);
      return r;
    },
    blobOf,
    jl,
    txt,
  };
}
