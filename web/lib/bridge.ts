// WebSocket client for the local helper (bridge/bridge.py). The helper does
// the two things a browser can't: press real OS keys, and talk UDP to the drone.
//
// The page looks for the helper by itself (see want()): no "connect" button.
// Problems the helper reports are shown as toasts.
import { toast } from "./toast";

// 127.0.0.1 rather than "localhost": the helper only listens on IPv4, and
// localhost can resolve to ::1 first on some computers.
export const DEFAULT_BRIDGE_URL = "ws://127.0.0.1:8770";
/** The helper version this page was written for. Older helpers get a "download again" hint. */
export const HELPER_VERSION = "1.1";

export interface BridgeHello { t: "hello"; version: string; platform: string; keys_backend: string; drone_ip: string }
export interface DroneStatus {
  t: "drone_status"; running: boolean; dry_run: boolean; state: "LANDED" | "FLYING" | "STOPPED";
  answered: boolean; family: string | null; cal: "needed" | "calibrating" | "ok"; speed: number;
  ready: boolean; held: string[]; move: string; frames: number; link: string;
}
export interface LogLine { time: string; src: string; msg: string }

type Listener = () => void;

/** Drone actions -> the key names drone_key_control.py / bridge.py understand. */
export const DRONE_ACTIONS: Record<string, { key: string; label: string }> = {
  takeoff: { key: "t", label: "Take off" },
  land: { key: "l", label: "Land" },
  up: { key: "up", label: "Climb (up)" },
  down: { key: "down", label: "Descend (down)" },
  forward: { key: "right", label: "Forward" },
  rotate: { key: "left", label: "Rotate" },
  calibrate: { key: "c", label: "Calibrate" },
  emergency: { key: "esc", label: "EMERGENCY STOP" },
  clear: { key: "r", label: "Clear stop" },
  speed1: { key: "1", label: "Speed 50%" },
  speed2: { key: "2", label: "Speed 75%" },
  speed3: { key: "3", label: "Speed 100%" },
};

const savedUrl = () => {
  try { return localStorage.getItem("bridgeUrl") || DEFAULT_BRIDGE_URL; } catch { return DEFAULT_BRIDGE_URL; }
};

class BridgeClient {
  url = DEFAULT_BRIDGE_URL;
  ws: WebSocket | null = null;
  /** true once the helper has said hello (not just when the socket opens). */
  connected = false;
  /** The helper refused this website (it was downloaded from another site). */
  refused = false;
  everConnected = false;
  hello: BridgeHello | null = null;
  drone: DroneStatus | null = null;
  logs: LogLine[] = [];
  private reasons = new Set<string>();
  private listeners = new Set<Listener>();
  private retry?: ReturnType<typeof setTimeout>;
  private retryMs = 1500;

  constructor() { if (typeof window !== "undefined") this.url = savedUrl(); }

  subscribe(l: Listener) { this.listeners.add(l); return () => { this.listeners.delete(l); }; }
  private emit() { for (const l of this.listeners) l(); }
  private log(src: string, msg: string) {
    this.logs.push({ time: new Date().toLocaleTimeString(), src, msg });
    if (this.logs.length > 300) this.logs.splice(0, this.logs.length - 300);
  }

  /** Should the page keep looking for the helper? */
  get searching() { return this.reasons.size > 0 || this.everConnected; }

  /** Look for the helper while any reason is on (a tab that needs it, the help dialog…). */
  want(reason: string, on: boolean) {
    if (on) this.reasons.add(reason); else this.reasons.delete(reason);
    if (this.searching) this.open();
    else if (!this.connected) clearTimeout(this.retry);
  }

  setUrl(url: string) {
    this.url = url.trim() || DEFAULT_BRIDGE_URL;
    try { localStorage.setItem("bridgeUrl", this.url); } catch { /* private mode */ }
    this.refused = false;
    this.ws?.close();
    this.retryMs = 500;
    this.open();
  }

  /** Try again right now (e.g. the user just started the helper). */
  retryNow() { this.retryMs = 1500; clearTimeout(this.retry); this.open(); }

  private schedule() {
    clearTimeout(this.retry);
    if (!this.searching) return;
    this.retry = setTimeout(() => this.open(), this.retryMs);
    this.retryMs = Math.min(5000, this.retryMs * 1.4);
  }

