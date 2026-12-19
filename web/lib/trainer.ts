// In-browser training with TensorFlow.js, mirroring train_gesture_model.py.
// Layer order matches the original model_architectures.py.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { windowStarts, mulberry32, NC } from "./dataset";
import type { Session } from "./store";
import type { ModelMeta } from "./models";

export type Arch = "cnn" | "cnn_lstm" | "lstm";

export function buildModel(arch: Arch, ws: number, nc: number, k: number) {
  const T = globalThis.tf, L = T.layers;
  const lstm = (units: number, returnSequences = false) => L.lstm({ units, returnSequences, recurrentActivation: "sigmoid" });
  const input = T.input({ shape: [ws, nc], name: "emg_window" });
  let x = input;
  if (arch !== "lstm") {
    x = L.conv1d({ filters: 32, kernelSize: 7, padding: "same", activation: "relu" }).apply(x);
    x = L.batchNormalization().apply(x);
    x = L.maxPooling1d({ poolSize: 2 }).apply(x);
    x = L.conv1d({ filters: 64, kernelSize: 5, padding: "same", activation: "relu" }).apply(x);
    x = L.batchNormalization().apply(x);
    x = L.maxPooling1d({ poolSize: 2 }).apply(x);
  }
  if (arch === "cnn") {
    x = L.conv1d({ filters: 128, kernelSize: 3, padding: "same", activation: "relu" }).apply(x);
    x = L.batchNormalization().apply(x);
    x = L.globalAveragePooling1d().apply(x);
    x = L.dense({ units: 64, activation: "relu" }).apply(x);
    x = L.dropout({ rate: 0.3 }).apply(x);
  } else if (arch === "cnn_lstm") {
    x = lstm(64, true).apply(x); x = L.dropout({ rate: 0.3 }).apply(x);
    x = lstm(32).apply(x); x = L.dropout({ rate: 0.3 }).apply(x);
    x = L.dense({ units: 32, activation: "relu" }).apply(x);
  } else {
    x = L.bidirectional({ layer: lstm(64, true) }).apply(x); x = L.dropout({ rate: 0.3 }).apply(x);
    x = L.bidirectional({ layer: lstm(32) }).apply(x); x = L.dropout({ rate: 0.3 }).apply(x);
    x = L.dense({ units: 32, activation: "relu" }).apply(x);
  }
  const out = L.dense({ units: k, activation: "softmax" }).apply(x);
  return T.model({ inputs: input, outputs: out, name: "emg_" + arch });
}

export interface Part { X: Float32Array; y: Int32Array; n: number }
export interface Dataset { classes: string[]; counts: number[]; mean: number[]; std: number[]; ws: number; stride: number; train: Part; val: Part; test: Part }

export function buildDataset(sessions: Session[], ws = 250, stride = 125, seed = 42): Dataset {
  const classes = [...new Set(sessions.map((s) => s.gesture))].sort();
  const byClass: [number, number, number][][] = classes.map(() => []);
  sessions.forEach((s, si) => { const ci = classes.indexOf(s.gesture); for (const st of windowStarts(s, ws, stride)) byClass[ci].push([si, st, ci]); });
  if (!byClass.some((a) => a.length)) throw new Error("No windows: recordings are shorter than one window or have no clean segments.");
  const rnd = mulberry32(seed);
  const split = { train: [] as [number, number, number][], val: [] as [number, number, number][], test: [] as [number, number, number][] };
  for (const arr of byClass) {
    for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; }
    const nT = Math.round(arr.length * 0.15), nV = Math.round(arr.length * 0.15);
    split.test.push(...arr.slice(0, nT)); split.val.push(...arr.slice(nT, nT + nV)); split.train.push(...arr.slice(nT + nV));
  }
  const views = sessions.map((s) => new Float32Array(s.data));
  const sum = new Float64Array(NC), sq = new Float64Array(NC);
  let cnt = 0;
  for (const [si, st] of split.train) {
    const v = views[si];
    for (let t = 0; t < ws; t++) { const o = (st + t) * NC; for (let c = 0; c < NC; c++) { sum[c] += v[o + c]; sq[c] += v[o + c] ** 2; } }
    cnt += ws;
  }
  const mean = Array.from(sum, (s) => s / cnt);
  const std = Array.from(sq, (q, c) => Math.sqrt(Math.max(q / cnt - mean[c] ** 2, 0)) || 1);
  const mat = (list: [number, number, number][]): Part => {
    const X = new Float32Array(list.length * ws * NC), y = new Int32Array(list.length);
    list.forEach(([si, st, ci], k) => {
      const v = views[si], base = k * ws * NC;
      for (let t = 0; t < ws; t++) { const o = (st + t) * NC, d = base + t * NC; for (let c = 0; c < NC; c++) X[d + c] = (v[o + c] - mean[c]) / std[c]; }
      y[k] = ci;
    });
    return { X, y, n: list.length };
  };
  return { classes, counts: byClass.map((a) => a.length), mean, std, ws, stride, train: mat(split.train), val: mat(split.val), test: mat(split.test) };
}

