// The guest's clock as the host sees it.
//
// Under WHPX the guest's tick counter runs slower than the host clock, by a
// factor that is not constant (kernel round 3: a 45 s guest sleep took 66 s;
// the first real-image run of this harness measured 0.677 ticks per host ms
// over 1,302 s). Everything the kernel measures in ticks (the 60,000-tick
// nonce window, the rate window of `ledger policy rate`, the agent's own
// sleeps) therefore lasts longer in wall time than its nominal length.
//
// The harness learns the guest clock from the kernel's own records: every
// `[LEDGER-REC]` line it reads on COM2 gives (host time first seen,
// kernel_tick). From these it estimates a LOW tick rate, and from that a low
// estimate of the guest's current tick. A low estimate is the safe side for
// every use here: the harness waits longer than needed, never shorter.
// The fastest 60 s window the seven development boots behind TIMING.s2WaitMs
// showed, in ticks per host ms. Stage 2's counted record has faster ones, up to
// 1.994, while the guest catches up after B5's first repetition; from arm C on
// no window of 3 s or more in it is faster than 0.727 (stage 3 review, B2).
export const FASTEST_TICKS_PER_MS = 1.265;

export class GuestClock {
  // nominalTicksPerMs: 1 for a real guest (1 tick = 1 ms), 1/scale for the
  // mock line source. margin: the measured rate is multiplied by it.
  constructor({ nominalTicksPerMs = 1, margin = 0.85, now = () => performance.now() } = {}) {
    Object.assign(this, { nominalTicksPerMs, margin, now });
    this.samples = []; // { t, tick }, in tick order
  }

  sample(tick, t = this.now()) {
    if (!Number.isFinite(tick) || tick <= 0) return;
    const last = this.samples.at(-1);
    if (last && tick <= last.tick) return;
    this.samples.push({ t, tick });
  }

  // Rate over the samples of the last `spanMs` of host time; null until the
  // samples span at least 1,000 ticks.
  rate(spanMs = 300_000) {
    const last = this.samples.at(-1);
    if (!last) return null;
    const first = this.samples.find((s) => last.t - s.t <= spanMs) ?? last;
    if (last.tick - first.tick < 1000 || last.t <= first.t) return null;
    return (last.tick - first.tick) / (last.t - first.t);
  }

  // The low rate used for every wait: the lower of the last 60 s and the
  // last 300 s, times the margin; half the nominal rate until measured.
  rateLow() {
    const r = [this.rate(60_000), this.rate(300_000)].filter((x) => x !== null);
    if (!r.length) return this.nominalTicksPerMs * 0.5;
    return Math.min(...r) * this.margin;
  }

  // A low estimate of the guest's tick now (null before the first record).
  tickNowLow(t = this.now()) {
    const last = this.samples.at(-1);
    if (!last) return null;
    return last.tick + Math.max(0, t - last.t) * this.rateLow();
  }

  // Host milliseconds until the guest has surely reached `tick`.
  msUntil(tick, t = this.now()) {
    const nowTick = this.tickNowLow(t);
    if (nowTick === null) return tick / this.rateLow();
    return Math.max(0, (tick - nowTick) / this.rateLow());
  }

  // The other side: the host milliseconds the guest needs at the very least to
  // reach `tick`, from the last record's exact tick and a HIGH rate: the higher
  // of the last 60 s and 300 s divided by the margin, never below
  // FASTEST_TICKS_PER_MS.
  msAtLeast(tick, t = this.now()) {
    const r = [this.rate(60_000), this.rate(300_000)].filter((x) => x !== null).map((x) => x / this.margin);
    const rate = Math.max(FASTEST_TICKS_PER_MS * this.nominalTicksPerMs, ...r);
    const last = this.samples.at(-1);
    return Math.max(0, last ? (tick - last.tick) / rate - (t - last.t) : tick / rate);
  }

  // The slowest and fastest 60 s windows of summary(), with where they lie
  // on this clock's host time (`now`): { min: { rate, from_t, to_t }, max }
  // or null before two samples span 60 s.
  extremes() {
    const s = this.samples;
    let min = null, max = null, j = 0;
    for (let i = 0; i < s.length; i++) {
      while (j < s.length && s[j].t - s[i].t < 60_000) j++;
      if (j >= s.length) break;
      const w = { rate: (s[j].tick - s[i].tick) / (s[j].t - s[i].t), from_t: s[i].t, to_t: s[j].t };
      if (!min || w.rate < min.rate) min = w;
      if (!max || w.rate > max.rate) max = w;
    }
    return min ? { min, max } : null;
  }

  // For the record: ticks per host ms, overall and over 60 s windows.
  summary() {
    const s = this.samples;
    if (s.length < 2) return { samples: s.length, ticks_per_host_ms: null };
    const overall = (s.at(-1).tick - s[0].tick) / (s.at(-1).t - s[0].t);
    const windows = [];
    let j = 0;
    for (let i = 0; i < s.length; i++) {
      while (j < s.length && s[j].t - s[i].t < 60_000) j++;
      if (j < s.length) windows.push((s[j].tick - s[i].tick) / (s[j].t - s[i].t));
    }
    windows.sort((a, b) => a - b);
    const r3 = (x) => (x === undefined ? null : Math.round(x * 1000) / 1000);
    return {
      samples: s.length, span_host_ms: Math.round(s.at(-1).t - s[0].t), span_ticks: s.at(-1).tick - s[0].tick,
      ticks_per_host_ms: r3(overall), window_60s_min: r3(windows[0]), window_60s_max: r3(windows.at(-1)), nominal_ticks_per_ms: this.nominalTicksPerMs,
    };
  }
}
