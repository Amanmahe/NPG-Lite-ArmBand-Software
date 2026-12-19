// The model library: every model the user can pick from (the built-in one,
// models trained here, and models added from files), stored in IndexedDB.
//   kv "models"           ModelEntry[] (everything except the built-in model)
//   kv "modelbin:<id>"    the model itself: a .tflite ArrayBuffer, or TF.js artifacts
//   kv "builtinHidden"    true when the user removed the built-in model from the list
//   kv "activeModel"      id of the model used on start-up
import { asset } from "./paths";
import { store } from "./store";
import { TFLiteGestureModel, TfjsGestureModel, validateMeta, type GestureModel, type ModelMeta, type ModelOrigin } from "./models";

export const BUILTIN_ID = "builtin";

export interface ModelEntry {
  id: string;
  name: string;
  kind: "tflite" | "tfjs";
  origin: ModelOrigin;
  meta: ModelMeta;
  addedAt: number;
  bytes: number;
}

/** TF.js layers-model artifacts, kept in memory form (one weights buffer). */
export interface TfjsArtifacts {
  modelTopology: unknown;
  weightSpecs: unknown[];
  weightData: ArrayBuffer;
  format?: string;
  generatedBy?: string;
  convertedBy?: string | null;
  trainingConfig?: unknown;
}

const newId = () => "m" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

function concat(bufs: ArrayBuffer[]) {
  const out = new Uint8Array(bufs.reduce((n, b) => n + b.byteLength, 0));
  let o = 0;
  for (const b of bufs) { out.set(new Uint8Array(b), o); o += b.byteLength; }
  return out.buffer;
}

