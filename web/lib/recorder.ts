// Beep-cued recording, same protocol as record_gesture.py:
// one high beep = GO (hold), two low beeps = STOP (relax), random hold times.
// Only [GO + reaction delay, STOP] becomes a training segment.
import type { Player } from "./engine";
import type { Rep, Session } from "./store";

let ctx: AudioContext | null = null;
function audio() {
  if (!ctx) ctx = new AudioContext();
  if (ctx.state === "suspended") void ctx.resume();
  return ctx;
}
function beep(freq: number, ms: number, when = 0) {
  const a = audio(), t = a.currentTime + when;
  const o = a.createOscillator(), g = a.createGain();
  o.frequency.value = freq;
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(0.35, t + 0.01);
  g.gain.setValueAtTime(0.35, t + ms / 1000 - 0.02);
  g.gain.linearRampToValueAtTime(0, t + ms / 1000);
  o.connect(g).connect(a.destination);
  o.start(t); o.stop(t + ms / 1000 + 0.02);
}
export const playGo = () => beep(1000, 250);
export const playStop = () => { beep(550, 150); beep(550, 150, 0.24); };
export const unlockAudio = () => { audio(); };

export interface RecOptions { countdown: number; reactionDelay: number; holdMin: number; holdMax: number; repInterval: number; repJitter: number; maxSeconds: number }
export const REC_DEFAULTS: RecOptions = { countdown: 2, reactionDelay: 0.3, holdMin: 1.5, holdMax: 5, repInterval: 3, repJitter: 0.5, maxSeconds: 60 };
export type CueKind = "idle" | "ready" | "go" | "hold" | "relax" | "done";

export class Recorder {
  private stopped = false;
  private wake: (() => void) | null = null;
  private o: RecOptions;
  constructor(private player: Player, opts: Partial<RecOptions>, private ui: {
    cue: (k: CueKind, text: string) => void; progress: (sec: number, max: number, reps: number) => void;
  }) { this.o = { ...REC_DEFAULTS, ...opts }; }

  stop() { this.stopped = true; this.wake?.(); }
  private wait(sec: number) {
    return new Promise<void>((res) => { const t = setTimeout(res, sec * 1000); this.wake = () => { clearTimeout(t); res(); }; });
  }

  async run({ subject, gesture, trial }: { subject: string; gesture: string; trial: number }): Promise<Session | null> {
    // Only a real band can be recorded: a CSV replay is old data, not you.
    const src = this.player.source;
    if (!src) throw new Error("The band isn't connected. Connect it on the Live tab first.");
    if (src.kind !== "ble") throw new Error("You can't record from a CSV replay. Stop the replay and connect a real band on the Live tab.");
    const sr = src.sr || 500, o = this.o, rest = gesture === "rest";
    const buf: number[] = [];
    let n = 0;
    let lost = false;
    const tap = (e: number[], a: number[]) => {
      // The band was swapped (e.g. a replay started) mid-recording: stop, and don't save it.
      if (this.player.source !== src) { if (!lost) { lost = true; this.stop(); } return; }
      buf.push(e[0], e[1], e[2], a[0], a[1], a[2]); n++;
    };

    for (let s = Math.ceil(o.countdown); s > 0 && !this.stopped; s--) { this.ui.cue("ready", `Get ready… ${s}`); await this.wait(1); }
    if (this.stopped) return null;

    const created = Date.now(), reps: Rep[] = [], maxN = Math.round(o.maxSeconds * sr);
    this.player.listeners.add(tap);
    const tick = setInterval(() => {
      // A band that disconnects sends no more samples, so check here too.
      if (this.player.source !== src && !lost) { lost = true; this.stop(); }
      this.ui.progress(n / sr, o.maxSeconds, reps.length);
    }, 100);
    try {
      if (rest) {
        reps.push({ go: n, stop: null });
        playGo(); this.ui.cue("hold", "REST — keep your arm relaxed and still");
        while (!this.stopped && n < maxN) await this.wait(0.1);
      } else {
        while (!this.stopped && n < maxN) {
          const hold = o.holdMin + Math.random() * (o.holdMax - o.holdMin);
          const rep: Rep = { go: n, stop: null, holdSec: hold };
          reps.push(rep);
          playGo(); this.ui.cue("go", `${gesture.toUpperCase()} — hold it!`);
          await this.wait(Math.min(hold, Math.max(0, (maxN - n) / sr)));
          if (this.stopped || n >= maxN - 1) break;
          rep.stop = n;
          playStop(); this.ui.cue("relax", "Relax");
          await this.wait(Math.min(o.repInterval + (Math.random() * 2 - 1) * o.repJitter, Math.max(0, (maxN - n) / sr)));
        }
      }
    } finally { clearInterval(tick); this.player.listeners.delete(tap); }
    if (lost || this.player.source !== src) throw new Error("The band changed while recording (disconnected, or a replay started). That try was not saved.");

    const rd = Math.round(o.reactionDelay * sr), segments: [number, number][] = [];
    reps.forEach((r, i) => {
      const start = Math.min(r.go + rd, n);
      let end = rest ? n : r.stop != null ? Math.min(r.stop, n) : Math.min(start + Math.round((r.holdSec ?? o.holdMax) * sr), n);
      if (i + 1 < reps.length) end = Math.min(end, reps[i + 1].go);
      if (end > start) segments.push([start, end]);
    });
    this.ui.cue("done", "Done");
    return {
      subject, gesture, trial, created, sr, n, data: new Float32Array(buf).buffer, segments, reps,
      mode: rest ? "continuous" : "reps", reactionDelay: o.reactionDelay, holdRange: rest ? null : [o.holdMin, o.holdMax],
      include: true, hasBeep: true, source: "recorded",
    };
  }
}
