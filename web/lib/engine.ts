// Real-time pipeline for one band: sliding window -> model -> per-class
// threshold -> majority vote (asymmetric enter/hold, like gesture_controller.py)
// plus the arm pose (any number of user-defined poses, REST optional) from the 3-axis gravity
// direction and flick detection, ported from gesture_controller.py.
import type { GestureModel } from "./models";
import type { Source, Vec3 } from "./sources";
export type { Vec3 };

export interface EngineSettings {
  notchType: 0 | 1 | 2;
  threshold: number;
  classThresholds: Record<string, number>;
  inferStride: number;
  votes: number;
  votesNeeded: number;
  holdVotes: number;
  posEnterFrac: number;
  posExitFrac: number;
  serviceUuid: string;
}

/** One arm pose the user defined. REST poses press nothing. The list order is the calibration order. */
export interface ArmPoseDef { id: string; name: string; rest: boolean }
/** Starting list, the same as gesture_controller.py: POSE 1 / POSE 2 / REST / POSE 3. */
export const DEFAULT_POSES: ArmPoseDef[] = [
  { id: "up", name: "POSE 1", rest: false },
  { id: "down", name: "POSE 2", rest: false },
  { id: "rest", name: "REST", rest: true },
  { id: "pose3", name: "POSE 3", rest: false },
];
export const MAX_POSES = 8;
export const newPoseId = () => "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
/** Median X/Y/Z accel of each calibrated pose, by pose id. */
export interface Calibration { vecs: Record<string, Vec3>; savedAt: number }
const isVec = (v: unknown) => Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === "number");
/** Reads a saved calibration, including the older {up, down, rest, pose3} format. */
export function toCalibration(c: unknown): Calibration | null {
  const o = c as Record<string, unknown> | null;
  if (!o || typeof o !== "object") return null;
  const savedAt = typeof o.savedAt === "number" ? o.savedAt : Date.now();
  const src = (o.vecs && typeof o.vecs === "object" ? o.vecs : o) as Record<string, unknown>;
  const vecs: Record<string, Vec3> = {};
  for (const [k, v] of Object.entries(src)) if (isVec(v)) vecs[k] = v as Vec3;
  return Object.keys(vecs).length ? { vecs, savedAt } : null;
}
/** Flick size as a fraction of the widest angle between calibrated poses. */
export const JERK_SENSITIVITY = { low: 0.45, medium: 0.30, high: 0.20 } as const;
export type JerkSensitivity = keyof typeof JERK_SENSITIVITY;

const POSE_DWELL_MS = 250;      // a new pose must last this long to count
const SMOOTH_ALPHA = 0.4;       // EMA on the accel vector
const JERK_WINDOW_MS = 120;     // measure the turn over this long
const JERK_REFRACTORY_MS = 500; // ignore motion this long after a flick
const JERK_QUIET_MS = 100;      // arm must settle this long to re-arm

const unit = (v: ArrayLike<number>): Vec3 => { const n = Math.hypot(v[0], v[1], v[2]) || 1e-9; return [v[0] / n, v[1] / n, v[2] / n]; };
const angle = (a: Vec3, b: Vec3) => Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])));
type SampleTap = (emg: Vec3, accel: Vec3) => void;

export class Player {
  source: Source | null = null;
  model: GestureModel | null = null;
  status = "not connected";
  statusKind: "" | "ok" | "err" = "";
  readonly listeners = new Set<SampleTap>();
  readonly predListeners = new Set<(p: Player) => void>();
  calib: Calibration | null = null;
  /** The poses the user defined (shared with the control config of this player). */
  poseDefs: ArmPoseDef[] = DEFAULT_POSES;
  /** The pose the arm is in now (hysteresis + dwell), or null before the first reading. */
  pose: string | null = null;
  /** Degrees from the arm now to each calibrated pose (display). */
  poseAngles: Record<string, number> = {};
  jerkSensitivity: JerkSensitivity = "medium";
  /** +1 for every flick; jerkDir = the pose it was toward. */
  jerkSeq = 0; jerkDir: string | null = null; jerkTime = 0; jerkDeg = 0;
  lastAccelTime = 0;
  private poseVecs = new Map<string, Vec3>();
  private pairAng = new Map<string, number>();
  private smooth: Vec3 | null = null;
  private pending: string | null = null; private pendingSince = 0;
  private trace: { t: number; u: Vec3 }[] = [];
  private jerkArmed = false; private jerkBlockUntil = 0; private quietSince: number | null = null;

  ws = 250; readonly nc = 6;
  ring = new Float32Array(250 * 6);
  head = 0; filled = 0; newSince = 0; busy = false;
  voteHistory: string[] = [];
  probs: Float32Array | null = null;
  top = 0; topLabel = "rest"; thr = 0;
  raw = "rest"; voted = "rest";
  inferMs = 0; nPred = 0; sampleCount = 0;
  lastAccel: Vec3 = [0, 0, 0];
  rate = 0; private rateCount = 0;
  scope = new Float32Array(1000 * 3); scopeHead = 0;