export interface EpochRec { epoch: number; loss: number; acc: number; valLoss: number; valAcc: number; lr: number; sec: number }

export async function train(ds: Dataset, o: { arch: Arch; epochs: number; batchSize: number; lr?: number; patience?: number; onEpoch: (r: EpochRec, h: EpochRec[]) => void; shouldStop: () => boolean }) {
  const T = globalThis.tf, k = ds.classes.length;
  const model = buildModel(o.arch, ds.ws, NC, k);
  let lr = o.lr ?? 1e-3;
  const opt = T.train.adam(lr);
  model.compile({ optimizer: opt, loss: "categoricalCrossentropy", metrics: ["accuracy"] });
  const tens = (p: Part) => ({ x: T.tensor3d(p.X, [p.n, ds.ws, NC]), y: T.oneHot(T.tensor1d(p.y, "int32"), k).toFloat() });
  const tr = tens(ds.train), va = tens(ds.val);
  let best = -1, bestW: any[] | null = null, since = 0, bestLoss = Infinity, sinceLoss = 0;
  const hist: EpochRec[] = [];
  try {
    for (let ep = 1; ep <= o.epochs && !o.shouldStop(); ep++) {
      const t0 = performance.now();
      const h = await model.fit(tr.x, tr.y, { epochs: 1, batchSize: o.batchSize, shuffle: true, verbose: 0 });
      const [vl, vaT] = model.evaluate(va.x, va.y, { batchSize: 128 });
      const valLoss = (await vl.data())[0], valAcc = (await vaT.data())[0];
      vl.dispose(); vaT.dispose();
      const r: EpochRec = { epoch: ep, loss: h.history.loss[0], acc: (h.history.acc ?? h.history.accuracy)[0], valLoss, valAcc, lr, sec: (performance.now() - t0) / 1000 };
      hist.push(r);
      if (valAcc > best) { best = valAcc; since = 0; bestW?.forEach((w) => w.dispose()); bestW = model.getWeights().map((w: any) => w.clone()); } else since++;
      if (valLoss < bestLoss) { bestLoss = valLoss; sinceLoss = 0; } else if (++sinceLoss >= 5) { lr *= 0.5; opt.learningRate = lr; sinceLoss = 0; }
      o.onEpoch(r, hist);
      await T.nextFrame();
      if (since >= (o.patience ?? 10)) break;
    }
    if (bestW) model.setWeights(bestW);
  } finally { bestW?.forEach((w) => w.dispose()); T.dispose([tr.x, tr.y, va.x, va.y]); }
  return model;
}

export interface EvalResult { acc: number; cm: number[][]; report: { cls: string; precision: number; recall: number; f1: number; support: number }[] }

export async function evaluate(model: any, part: Part, ds: Dataset): Promise<EvalResult> {
  const T = globalThis.tf, k = ds.classes.length;
  const cm = Array.from({ length: k }, () => new Array(k).fill(0));
  if (!part.n) return { acc: NaN, cm, report: [] };
  const x = T.tensor3d(part.X, [part.n, ds.ws, NC]);
  const p = model.predict(x, { batchSize: 128 });
  const am = p.argMax(-1);
  const pred = await am.data();
  T.dispose([x, p, am]);
  let ok = 0;
  for (let i = 0; i < part.n; i++) { cm[part.y[i]][pred[i]]++; if (part.y[i] === pred[i]) ok++; }
  const report = ds.classes.map((cls, i) => {
    const tp = cm[i][i], support = cm[i].reduce((a, b) => a + b, 0), predN = cm.reduce((a, r) => a + r[i], 0);
    const precision = predN ? tp / predN : 0, recall = support ? tp / support : 0;
    return { cls, precision, recall, f1: precision + recall ? (2 * precision * recall) / (precision + recall) : 0, support };
  });
  return { acc: ok / part.n, cm, report };
}

export function makeMeta(ds: Dataset, arch: Arch, res: { train: EvalResult; val: EvalResult; test: EvalResult }, subjects: string[]): ModelMeta {
  return {
    arch, window_size: ds.ws, stride: ds.stride, num_channels: NC,
    channel_columns: ["ch1", "ch2", "ch3", "accel_x", "accel_y", "accel_z"], sampling_rate: 500,
    classes: ds.classes, scaler_mean: ds.mean, scaler_std: ds.std, used_beep_marker: true, subjects,
    train_accuracy: res.train.acc, val_accuracy: res.val.acc, test_accuracy: res.test.acc,
    test_confusion_matrix: res.test.cm, trained_in: "browser (TensorFlow.js)", trained_at: new Date().toISOString(),
  };
}
