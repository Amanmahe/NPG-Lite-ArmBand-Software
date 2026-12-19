// Gesture -> action (gesture_controller.py logic: TAP / REPEAT / HOLD, debounce,
// watchdog) with two possible outputs:
//   keyboard - REAL key presses on your computer, via the helper
//   drone    - FLOW-UFO drone commands, via the helper
import { DEFAULT_POSES, type ArmPoseDef, type Player, type JerkSensitivity } from "./engine";
import { bridge, DRONE_ACTIONS } from "./bridge";

export type Target = "keyboard" | "drone";
export type Mode = "tap" | "repeat" | "hold";
// Same idea as controller_settings.py: the EMG gestures and the arm poses
// (accelerometer) are independent, each with its own key, and an arm pose and
// a gesture can press keys at the same time. REST poses press nothing.
export type GestureSlot = "flexion" | "extension" | "pinch";
/** Keys by slot: "flexion" / "extension" / "pinch", and "arm:<pose id>" for each arm pose. */
export type SlotMap = Record<string, string>;
export const armSlot = (poseId: string) => "arm:" + poseId;

export const GESTURE_SLOTS: [GestureSlot, string][] = [
  ["flexion", "Flexion (curl wrist in)"], ["extension", "Extension (bend wrist back)"], ["pinch", "Pinch"],
];

/** How the arm presses its keys (controller_settings.py ARM_MODES). */
export type ArmMode = "position" | "jerk";
export const ARM_MODES: Record<ArmMode, string> = {
  position: "Hold the arm in a pose (key follows the arm)",
  jerk: "Flick toward a pose (one tap per flick)",
};
export type CalMode = "auto" | "manual";