  constructor(public index: number, public settings: EngineSettings) {
    setInterval(() => { this.rate = this.rateCount; this.rateCount = 0; }, 1000);
  }

  reset() {
    this.ws = this.model?.meta.window_size || 250;
    this.ring = new Float32Array(this.ws * this.nc);
    this.head = 0; this.filled = 0; this.newSince = 0; this.busy = false;
    this.voteHistory = []; this.probs = null; this.top = 0; this.raw = "rest"; this.voted = "rest";
    this.inferMs = 0; this.nPred = 0; this.sampleCount = 0;
  }

  setModel(m: GestureModel | null) { this.model = m; this.reset(); }

  push(emg: Vec3, accel: Vec3) {
    const o = this.head * this.nc, r = this.ring;
    r[o] = emg[0]; r[o + 1] = emg[1]; r[o + 2] = emg[2];
    r[o + 3] = accel[0]; r[o + 4] = accel[1]; r[o + 5] = accel[2];
    this.head = (this.head + 1) % this.ws;
    if (this.filled < this.ws) this.filled++;
    this.newSince++; this.sampleCount++; this.rateCount++;
    const prev = this.lastAccel;
    this.lastAccel = accel;
    // The band's IMU is slower than EMG and each EMG sample repeats the latest
    // reading: only run the pose logic when a NEW accel reading arrives.
    if (accel[0] !== prev[0] || accel[1] !== prev[1] || accel[2] !== prev[2]) this.onAccel(accel);
    const so = this.scopeHead * 3;
    this.scope[so] = emg[0]; this.scope[so + 1] = emg[1]; this.scope[so + 2] = emg[2];
    this.scopeHead = (this.scopeHead + 1) % 1000;
    for (const l of this.listeners) l(emg, accel);
    if (this.model && this.filled === this.ws && this.newSince >= this.settings.inferStride && !this.busy) {
      this.newSince = 0;
      void this.infer(this.snapshot());
    }
  }

  snapshot() {
    const out = new Float32Array(this.ws * this.nc), tail = this.head * this.nc;
    out.set(this.ring.subarray(tail), 0);
    out.set(this.ring.subarray(0, tail), this.ring.length - tail);
    return out;
  }

  private async infer(window: Float32Array) {
    this.busy = true;
    const model = this.model!;
    const t0 = performance.now();
    try {
      const probs = await model.predict(window);
      if (model !== this.model) return;
      this.inferMs = performance.now() - t0;
      this.handleProbs(probs, model.meta.classes);
    } catch (e) {
      console.debug(e);
    } finally { this.busy = false; }
  }

  handleProbs(probs: Float32Array, classes: string[]) {
    const s = this.settings;
    let ti = 0;
    for (let i = 1; i < probs.length; i++) if (probs[i] > probs[ti]) ti = i;
    const label = classes[ti];
    const thr = s.classThresholds[label] ?? s.threshold;
    const candidate = probs[ti] >= thr ? label : "rest";
    this.voteHistory.push(candidate);
    while (this.voteHistory.length > s.votes) this.voteHistory.shift();
    const prev = this.voted;
    let voted = "rest";
    if (this.voteHistory.length === s.votes) {
      const counts: Record<string, number> = {};
      for (const l of this.voteHistory) counts[l] = (counts[l] || 0) + 1;
      let best = this.voteHistory[0];
      for (const k in counts) if (counts[k] > counts[best]) best = k;
      if (prev !== "rest" && (counts[prev] || 0) >= s.holdVotes) voted = prev;
      else if (counts[best] >= s.votesNeeded) voted = best;
    }
    this.probs = probs; this.top = probs[ti]; this.topLabel = label; this.thr = thr;
    this.raw = candidate; this.voted = voted; this.nPred++;
    for (const l of this.predListeners) l(this);
  }

  // ---------------- arm pose (gesture_controller.py) ----------------
  setCalibration(c: Calibration | null) { this.calib = c; this.rebuildPoses(); }
  /** Use this pose list (call again after the list is edited). */
  setPoses(defs: ArmPoseDef[]) { this.poseDefs = defs; this.rebuildPoses(); }

  rebuildPoses() {
    this.poseVecs.clear(); this.pairAng.clear(); this.poseAngles = {};
    this.pose = null; this.pending = null; this.smooth = null;
    this.jerkArmed = false; this.quietSince = null;
    for (const d of this.poseDefs) { const v = this.calib?.vecs[d.id]; if (v) this.poseVecs.set(d.id, unit(v)); }
    for (const [a, va] of this.poseVecs) for (const [b, vb] of this.poseVecs) if (a !== b) this.pairAng.set(a + "|" + b, Math.max(angle(va, vb), 1e-6));
  }

  poseName(id: string | null) { return id == null ? "-" : this.poseDefs.find((d) => d.id === id)?.name ?? "-"; }
  isRest(id: string | null) { return id != null && !!this.poseDefs.find((d) => d.id === id)?.rest; }
  /** Defined poses that have no recording yet. */
  missingPoses() { return this.poseDefs.filter((d) => !this.calib?.vecs[d.id]); }
  /** Every defined pose is recorded, so the arm can be tracked. */
  get armReady() { return this.poseDefs.length > 0 && this.missingPoses().length === 0; }

