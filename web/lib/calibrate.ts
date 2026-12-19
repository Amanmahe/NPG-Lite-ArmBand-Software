// Guided arm calibration. The steps are the user's own pose list, in the order
// they set (the "flow"), like gesture_controller.py's CAL_STEPS.
// AUTO = a get-ready countdown before each step,
// MANUAL = wait for Next (button or Space) before each step.
import type { Calibration, Player, Vec3 } from "./engine";
import { store } from "./store";
import { toast } from "./toast";
import type { CalMode } from "./control";

const RECORD_MS = 1500;     // record each pose for this long
const SETTLE_MS = 1000;     // manual mode: pause after Next before recording

export interface CalStep { id: string; name: string; detail: string }

export interface CalView {
  player: number;
  steps: CalStep[];
  step: number;             // 0-based index into steps
  state: "wait" | "ready" | "record";
  countdown: number;        // seconds left (ready)
  progress: number;         // 0..1 (record)
}

class Calibrator {
  view: CalView | null = null;
  private listeners = new Set<() => void>();
  private nextFn: (() => void) | null = null;
  private cancelled = false;

  subscribe(l: () => void) { this.listeners.add(l); return () => { this.listeners.delete(l); }; }
  private emit() { for (const l of this.listeners) l(); }
  private set(v: Partial<CalView>) { if (this.view) { this.view = { ...this.view, ...v }; this.emit(); } }

  get busy() { return this.view !== null; }

  /** Manual mode: "I'm in position - record it". */
  next() { const f = this.nextFn; this.nextFn = null; f?.(); }
  cancel() { this.cancelled = true; this.next(); }

  private countdown(seconds: number) {
    return new Promise<void>((resolve) => {
      const end = performance.now() + seconds * 1000;
      const tick = () => {
        const left = Math.max(0, (end - performance.now()) / 1000);
        this.set({ state: "ready", countdown: left, progress: 0 });
        if (this.cancelled || left <= 0) { clearInterval(id); resolve(); }
      };
      const id = setInterval(tick, 100);
      tick();
    });
  }

  /** Records the given poses, in order. Resolves true when all of them are saved. */
  async run(p: Player, steps: CalStep[], mode: CalMode, countdownS: number): Promise<boolean> {
    if (this.busy) { toast.warn("A calibration is already running."); return false; }
    if (!p.source) { toast.warn(`Connect Player ${p.index + 1}'s armband first.`); return false; }
    if (!steps.length) { toast.info("Add an arm pose first."); return false; }
    this.cancelled = false;
    this.view = { player: p.index, steps, step: 0, state: "wait", countdown: 0, progress: 0 };
    this.emit();
    const vecs: Record<string, Vec3> = {};
    try {
      for (let i = 0; i < steps.length; i++) {
        this.set({ step: i, state: "wait", countdown: 0, progress: 0 });
        if (mode === "manual") {
          await new Promise<void>((r) => { this.nextFn = r; });
          if (this.cancelled) return false;
          await this.countdown(SETTLE_MS / 1000);
        } else {
          await this.countdown(countdownS);
        }
        if (this.cancelled) return false;
        if (!p.source) { toast.error("The armband disconnected during calibration."); return false; }
        this.set({ state: "record", progress: 0 });
        const v = await p.measureAccel(RECORD_MS, (f) => this.set({ progress: f }));
        if (this.cancelled) return false;
        if (!v) {
          toast.error(`No accelerometer data from Player ${p.index + 1}'s band. Turn the accelerometer off for this player, or check the band.`);
          return false;
        }
        vecs[steps[i].id] = v;
      }
      // Keep the poses recorded before, drop poses that were removed from the list.
      const all = { ...(p.calib?.vecs ?? {}), ...vecs };
      const kept: Record<string, Vec3> = {};
      for (const d of p.poseDefs) if (all[d.id]) kept[d.id] = all[d.id];
      const c: Calibration = { vecs: kept, savedAt: Date.now() };
      p.setCalibration(c);
      if (p.source) void store.set(`calib:${p.source.name}:${p.index}`, c);
      const close = p.closestPoses();
      if (close && close.deg < 15) {
        toast.warn(`${p.poseName(close.a)} and ${p.poseName(close.b)} are only ${Math.round(close.deg)}° apart. Record them again and make them more different.`);
      } else {
        toast.success(steps.length === 1 ? `${steps[0].name} recorded.` : `Player ${p.index + 1} calibrated.`);
      }
      return true;
    } finally {
      this.view = null;
      this.nextFn = null;
      this.emit();
    }
  }
}

export const calibrator = new Calibrator();

/** Drops recordings of poses that are no longer in the list, and saves. */
export function savePoseCalibration(p: Player) {
  if (!p.source || !p.calib) return;
  const kept: Record<string, Vec3> = {};
  for (const d of p.poseDefs) if (p.calib.vecs[d.id]) kept[d.id] = p.calib.vecs[d.id];
  const c: Calibration = { vecs: kept, savedAt: p.calib.savedAt };
  p.setCalibration(c);
  void store.set(`calib:${p.source.name}:${p.index}`, c);
}