  private open() {
    clearTimeout(this.retry);
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) return;
    let ws: WebSocket;
    try { ws = new WebSocket(this.url); } catch {
      toast.error(`The helper address "${this.url}" isn't valid. Reset it in Settings.`);
      return;
    }
    this.ws = ws;
    ws.onopen = () => { this.send({ t: "hello", client: "npg-armband-next" }); };
    ws.onmessage = (ev) => {
      let m: { t: string; [k: string]: unknown };
      try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m.t === "hello") this.onHello(m as unknown as BridgeHello);
      else if (m.t === "drone_status") this.drone = m as unknown as DroneStatus;
      else if (m.t === "log") this.onLog(String(m.src), String(m.msg));
      else if (m.t === "error") { this.log("error", String(m.msg)); toast.error(helperError(String(m.msg))); }
      this.emit();
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      const was = this.connected;
      this.connected = false; this.ws = null; this.drone = null;
      if (ev.code === 1008) {
        // The helper only trusts the website it was downloaded from.
        if (!this.refused) toast.error("This helper was downloaded from a different website. Download it again from this page, then start the new one.");
        this.refused = true;
        this.retryMs = 5000;
      }
      if (was) {
        this.log("bridge", "disconnected");
        toast.warn("The helper stopped. Start it again (double-click START) to keep using the drone or keys.");
      }
      this.schedule();
      this.emit();
    };
    // Connection errors while searching are normal (helper not started yet): stay quiet.
    ws.onerror = () => {};
  }

  private onHello(h: BridgeHello) {
    const first = !this.connected;
    this.hello = h;
    this.connected = true;
    this.refused = false;
    this.retryMs = 1500;
    if (first) {
      this.everConnected = true;
      this.log("bridge", `connected to ${this.url}`);
      toast.success("Helper connected.");
      if (versionLess(h.version, HELPER_VERSION)) toast.warn("Your helper is an older version. Download it again from this page for the newest one.");
    }
  }

  private onLog(src: string, msg: string) {
    this.log(src, msg);
    if (src !== "drone") return;
    const t = droneToast(msg);
    if (t) toast[t[0]](t[1]);
  }

  send(msg: object) {
    if (this.ws?.readyState === WebSocket.OPEN) { this.ws.send(JSON.stringify(msg)); return true; }
    return false;
  }

  // ---- OS keyboard ----
  key(a: "down" | "up", k: string) { return this.send({ t: "key", a, k }); }
  releaseAll() { this.send({ t: "release_all" }); }

  // ---- drone ----
  droneConnect(o: { ip: string; dry_run: boolean; up_speed: number; step: number }) { this.send({ t: "drone_connect", ...o }); }
  droneDisconnect() { this.send({ t: "drone_disconnect" }); }
  droneKey(a: "down" | "up", k: string) { return this.send({ t: "drone_key", a, k }); }
  droneTap(action: string) {
    const k = DRONE_ACTIONS[action]?.key;
    if (!k) return;
    this.droneKey("down", k);
    setTimeout(() => this.droneKey("up", k), 120);
  }
}

function versionLess(a: string, b: string) {
  const pa = String(a).split(".").map(Number), pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x < y;
  }
  return false;
}

function helperError(msg: string) {
  if (/key presses unavailable/i.test(msg)) {
    return "The helper can't press keys on this computer. On a Mac, allow Terminal in System Settings → Privacy & Security → Accessibility. Details: " + msg.replace(/^key presses unavailable:\s*/i, "");
  }
  return msg;
}

/** Drone log lines that a kid should actually see, rewritten in plain words. */
function droneToast(msg: string): ["error" | "warn" | "success" | "info", string] | null {
  if (msg.startsWith("[REFUSED]")) {
    const rest = msg.replace(/^\[REFUSED\]\s*/, "");
    const i = rest.indexOf(":");
    const what = i > 0 ? rest.slice(0, i) : rest, why = i > 0 ? rest.slice(i + 1).trim() : "";
    return ["warn", `Can't ${what} right now${why ? ": " + plainWhy(why) : "."}`];
  }
  if (/ignored: not flying/.test(msg)) return ["warn", "The drone isn't flying. Press Take off first."];
  if (/T ignored: already flying/.test(msg)) return ["info", "Already flying! Use Climb to go higher."];
  if (msg.startsWith("[READY]")) return ["success", "Drone is ready. Press Take off."];
  if (/EMERGENCY STOP command sent/.test(msg)) return ["error", "Emergency stop! Motors are off. Press Clear stop when it's safe."];
  if (/cannot send/.test(msg)) return ["error", "Can't reach the drone. Connect this computer's Wi-Fi to the drone (FLOW-UFO-…)."];
  if (/no reply from the drone/.test(msg) && !/normal while flying/.test(msg)) return ["error", "The drone isn't answering. Is it switched on, and is this computer on its Wi-Fi (FLOW-UFO-…)?"];
  if (/drone answering again/.test(msg)) return ["success", "The drone is answering again."];
  if (/drone answered/.test(msg)) return ["success", "Found the drone! Keep it still while it calibrates."];
  return null;
}

function plainWhy(why: string) {
  return why
    .replace("emergency stop is on (R clears it)", "the emergency stop is on. Press Clear stop first.")
    .replace("drone not answering yet (on its Wi-Fi?)", "the drone isn't answering yet. Is this computer on its Wi-Fi?")
    .replace("calibrate first (C, drone level and still)", "calibrate first. Put the drone on a flat floor and press Calibrate.")
    .replace("calibrating, wait a moment", "it's still calibrating. Wait a moment.")
    .replace(/^cooldown (\d+) s$/, "wait $1 more seconds.")
    .replace("must be landed, no stop, drone answering", "the drone must be landed and answering.");
}

export const bridge = new BridgeClient();