  /** Closest two poses in degrees: a warning sign if they are under ~15. */
  closestPoses(): { a: string; b: string; deg: number } | null {
    let best: { a: string; b: string; deg: number } | null = null;
    for (const [k, r] of this.pairAng) {
      const [a, b] = k.split("|");
      if (a >= b) continue;
      const deg = (r * 180) / Math.PI;
      if (!best || deg < best.deg) best = { a, b, deg };
    }
    return best;
  }

  private onAccel(v: Vec3) {
    const now = performance.now();
    this.lastAccelTime = now;
    this.trace.push({ t: now, u: unit(v) });
    while (this.trace.length > 2 && now - this.trace[1].t > 1000) this.trace.shift();
    if (!this.poseVecs.size) return;
    this.updatePose(v, now);
    this.updateJerk(now);
  }

  /** Nearest calibrated pose by angle, with hysteresis (posEnterFrac) and a dwell time. */
  private updatePose(v: Vec3, now: number) {
    if (!this.smooth) this.smooth = [v[0], v[1], v[2]];
    else for (let i = 0; i < 3; i++) this.smooth[i] += SMOOTH_ALPHA * (v[i] - this.smooth[i]);
    if (Math.hypot(...this.smooth) < 1e-6) return;
    const u = unit(this.smooth);
    const a: Record<string, number> = {};
    let best: string | null = null;
    for (const [k, pv] of this.poseVecs) {
      a[k] = angle(u, pv); this.poseAngles[k] = (a[k] * 180) / Math.PI;
      if (best === null || a[k] < a[best]) best = k;
    }
    const cur = this.pose != null && this.poseVecs.has(this.pose) ? this.pose : null;
    let target = cur;
    if (cur === null) target = best;
    else if (best !== cur && best !== null) {
      const span = this.pairAng.get(cur + "|" + best)!;
      // 0 = sitting on the current pose, 1 = sitting on the new one
      const progress = (a[cur] - a[best] + span) / (2 * span);
      if (progress >= this.settings.posEnterFrac) target = best;
    }
    if (target === cur) this.pending = null;
    else if (this.pending !== target) { this.pending = target; this.pendingSince = now; }
    else if (now - this.pendingSince >= POSE_DWELL_MS) { this.pose = target; this.pending = null; }
  }

  /** A flick: the gravity direction turns quickly toward one of the key (non-REST) poses. */
  private updateJerk(now: number) {
    if (this.poseVecs.size < 2) return;
    const uNow = this.trace[this.trace.length - 1].u;
    let uRef: Vec3 | null = null;
    for (const s of this.trace) { if (now - s.t >= JERK_WINDOW_MS) uRef = s.u; else break; }
    if (!uRef) return;
    let maxPair = 0;
    for (const v of this.pairAng.values()) maxPair = Math.max(maxPair, v);
    const thr = maxPair * JERK_SENSITIVITY[this.jerkSensitivity];
    const d = angle(uNow, uRef);
    this.jerkDeg = (d * 180) / Math.PI;
    let toward: string | null = null, gain = -Infinity;
    for (const [k, pv] of this.poseVecs) {
      if (this.isRest(k)) continue;
      const g = angle(uRef, pv) - angle(uNow, pv);
      if (g > gain) { gain = g; toward = k; }
    }
    if (d < 0.5 * thr) { if (this.quietSince === null) this.quietSince = now; }
    else this.quietSince = null;
    if (!this.jerkArmed) {
      if (now >= this.jerkBlockUntil && this.quietSince !== null && now - this.quietSince >= JERK_QUIET_MS) this.jerkArmed = true;
      return;
    }
    if (d >= thr && toward) {
      this.jerkDir = toward; this.jerkTime = now; this.jerkSeq++;
      this.jerkArmed = false; this.jerkBlockUntil = now + JERK_REFRACTORY_MS; this.quietSince = null;
    }
  }

  /** Record the X/Y/Z accel for `ms` and return the median of each axis. */
  measureAccel(ms: number, onProgress?: (f: number) => void): Promise<Vec3 | null> {
    return new Promise((resolve) => {
      const xs: number[] = [], ys: number[] = [], zs: number[] = [];
      let last: Vec3 | null = null;
      const l: SampleTap = (_e, a) => {
        if (last && a[0] === last[0] && a[1] === last[1] && a[2] === last[2]) return;
        last = a; xs.push(a[0]); ys.push(a[1]); zs.push(a[2]);
      };
      this.listeners.add(l);
      const t0 = performance.now();
      const tick = setInterval(() => onProgress?.(Math.min(1, (performance.now() - t0) / ms)), 50);
      setTimeout(() => {
        this.listeners.delete(l); clearInterval(tick); onProgress?.(1);
        const med = (v: number[]) => { const s = [...v].sort((p, q) => p - q); return s[Math.floor(s.length / 2)]; };
        resolve(xs.length >= 3 ? [med(xs), med(ys), med(zs)] : null);
      }, ms);
    });
  }
}
