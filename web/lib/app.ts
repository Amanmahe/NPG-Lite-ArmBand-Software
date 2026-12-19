// App-wide state that lives outside React: players, model, settings, control
// configs. Components subscribe with useApp() and re-render on emit().
"use client";
import { useEffect, useReducer } from "react";
import { BleSource, ReplaySource, BLE } from "./sources";
import { Player, toCalibration, type EngineSettings } from "./engine";
import { TfjsGestureModel, type GestureModel, type ModelMeta } from "./models";
import { library } from "./library";
import { store } from "./store";
import { defaultControl, migrateControl, KeyController, type PlayerControl } from "./control";
import { toast, friendlyError, type ToastAction } from "./toast";

export const SETTINGS_DEFAULTS: EngineSettings = {
  notchType: 1, threshold: 0.9, classThresholds: {}, inferStride: 25,
  votes: 5, votesNeeded: 4, holdVotes: 3, posEnterFrac: 0.6, posExitFrac: 0.35,
  serviceUuid: BLE.SERVICE_UUID,
};

export type TabId = "live" | "record" | "data" | "train" | "models" | "keys" | "drone" | "settings";

class AppState {
  settings: EngineSettings = structuredClone(SETTINGS_DEFAULTS);
  players = [0, 1].map((i) => new Player(i, this.settings));
  model: GestureModel | null = null;
  modelError = "";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  trained: { model: any; meta: ModelMeta; wrapper: TfjsGestureModel } | null = null;
  controls: PlayerControl[] = [defaultControl(0), defaultControl(1)];
  controllers: (KeyController | null)[] = [null, null];
  tab: TabId = "live";
  booted = false;
  private listeners = new Set<() => void>();

  subscribe(l: () => void) { this.listeners.add(l); return () => { this.listeners.delete(l); }; }
  emit() { for (const l of this.listeners) l(); }

  setTab(t: TabId) { this.tab = t; this.emit(); }
  /** A toast button that opens another tab. */
  goTo(t: TabId, label: string): ToastAction { return { label, run: () => this.setTab(t) }; }

  showBanner(msg: string, kind: "err" | "info" = "err") { if (kind === "err") toast.error(msg); else toast.info(msg); }
  showError(e: unknown, action?: ToastAction) { console.debug(e); toast.error(friendlyError(e), action); }

  async boot() {
    if (this.booted) return;
    this.booted = true;
    try {
      const s = await store.get<EngineSettings>("settings");
      if (s) Object.assign(this.settings, s);
      const c = await store.get<PlayerControl[]>("controls");
      if (c?.length === 2) this.controls = c.map((x, i) => migrateControl(x, i));
    } catch (e) { console.debug(e); }
    this.players.forEach((p, i) => p.setPoses(this.controls[i].poses));
    if (!window.isSecureContext) toast.error("Bluetooth only works on https:// websites (or localhost). Open this page with https://.");
    else if (!BleSource.supported()) toast.warn("This browser can't use Bluetooth. Please open this page in Google Chrome or Microsoft Edge.");
    try {
      await globalThis.tf.ready();
      await library.init();
      // Start with the model used last time (or the first one in the list).
      const last = library.find(await store.get<string>("activeModel"));
      const first = last ?? library.all[0];
      if (!first) { this.modelError = "No model"; toast.warn("There is no gesture model. Add one on the Models tab.", this.goTo("models", "Go to Models")); }
      else {
        try { this.setModel(await library.open(first), true); }
        catch (e) {
          if (first.id === library.all[0]?.id || !library.all[0]) throw e;
          toast.warn(`"${first.name}" didn't load, so the first model in the list is used instead.`);
          this.setModel(await library.open(library.all[0]), true);
        }
      }
    } catch (e) { this.modelError = (e as Error).message; this.showError(new Error("The gesture model didn't load. Reload the page. (" + friendlyError(e) + ")"), this.goTo("models", "Go to Models")); }
    this.emit();
  }