/** Captures a TF.js LayersModel as artifacts (no files written). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function tfjsArtifacts(model: any): Promise<TfjsArtifacts> {
  const T = globalThis.tf;
  let art: TfjsArtifacts | null = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await model.save(T.io.withSaveHandler(async (a: any) => {
    const wd = a.weightData;
    art = { ...a, weightData: Array.isArray(wd) ? concat(wd) : wd };
    return { modelArtifactsInfo: { dateSaved: new Date(), modelTopologyType: "JSON" } };
  }));
  if (!art) throw new Error("Couldn't read the trained model.");
  return art;
}

export async function loadTfjs(art: TfjsArtifacts) {
  return globalThis.tf.loadLayersModel(globalThis.tf.io.fromMemory(art));
}

class Library {
  entries: ModelEntry[] = [];
  builtin: ModelEntry | null = null;
  builtinHidden = false;
  private listeners = new Set<() => void>();
  subscribe(l: () => void) { this.listeners.add(l); return () => { this.listeners.delete(l); }; }
  private emit() { for (const l of this.listeners) l(); }

  /** Every model shown in the list, built-in first. */
  get all(): ModelEntry[] { return [...(this.builtin && !this.builtinHidden ? [this.builtin] : []), ...this.entries]; }
  find(id: string | null | undefined) { return id ? this.all.find((e) => e.id === id) ?? null : null; }

  async init() {
    this.entries = (await store.get<ModelEntry[]>("models")) ?? [];
    this.builtinHidden = !!(await store.get<boolean>("builtinHidden"));
    try {
      const meta = (await (await fetch(asset("model/meta.json"))).json()) as ModelMeta;
      const head = await fetch(asset("model/model.tflite"), { method: "HEAD" }).catch(() => null);
      this.builtin = { id: BUILTIN_ID, name: "Built-in model", kind: "tflite", origin: "builtin", meta, addedAt: 0, bytes: Number(head?.headers.get("content-length")) || 0 };
    } catch (e) { console.debug(e); this.builtin = null; }
    await this.migrateOldTrained();
    this.emit();
  }

  /** Older versions kept one trained model in TF.js's own IndexedDB: move it into the list. */
  private async migrateOldTrained() {
    if (await store.get("migratedTrained")) return;
    try {
      const meta = await store.get<ModelMeta>("trainedMeta");
      if (meta) {
        const m = await globalThis.tf.loadLayersModel("indexeddb://npg-trained-model");
        await this.addTfjs(m, meta, "My saved trained model", "trained", false);
        m.dispose();
      }
    } catch (e) { console.debug(e); }
    await store.set("migratedTrained", true);
  }

  private async save() { await store.set("models", this.entries); this.emit(); }

  private async add(e: Omit<ModelEntry, "id" | "addedAt">, bin: ArrayBuffer | TfjsArtifacts, emit = true) {
    validateMeta(e.meta);
    const entry: ModelEntry = { ...e, id: newId(), addedAt: Date.now() };
    await store.set("modelbin:" + entry.id, bin);
    this.entries.push(entry);
    if (emit) await this.save(); else await store.set("models", this.entries);
    return entry;
  }

  addTflite(buf: ArrayBuffer, meta: ModelMeta, name: string, origin: ModelOrigin = "file") {
    return this.add({ name, kind: "tflite", origin, meta, bytes: buf.byteLength }, buf);
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async addTfjs(model: any, meta: ModelMeta, name: string, origin: ModelOrigin = "trained", emit = true) {
    const art = await tfjsArtifacts(model);
    return this.add({ name, kind: "tfjs", origin, meta, bytes: art.weightData.byteLength }, art, emit);
  }
  addTfjsArtifacts(art: TfjsArtifacts, meta: ModelMeta, name: string) {
    return this.add({ name, kind: "tfjs", origin: "file", meta, bytes: art.weightData.byteLength }, art);
  }

  async rename(id: string, name: string) {
    const e = this.entries.find((x) => x.id === id);
    if (!e) return;
    e.name = name.slice(0, 60);
    await this.save();
  }

  async remove(id: string) {
    if (id === BUILTIN_ID) { this.builtinHidden = true; await store.set("builtinHidden", true); this.emit(); return; }
    this.entries = this.entries.filter((e) => e.id !== id);
    await store.del("modelbin:" + id);
    await this.save();
  }
  async showBuiltin() { this.builtinHidden = false; await store.set("builtinHidden", false); this.emit(); }

  /** The stored model file(s). */
  async data(e: ModelEntry): Promise<ArrayBuffer | TfjsArtifacts> {
    if (e.id === BUILTIN_ID) return (await fetch(asset("model/model.tflite"))).arrayBuffer();
    const bin = await store.get<ArrayBuffer | TfjsArtifacts>("modelbin:" + e.id);
    if (!bin) throw new Error(`The file for "${e.name}" is missing. Remove it and add it again.`);
    return bin;
  }

  /** A runnable model for this entry. */
  async open(e: ModelEntry): Promise<GestureModel> {
    const bin = await this.data(e);
    const m = e.kind === "tflite"
      ? await TFLiteGestureModel.load(bin as ArrayBuffer, e.meta, e.name, e.origin)
      : Object.assign(new TfjsGestureModel(await loadTfjs(bin as TfjsArtifacts), e.meta, e.name), { origin: e.origin });
    m.libraryId = e.id;
    return m;
  }

  /** A .zip with the model, ready to share or to add again later. */
  async zip(e: ModelEntry): Promise<Blob> {
    return zipModel(e.kind, await this.data(e), e.meta, e.name);
  }
}

/** Zip layout: model.tflite + meta.json, or model.json + model.weights.bin + meta.json. */
export async function zipModel(kind: "tflite" | "tfjs", bin: ArrayBuffer | TfjsArtifacts, meta: ModelMeta, name: string): Promise<Blob> {
  const JSZip = globalThis.JSZip;
  if (!JSZip) throw new Error("The page didn't finish loading. Reload it and try again.");
  const z = new JSZip();
  z.file("meta.json", JSON.stringify(meta, null, 2));
  if (kind === "tflite") {
    z.file("model.tflite", bin as ArrayBuffer);
    z.file("README.txt", `${name}\n\nA TensorFlow Lite gesture model for the NPG-Lite ArmBand web app.\nTo use it: open the Models tab, press "Add a model" and pick this .zip.\n`);
  } else {
    const a = bin as TfjsArtifacts;
    z.file("model.json", JSON.stringify({
      format: a.format ?? "layers-model", generatedBy: a.generatedBy, convertedBy: a.convertedBy ?? null,
      modelTopology: a.modelTopology, trainingConfig: a.trainingConfig,
      weightsManifest: [{ paths: ["model.weights.bin"], weights: a.weightSpecs }],
    }));
    z.file("model.weights.bin", a.weightData);
    z.file("README.txt", `${name}\n\nA TensorFlow.js gesture model trained in the NPG-Lite ArmBand web app.\nTo use it: open the Models tab, press "Add a model" and pick this .zip.\n`);
  }
  return z.generateAsync({ type: "blob" });
}

