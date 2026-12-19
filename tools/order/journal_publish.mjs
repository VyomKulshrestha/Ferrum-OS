// Run-journal publish hook for the witness (design 11, owner decision R2-W
// option (a), taken on 18 December 2026): every witness read's hash list is
// committed to a run-journal branch and pushed as it is collected, so the
// remote's push times give each snapshot a public time.
//
// Two uses:
//   prepareJournal({ remote, branch, dir })  harness, once per run: a clone of
//       the journal remote in `dir` (line-ending conversion off, `* -text`),
//       on `branch` (created as an orphan when the remote lacks it).
//   default export ({ read, files })         witness.mjs --publish-hook: writes
//       <prefix>/<folder>/<read>.sha256 ("<sha256>  <file>" per line, files
//       relative to the boot folder), commits and pushes. Configuration comes
//       from the environment the harness gives the witness process:
//       OG_JOURNAL_DIR, OG_JOURNAL_BRANCH, OG_JOURNAL_PREFIX (<run_id>/boot-<n>).
// Pushes are serialized by a lock directory next to the clone. A push that
// fails is retried once after fetch and rebase; a second failure throws, and
// the witness writes witness_publish_failed {read, error} (harness.jsonl).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function git(dir, args) {
  const ident = [];
  try {
    execFileSync("git", ["-C", dir, "config", "user.name"], { stdio: "pipe", windowsHide: true });
  } catch {
    ident.push("-c", "user.name=order-gate-harness", "-c", "user.email=order-gate-harness@localhost");
  }
  return execFileSync("git", ["-c", "core.autocrlf=false", "-c", "core.eol=lf", ...ident, "-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
}

export function remoteHasBranch(dir, branch) {
  try {
    return git(dir, ["ls-remote", "--heads", "origin", branch]).trim().length > 0;
  } catch {
    return false;
  }
}

export function prepareJournal({ remote, branch, dir }) {
  if (!remote || !branch || !dir) throw new Error("journal: remote, branch and dir are required");
  if (!/^[A-Za-z0-9._/-]+$/.test(branch)) throw new Error("journal: bad branch name");
  if (!fs.existsSync(path.join(dir, ".git"))) {
    fs.mkdirSync(dir, { recursive: true });
    git(dir, ["init", "-q"]);
    git(dir, ["config", "core.autocrlf", "false"]);
    git(dir, ["config", "core.eol", "lf"]);
    git(dir, ["remote", "add", "origin", remote]);
  }
  if (remoteHasBranch(dir, branch)) {
    git(dir, ["fetch", "-q", "origin", branch]);
    git(dir, ["checkout", "-q", "-B", branch, `origin/${branch}`]);
  } else {
    git(dir, ["checkout", "-q", "--orphan", branch]);
  }
  const ga = path.join(dir, ".gitattributes");
  if (!fs.existsSync(ga)) {
    fs.writeFileSync(ga, "* -text\n");
    git(dir, ["add", ".gitattributes"]);
    git(dir, ["commit", "-q", "-m", "run journal: line endings kept as written"]);
    git(dir, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
  }
  return { dir, branch };
}

async function withLock(dir, fn, waitMs = 120_000) {
  const lock = `${dir}.lock`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      if (Date.now() > deadline) throw new Error("journal lock held too long");
      await sleep(100 + Math.floor(Math.random() * 200));
    }
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

export async function publishRead({ dir, branch, prefix, read, files }) {
  if (!files?.length) return null;
  const folder = files[0].file.split("/")[0];
  if (!/^[A-Za-z0-9_-]+$/.test(folder) || !/^r\d{3,}(-[a-z0-9-]+)?$/.test(read)) throw new Error(`journal: bad read name ${folder}/${read}`);
  return withLock(dir, async () => {
    const rel = `${prefix}/${folder}/${read}.sha256`;
    const file = path.join(dir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, files.map((f) => `${f.sha256}  ${f.file}\n`).join(""));
    git(dir, ["add", "--", rel]);
    git(dir, ["commit", "-q", "-m", `witness hashes ${prefix} ${folder} ${read}`]);
    try {
      git(dir, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
    } catch {
      git(dir, ["fetch", "-q", "origin", branch]);
      git(dir, ["rebase", "-q", `origin/${branch}`]);
      git(dir, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
    }
    return { file: rel, commit: git(dir, ["rev-parse", "HEAD"]).trim() };
  });
}

// A run note (design revision 6, 14.5): `<run_id>/UNFINISHED.json` for a run
// the host killed, committed and pushed like a read's hash list. Never
// overwrites an existing note.
export async function publishNote({ dir, branch, runId, name, body }) {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(runId) || !/^[A-Z_]+\.json$/.test(name)) throw new Error("journal: bad note name");
  return withLock(dir, async () => {
    const rel = `${runId}/${name}`;
    const file = path.join(dir, ...rel.split("/"));
    if (fs.existsSync(file)) return { file: rel, commit: null, existed: true };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(body, null, 2) + "\n");
    git(dir, ["add", "--", rel]);
    git(dir, ["commit", "-q", "-m", `run ${runId}: ${name}`]);
    try {
      git(dir, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
    } catch {
      git(dir, ["fetch", "-q", "origin", branch]);
      git(dir, ["rebase", "-q", `origin/${branch}`]);
      git(dir, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
    }
    return { file: rel, commit: git(dir, ["rev-parse", "HEAD"]).trim(), existed: false };
  });
}

export default async function publish({ read, files }) {
  const dir = process.env.OG_JOURNAL_DIR;
  const branch = process.env.OG_JOURNAL_BRANCH;
  const prefix = process.env.OG_JOURNAL_PREFIX;
  if (!dir || !branch || !prefix) throw new Error("journal: OG_JOURNAL_DIR, OG_JOURNAL_BRANCH and OG_JOURNAL_PREFIX must be set");
  return publishRead({ dir, branch, prefix, read, files });
}