  setModel(m: GestureModel | null, quiet = false) {
    const old = this.model;
    this.model = m;
    if (m) this.modelError = "";
    if (!quiet && m && old !== m) toast.success("Now using: " + m.label);
    if (m?.libraryId) void store.set("activeModel", m.libraryId);
    this.players.forEach((p) => p.setModel(m));
    if (old && old !== m && old.kind === "tfjs" && old !== this.trained?.wrapper) old.dispose();
    this.emit();
  }
  /** Run a model from the library. */
  async useModel(id: string) {
    const e = library.find(id);
    if (!e) throw new Error("That model isn't in the list any more.");
    if (this.model?.libraryId === id) return;
    if (this.trained?.wrapper.libraryId === id) { this.setModel(this.trained.wrapper); return; }
    this.setModel(await library.open(e));
  }
  /** Remove a model from the list; if it is in use, switch to another one. */
  async removeModel(id: string) {
    const e = library.find(id);
    if (!e) return;
    await library.remove(id);
    if (this.trained?.wrapper.libraryId === id) this.trained.wrapper.libraryId = undefined;
    if (this.model?.libraryId === id) {
      const next = library.all[0];
      if (next) { await this.useModel(next.id); }
      else {
        this.model.libraryId = undefined;
        toast.warn(`"${e.name}" was removed from the list. It keeps running until you reload the page; add or train a model to replace it.`);
        this.emit();
        return;
      }
    }
    toast.info(`Removed "${e.name}".`);
    this.emit();
  }

  setStatus(p: Player, msg: string, kind: Player["statusKind"] = "") { p.status = msg; p.statusKind = kind; this.emit(); }

  async connectBand(p: Player) {
    await this.disconnect(p);
    const src = new BleSource({
      sr: this.model?.meta.sampling_rate || 500, notchType: this.settings.notchType, serviceUuid: this.settings.serviceUuid,
      onSample: (e, a) => p.push(e, a),
      onStatus: (m) => this.setStatus(p, m),
      onDisconnect: () => { p.source = null; this.stopControl(p.index); this.setStatus(p, "disconnected - band off or out of range", "err"); toast.warn(`Player ${p.index + 1}'s armband disconnected. Is it switched on and close by?`); },
    });
    try {
      p.reset(); p.source = src; this.emit();
      await src.connect();
      this.setStatus(p, src.name, "ok");
      const c = await store.get(`calib:${src.name}:${p.index}`);
      p.setCalibration(toCalibration(c));
    } catch (e) {
      p.source = null;
      void src.disconnect();
      if ((e as Error).name === "NotFoundError") { this.setStatus(p, "no band selected"); toast.info(friendlyError(e)); }
      else { this.setStatus(p, "connect failed", "err"); this.showError(e); }
    }
  }

  async replay(p: Player, data: Float32Array, name: string) {
    await this.disconnect(p);
    p.reset();
    p.source = new ReplaySource(data, name, (e, a) => p.push(e, a), (m) => this.setStatus(p, m, "ok"));
    await p.source.connect();
    this.emit();
  }

  async disconnect(p: Player) {
    if (p.source) { const s = p.source; p.source = null; await s.disconnect(); }
    this.stopControl(p.index);
    this.setStatus(p, "not connected");
  }

  // ---- control ----
  saveControls() { void store.set("controls", this.controls); }
  startControl(i: number) {
    const p = this.players[i], cfg = this.controls[i];
    if (cfg.target === "drone" && i !== 0) { toast.warn("The drone is flown with one armband only (Player 1)."); return false; }
    if (!p.source) { toast.warn(`Connect Player ${i + 1}'s armband first.`, this.goTo("live", "Go to Live")); return false; }
    if (cfg.useAccel && !cfg.poses.length) { toast.warn("The accelerometer is on but there are no arm poses. Add a pose, or switch the accelerometer off."); return false; }
    if (cfg.useAccel && !p.armReady) { toast.warn("Record these arm poses first: " + p.missingPoses().map((d) => d.name).join(", ") + "."); return false; }
    this.controllers[i]?.destroy();
    this.controllers[i] = new KeyController(p, cfg);
    this.emit();
    return true;
  }
  stopControl(i: number) {
    this.controllers[i]?.destroy();
    this.controllers[i] = null;
    this.emit();
  }

  async saveSettings() { await store.set("settings", structuredClone(this.settings)); this.emit(); }
}

export const app = new AppState();

/** Re-render when app state changes. */
export function useApp() {
  const [, force] = useReducer((x: number) => x + 1, 0);
  useEffect(() => app.subscribe(force), []);
  return app;
}

/** Re-render at a fixed rate (for live readouts). */
export function useTicker(fps = 15, active = true) {
  const [, force] = useReducer((x: number) => x + 1, 0);
  useEffect(() => {
    if (!active) return;
    const id = setInterval(force, 1000 / fps);
    return () => clearInterval(id);
  }, [fps, active]);
}

/** Subscribe to any object with subscribe() (e.g. the bridge client). */
export function useSubscribe(src: { subscribe(l: () => void): () => void }) {
  const [, force] = useReducer((x: number) => x + 1, 0);
  useEffect(() => src.subscribe(force), [src]);
}