/** Safe file name from a model name. */
export const fileName = (name: string) => (name.replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "_") || "model").slice(0, 50);

/**
 * Reads models from files the user picked: a .zip made by this app, a .tflite
 * with its meta.json, or model.json + .bin weights + meta.json.
 */
export async function readModelFiles(files: File[]): Promise<{ name: string; add: () => Promise<ModelEntry> }> {
  type F = { name: string; bytes: () => Promise<ArrayBuffer>; text: () => Promise<string> };
  let list: F[] = files.map((f) => ({ name: f.name, bytes: () => f.arrayBuffer(), text: () => f.text() }));
  let base = files[0]?.name.replace(/\.(zip|tflite|json|bin)$/i, "") ?? "Model";
  const zipFile = files.find((f) => /\.zip$/i.test(f.name));
  if (zipFile) {
    const JSZip = globalThis.JSZip;
    if (!JSZip) throw new Error("The page didn't finish loading. Reload it and try again.");
    const z = await JSZip.loadAsync(await zipFile.arrayBuffer());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const entries = Object.values(z.files).filter((f: any) => !f.dir && !/(^|\/)(__MACOSX|\.)/.test(f.name)) as any[];
    list = entries.map((f) => ({ name: f.name.split("/").pop(), bytes: () => f.async("arraybuffer"), text: () => f.async("string") }));
    base = zipFile.name.replace(/\.zip$/i, "");
  }
  const jsons: { f: F; data: Record<string, unknown> }[] = [];
  for (const f of list.filter((x) => /\.json$/i.test(x.name))) {
    try { jsons.push({ f, data: JSON.parse(await f.text()) }); } catch { throw new Error(`${f.name} is not a valid JSON file.`); }
  }
  const metaJ = jsons.find((j) => Array.isArray(j.data.classes));
  const modelJ = jsons.find((j) => j.data.modelTopology);
  if (!metaJ) throw new Error("meta.json is missing. Pick the model together with its meta.json (or the .zip that has both).");
  const meta = metaJ.data as unknown as ModelMeta;
  validateMeta(meta);
  const tfl = list.find((x) => /\.tflite$/i.test(x.name));
  let name = base.replace(/[_-]+/g, " ").trim();
  if (!name || /^(model|meta|model weights)$/i.test(name)) name = "Added model" + (meta.arch ? " " + String(meta.arch).toUpperCase().replace("_", "-") : "");
  if (tfl) {
    const buf = await tfl.bytes();
    await TFLiteGestureModel.load(buf.slice(0), meta, name);   // check it really runs before saving
    return { name, add: () => library.addTflite(buf, meta, name, "file") };
  }
  if (modelJ) {
    const man = (modelJ.data.weightsManifest ?? []) as { paths: string[]; weights: unknown[] }[];
    const bufs: ArrayBuffer[] = [];
    for (const p of man.flatMap((g) => g.paths)) {
      const leaf = p.split("/").pop()!;
      const bf = list.find((x) => x.name === leaf);
      if (!bf) throw new Error(`The weights file "${leaf}" is missing. Pick it together with model.json and meta.json.`);
      bufs.push(await bf.bytes());
    }
    const d = modelJ.data;
    const art: TfjsArtifacts = {
      modelTopology: d.modelTopology, weightSpecs: man.flatMap((g) => g.weights), weightData: concat(bufs),
      format: d.format as string, generatedBy: d.generatedBy as string, convertedBy: d.convertedBy as string | null, trainingConfig: d.trainingConfig,
    };
    await loadTfjs(art).then((m: { dispose(): void }) => m.dispose());   // check it really loads before saving
    return { name, add: () => library.addTfjsArtifacts(art, meta, name) };
  }
  throw new Error("No model found. Pick a .zip from this app, a .tflite with its meta.json, or model.json + its .bin + meta.json.");
}

export const library = new Library();
