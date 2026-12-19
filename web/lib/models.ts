// Model backends. predict() takes a RAW filtered window (ws*nc floats, oldest
// first) and returns class probabilities; z-score normalisation happens here.
import { asset } from "./paths";

export interface ModelMeta {
  arch?: string;
  window_size: number;
  stride?: number;
  num_channels: number;
  sampling_rate: number;
  classes: string[];
  scaler_mean: number[];
  scaler_std: number[];
  test_accuracy?: number;
  [k: string]: unknown;
}

/** Where a model came from, so the UI can say clearly which one is running. */
export type ModelOrigin = "builtin" | "trained" | "file";
export const ORIGIN_LABEL: Record<ModelOrigin, string> = { builtin: "Built-in", trained: "Trained by you", file: "Loaded from file" };

/** A short, human name for a model, e.g. "My trained model · CNN · 92% · 16 Dec 14:05". */
export function describeModel(meta: ModelMeta, base: string) {
  const parts = [base];
  if (meta.arch) parts.push(String(meta.arch).toUpperCase().replace("_", "-"));
  if (typeof meta.test_accuracy === "number") parts.push(`${Math.round(meta.test_accuracy * 100)}% test`);
  const at = typeof meta.trained_at === "string" ? new Date(meta.trained_at) : null;
  if (at && !isNaN(at.getTime())) parts.push("trained " + at.toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }));
  return parts.join(" · ");
}

export interface GestureModel {
  kind: "tflite" | "tfjs";
  origin: ModelOrigin;
  label: string;
  meta: ModelMeta;
  bytes?: number;
  /** Its id in the model library (lib/library.ts), if it is saved there. */
  libraryId?: string;
  predict(window: Float32Array): Promise<Float32Array>;
  dispose(): void;
}

export function validateMeta(meta: ModelMeta) {
  for (const k of ["window_size", "num_channels", "classes", "scaler_mean", "scaler_std", "sampling_rate"]) {
    if ((meta as Record<string, unknown>)[k] === undefined) throw new Error(`meta.json is missing "${k}"`);
  }
  if (![250, 500].includes(meta.sampling_rate)) throw new Error(`sampling_rate ${meta.sampling_rate} not supported (250 or 500 only)`);
  if (meta.num_channels !== 6) throw new Error(`One band = 6 channels (3 EMG + 3 accel); this model expects ${meta.num_channels}.`);
}

function normalize(w: Float32Array, meta: ModelMeta) {
  const nc = meta.num_channels, mean = meta.scaler_mean;
  const std = meta.scaler_std.map((s) => (Math.abs(s) < 1e-8 ? 1 : s));
  const out = new Float32Array(w.length);
  for (let i = 0; i < w.length; i++) { const c = i % nc; out[i] = (w[i] - mean[c]) / std[c]; }
  return out;
}

let wasmPathSet = false;

/** TensorFlow Lite model run by the TFLite WebAssembly runtime (tfjs-tflite). */
export class TFLiteGestureModel implements GestureModel {
  kind = "tflite" as const;
  bytes = 0;
  libraryId?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private model: any;
  private constructor(public meta: ModelMeta, public label: string, public origin: ModelOrigin) {}

  static async load(src: string | ArrayBuffer, meta: ModelMeta, label = "TFLite model", origin: ModelOrigin = "file") {
    validateMeta(meta);
    if (!wasmPathSet) { globalThis.tflite.setWasmPath(new URL(asset("vendor/"), location.href).href); wasmPathSet = true; }
    const m = new TFLiteGestureModel(meta, label, origin);
    const buf = typeof src === "string" ? await (await fetch(src)).arrayBuffer() : src;
    m.bytes = buf.byteLength;
    m.model = await globalThis.tflite.loadTFLiteModel(buf, { numThreads: 1 });
    const shape: number[] = m.model.inputs[0].shape;
    if (shape[1] !== meta.window_size || shape[2] !== meta.num_channels) {
      throw new Error(`TFLite input [${shape}] doesn't match meta.json (${meta.window_size} x ${meta.num_channels})`);
    }
    return m;
  }
  async predict(window: Float32Array) {
    const T = globalThis.tf;
    const input = T.tensor3d(normalize(window, this.meta), [1, this.meta.window_size, this.meta.num_channels]);
    let out = this.model.predict(input);
    if (!(out instanceof T.Tensor)) out = Object.values(out)[0];
    const probs = await out.data();
    input.dispose(); out.dispose();
    return Float32Array.from(probs as ArrayLike<number>);
  }
  dispose() { /* freed with the page */ }
}

/** TensorFlow.js model (what in-browser training produces). */
export class TfjsGestureModel implements GestureModel {
  kind = "tfjs" as const;
  origin: ModelOrigin = "trained";
  libraryId?: string;
  get bytes(): number { try { return (this.model?.getWeights() ?? []).reduce((n: number, w: { size: number }) => n + w.size * 4, 0); } catch { return 0; } }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(public model: any, public meta: ModelMeta, public label: string) { validateMeta(meta); }
  static async loadUrl(url: string, meta: ModelMeta, label: string) {
    return new TfjsGestureModel(await globalThis.tf.loadLayersModel(url), meta, label);
  }
  private disposed = false;
  async predict(window: Float32Array) {
    if (this.disposed) throw new Error("This model was replaced.");
    const T = globalThis.tf;
    const out = T.tidy(() => this.model.predict(T.tensor3d(normalize(window, this.meta), [1, this.meta.window_size, this.meta.num_channels])));
    const probs = await out.data();
    out.dispose();
    return Float32Array.from(probs as ArrayLike<number>);
  }
  /** Frees the model's memory. Safe to call more than once. */
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    try { this.model?.dispose(); } catch (e) { console.debug(e); }
  }
}
