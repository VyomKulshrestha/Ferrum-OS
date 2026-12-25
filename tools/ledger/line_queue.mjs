// Stage 3: record lines that are never dropped (host review, B1).
//
// A line that cannot be written (EBUSY from a scanner, a full disk) stays in
// the queue and is tried again before the next one, so the order holds and a
// passing fault loses nothing. The caller hears of every failure and stops the
// run; push() itself never throws, so the relay still answers the guest.
import fs from "node:fs";

export class LineQueue {
  // write(line): throws when the line was not written. onFailure(error).
  constructor(write, onFailure = () => {}) {
    Object.assign(this, { write, onFailure, waiting: [] });
  }
  push(line) {
    this.waiting.push(line);
    return this.flush();
  }
  // True once nothing waits.
  flush() {
    while (this.waiting.length) {
      try {
        this.write(this.waiting[0]);
      } catch (e) {
        this.onFailure(e);
        return false;
      }
      this.waiting.shift();
    }
    return true;
  }
}

// Appends whole lines to `file`: what a failed write left behind is cut off,
// at the latest before the line is written again.
export function lineWriter(file) {
  let cutTo = null;
  const cut = () => {
    if (cutTo !== null && fs.existsSync(file)) fs.truncateSync(file, cutTo);
    cutTo = null;
  };
  return (text) => {
    cut();
    const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
    try {
      fs.appendFileSync(file, text);
    } catch (e) {
      cutTo = size;
      try {
        cut();
      } catch {}
      throw e;
    }
  };
}
