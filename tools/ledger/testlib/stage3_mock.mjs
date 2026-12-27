// A signer for stage-3 dry runs: the stand-in's imitation of service 2.4.0 on
// loopback, with keys made for this process and removed with it. Used by the
// tests and by the harness's `--mock --stage 3`. Never RelicTek's service.
//
// idempotency null: the stand-in of stage 2, under /api/v1.
// stage3Mock({ idempotency, ...StandinSigner options }) returns
// { signer, url, keys, options, redact, close }. `options` go to runHarness;
// its onMockLedger gives the signer the run's own mock ledger to read, as
// RelicTek's service reads the real Testnet. The rate limit is the real pair's
// proportion (120 to the pacer's 100) in the dry run's scaled window.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StandinSigner, keygen, loadKeys } from "../standin_signer.mjs";
import { AGREEMENTS_DRAFT_LINE } from "../stage3.mjs";

const LEDGER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Under the repository's target/, which git ignores, as keygen requires.
const DIR = path.resolve(LEDGER, "..", "..", "target", "stage3-mock");

export async function stage3Mock({ idempotency = {}, ...more } = {}) {
  const dir = path.join(DIR, `${process.pid}-${crypto.randomBytes(3).toString("hex")}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = (n) => path.join(dir, n);
  keygen({ keysFile: file("keys.json"), didOut: file("did.json") });
  const keys = loadKeys(file("keys.json"));
  fs.writeFileSync(file("harness_key.txt"), `${keys.harnessKey}\n`);
  fs.writeFileSync(file("agreements.txt"), `${AGREEMENTS_DRAFT_LINE}\nA dry run's stand-in for RelicTek's written agreement to reading 3; it says nothing about RelicTek.\n`);
  let ledger = null;
  const signer = new StandinSigner({
    keys, chainFile: file("chain.jsonl"), rpc: { validatedIndex: async () => ({ index: ledger ? ledger.validated : 1_000_000 }) }, rateLimit: 120, rateWindowMs: 3000, normaliseAmounts: true,
    serviceVersion: JSON.parse(fs.readFileSync(path.join(LEDGER, "pins_stage3.json"), "utf8")).service_version, idempotency, ...more,
  });
  const url = `http://127.0.0.1:${await signer.listen(0)}${signer.api}/sir/verdict`;
  return {
    signer, url, keys,
    options: { signerUrl: url, harnessKeyFile: file("harness_key.txt"), signerDid: file("did.json"), signerAgreements: file("agreements.txt"), onMockLedger: (l) => (ledger = l) },
    redact: (t) => String(t).split(keys.harnessKey).join("[REDACTED]"),
    close: async () => {
      signer.server.closeAllConnections();
      await signer.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