export const KEY_CHOICES = [
  "", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", " ", "Enter", "Escape", "Tab", "Backspace",
  "Shift", "Control", "Alt", "PageUp", "PageDown", "Home", "End",
  ..."abcdefghijklmnopqrstuvwxyz".split(""), ..."0123456789".split(""),
  ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`),
];
export const keyLabel = (k: string) => (k === "" ? "(nothing)" : k === " " ? "Space" : k.length === 1 ? k.toUpperCase() : k);
export const DRONE_CHOICES = ["", ...Object.keys(DRONE_ACTIONS)];
export const droneLabel = (a: string) => (a === "" ? "(nothing)" : DRONE_ACTIONS[a]?.label ?? a);

export interface PlayerControl {
  target: Target;
  mode: Mode;
  repeatMs: number;
  dryRun: boolean;
  useAccel: boolean;
  armMode: ArmMode;
  jerkSensitivity: JerkSensitivity;
  /** The arm poses, in calibration order. Shared by Key Press and Drone. */
  poses: ArmPoseDef[];
  /** Calibrate every time Start is pressed (else reuse the one saved for this band). */
  calibrateEachStart: boolean;
  calMode: CalMode;
  calCountdownS: number;
  maps: Record<Target, SlotMap>;
}

export function defaultControl(i: number): PlayerControl {
  const p1 = i === 0;
  return {
    target: "keyboard", mode: "hold", repeatMs: 250, dryRun: false, useAccel: false,
    armMode: "position", jerkSensitivity: "medium", poses: structuredClone(DEFAULT_POSES),
    calibrateEachStart: false, calMode: "auto", calCountdownS: 5,
    maps: {
      // controller_settings.py defaults: P2 gets its own keys so players never collide
      keyboard: p1
        ? { flexion: "ArrowLeft", extension: "ArrowRight", pinch: " ", "arm:up": "ArrowUp", "arm:down": "ArrowDown", "arm:pose3": "" }
        : { flexion: "j", extension: "l", pinch: "k", "arm:up": "i", "arm:down": "m", "arm:pose3": "" },
      drone: { flexion: "rotate", extension: "forward", pinch: "takeoff", "arm:up": "up", "arm:down": "down", "arm:pose3": "land" },
    },
  };
}

/** Brings a saved config (any older version) up to date. */
export function migrateControl(x: Partial<PlayerControl> & { maps?: Record<string, Record<string, string>> }, i: number): PlayerControl {
  const d = defaultControl(i);
  const OLD: Record<string, string> = { arm_up: "arm:up", arm_down: "arm:down", arm_pose3: "arm:pose3" };
  const maps = { ...d.maps };
  for (const t of Object.keys(d.maps) as Target[]) {
    const m: SlotMap = { ...d.maps[t] };
    for (const [k, v] of Object.entries(x.maps?.[t] ?? {})) if (typeof v === "string") m[OLD[k] ?? k] = v;
    maps[t] = m;
  }
  const poses = Array.isArray(x.poses) && x.poses.length && x.poses.every((p) => p && typeof p.id === "string")
    ? x.poses.map((p) => ({ id: p.id, name: String(p.name || "POSE"), rest: !!p.rest })) : d.poses;
  // The old in-page game target is gone; only Player 1 can fly the drone.
  const target: Target = x.target === "drone" && i === 0 ? "drone" : "keyboard";
  return { ...d, ...x, target, poses, maps };
}

interface Sink { down(v: string): void; up(v: string): void }

// Both players press keys on the SAME keyboard. Count who holds each key, so one
// player letting go never releases a key the other player is still holding.
const holders = new Map<string, number>();
const lastSent = new Map<string, number>();
const keyboardSink: Sink = {
  down: (k) => {
    const n = holders.get(k) ?? 0;
    holders.set(k, n + 1); lastSent.set(k.toLowerCase(), performance.now());
    if (n === 0) bridge.key("down", k);
  },
  up: (k) => {
    const n = (holders.get(k) ?? 0) - 1;
    lastSent.set(k.toLowerCase(), performance.now());
    if (n > 0) { holders.set(k, n); return; }
    holders.delete(k);
    bridge.key("up", k);
  },
};
/** Was this key event made by a gesture (not typed by a person)? */
export function isGestureKey(k: string) {
  const l = k.toLowerCase();
  for (const h of holders.keys()) if (h.toLowerCase() === l) return true;
  return performance.now() - (lastSent.get(l) ?? -Infinity) < 600;
}
/** Keys that both players use at the moment. */
export function sharedKeys(a: PlayerControl, b: PlayerControl): string[] {
  const used = (c: PlayerControl) => [
    ...GESTURE_SLOTS.map(([s]) => c.maps.keyboard[s]),
    ...(c.useAccel ? c.poses.filter((d) => !d.rest).map((d) => c.maps.keyboard[armSlot(d.id)]) : []),
  ].filter(Boolean);
  const other = new Set(used(b));
  return [...new Set(used(a))].filter((k) => other.has(k));
}
const droneSink: Sink = {
  down: (a) => { const k = DRONE_ACTIONS[a]?.key; if (k) bridge.droneKey("down", k); },
  up: (a) => { const k = DRONE_ACTIONS[a]?.key; if (k) bridge.droneKey("up", k); },
};
const SINKS: Record<Target, Sink> = { keyboard: keyboardSink, drone: droneSink };

export class KeyController {
  /** Gesture key held now (hold mode). */
  held: string | null = null;
  /** Arm key held now (hold mode, position). */
  armHeld: string | null = null;
  status = "Idle";
  armStatus = "";
  lastFired = "";
  lastFiredAt = 0;
  private lastButton: string | null = null;
  private lastFire = 0;
  private lastFireKey: Record<string, number> = {};
  private repeatTimer?: ReturnType<typeof setInterval>;
  private lastPred = performance.now();
  private watchdog: ReturnType<typeof setInterval>;
  private armTimer?: ReturnType<typeof setInterval>;
  private armZone: string | null = null;
  private armLastTap = 0;
  private seenJerk: number;
  private onPred = () => this.step();

  constructor(public player: Player, public cfg: PlayerControl) {
    player.predListeners.add(this.onPred);
    player.jerkSensitivity = cfg.jerkSensitivity;
    this.seenJerk = player.jerkSeq;
    this.watchdog = setInterval(() => {
      const now = performance.now();
      if (this.held && now - this.lastPred > 400) { this.release(); this.status = "Watchdog: no predictions - released"; }
      if (this.armHeld && now - player.lastAccelTime > 400) { this.releaseArm(); this.armStatus = "Watchdog: no accelerometer data - released"; }
    }, 100);
    if (cfg.useAccel) this.armTimer = setInterval(() => this.armStep(), 20);
  }

  get sink() { return SINKS[this.cfg.target]; }
  get map() { return this.cfg.maps[this.cfg.target]; }

  destroy() {
    this.player.predListeners.delete(this.onPred);
    clearInterval(this.watchdog);
    clearInterval(this.repeatTimer);
    clearInterval(this.armTimer);
    this.release();
    this.releaseArm();
  }

  /** Call after changing target/mode so nothing stays held on the old output. */
  reset() {
    clearInterval(this.repeatTimer); this.release(); this.releaseArm(); this.lastButton = null; this.armZone = null;
    this.player.jerkSensitivity = this.cfg.jerkSensitivity;
    clearInterval(this.armTimer); this.armTimer = undefined;
    if (this.cfg.useAccel) this.armTimer = setInterval(() => this.armStep(), 20);
  }

  /** Gestures only: the arm has its own keys (armStep). */
  buttonFor(g: string): string | null {
    if (g === "flexion" || g === "extension" || g === "pinch") return this.map[g] || null;
    return null;
  }
  armKey(pose: string | null): string | null {
    if (!pose || this.player.isRest(pose)) return null;
    return this.map[armSlot(pose)] || null;
  }
  private label(v: string) { return this.cfg.target === "drone" ? DRONE_ACTIONS[v]?.label ?? v : v === " " ? "Space" : v; }

  private mark(v: string) { this.lastFired = v; this.lastFiredAt = performance.now(); }
  private tap(v: string) {
    this.mark(v);
    if (this.cfg.dryRun) return;
    const sink = this.sink;
    sink.down(v);
    setTimeout(() => sink.up(v), 60);
  }
  private press(v: string) { this.held = v; this.mark(v); if (!this.cfg.dryRun && v !== this.armHeld) this.sink.down(v); }
  release() { if (this.held) { if (!this.cfg.dryRun && this.held !== this.armHeld) this.sink.up(this.held); this.held = null; } }
  private pressArm(v: string) { this.armHeld = v; this.mark(v); if (!this.cfg.dryRun && v !== this.held) this.sink.down(v); }
  releaseArm() { if (this.armHeld) { if (!this.cfg.dryRun && this.armHeld !== this.held) this.sink.up(this.armHeld); this.armHeld = null; } }

  /** arm_thread_main from gesture_controller.py: the arm presses its OWN keys. */
  private armStep() {
    const p = this.player, c = this.cfg;
    if (!c.useAccel || !p.armReady) { this.releaseArm(); this.armZone = null; this.seenJerk = p.jerkSeq; this.armStatus = ""; return; }
    if (c.armMode === "jerk") {
      this.releaseArm();
      if (p.jerkSeq !== this.seenJerk) {
        this.seenJerk = p.jerkSeq;
        const k = this.armKey(p.jerkDir);
        if (k) this.tap(k);
        this.armStatus = `ARM flick ${p.poseName(p.jerkDir)} -> ${k ? this.label(k) : "(nothing)"}`;
      }
      return;
    }
    this.seenJerk = p.jerkSeq;
    const zone = p.pose && !p.isRest(p.pose) ? p.pose : null;
    const key = this.armKey(zone);
    const now = performance.now();
    if (c.mode === "hold") {
      if (key !== this.armHeld) { this.releaseArm(); if (key) this.pressArm(key); }
    } else if (zone && key && (zone !== this.armZone || (c.mode === "repeat" && now - this.armLastTap >= c.repeatMs))) {
      this.tap(key); this.armLastTap = now;
    }
    this.armZone = zone;
    this.armStatus = zone ? `ARM ${p.poseName(zone)} -> ${key ? this.label(key) : "(nothing)"}` : `ARM ${p.pose ? p.poseName(p.pose) : "-"}`;
  }

  step() {
    this.lastPred = performance.now();
    const g = this.player.voted, btn = this.buttonFor(g), now = performance.now(), c = this.cfg;
    const name = btn == null ? "" : this.label(btn);
    const idle = g !== "rest" && !btn ? `${g.toUpperCase()} (no key set)` : "Idle";

    if (c.mode === "hold") {
      if (btn !== this.held) { this.release(); if (btn) this.press(btn); }
      this.status = btn ? `HOLDING ${name}` : idle;
    } else if (c.mode === "repeat") {
      if (btn !== this.lastButton) {
        clearInterval(this.repeatTimer);
        if (btn) {
          this.tap(btn);
          this.repeatTimer = setInterval(() => { if (this.buttonFor(this.player.voted) === btn) this.tap(btn); }, c.repeatMs);
        }
      }
      this.status = btn ? `REPEAT ${name} every ${c.repeatMs} ms` : idle;
    } else {
      if (btn && btn !== this.lastButton) {
        const okDebounce = now - this.lastFire >= 300;
        const okSame = now - (this.lastFireKey[btn] || 0) >= 500 || this.lastButton === null;
        if (!(okDebounce && okSame)) { this.status = "Debounce"; return; }
        this.tap(btn); this.lastFire = now; this.lastFireKey[btn] = now;
        this.status = `TAP ${name}`;
      } else if (!btn) this.status = idle;
    }
    this.lastButton = btn;
  }
}
