// CSV / beep.json / zip compatible with record_gesture.py + train_gesture_model.py.
import type { Session, SessionMeta } from "./store";

export const NC = 6;

export function parseCsv(text: string) {
  const nl = text.indexOf("\n");
  const header = text.slice(0, nl).trim().split(",");
  const idx = header.map((h, i) => [h.trim(), i] as const).filter(([h]) => h.startsWith("ch") || h.startsWith("accel")).map(([, i]) => i);
  if (idx.length !== NC) throw new Error(`expected 6 feature columns (ch1-3 + accel_x/y/z), found ${idx.length}`);
  const tsIdx = header.indexOf("timestamp");
  const lines = text.slice(nl + 1).split("\n");
  const data = new Float32Array(lines.length * NC);
  let n = 0, t0: number | null = null;
  for (const line of lines) {
    if (line.length < 3) continue;
    const p = line.split(",");
    if (t0 === null && tsIdx >= 0) t0 = parseFloat(p[tsIdx]);
    const o = n * NC;
    for (let c = 0; c < NC; c++) data[o + c] = parseFloat(p[idx[c]]);
    n++;
  }
  return { data: data.slice(0, n * NC), n, t0 };
}

export function toCsv(s: Session) {
  const d = new Float32Array(s.data), t0 = s.created / 1000, sr = s.sr || 500;
  const out = ["timestamp,counter,ch1,ch2,ch3,accel_x,accel_y,accel_z"];
  for (let i = 0; i < s.n; i++) {
    const o = i * NC;
    out.push(`${(t0 + i / sr).toFixed(6)},${i % 256},${d[o]},${d[o + 1]},${d[o + 2]},${d[o + 3]},${d[o + 4]},${d[o + 5]}`);
  }
  return out.join("\n") + "\n";
}

export function toBeepJson(s: SessionMeta) {
  const sr = s.sr || 500, t0 = s.created / 1000;
  return JSON.stringify({
    mode: s.mode,
    reps: s.reps.map((r) => ({ go_time: t0 + r.go / sr, stop_time: r.stop == null ? null : t0 + r.stop / sr, hold_sec: r.holdSec ?? null })),
    rep_sample_indices: s.reps.map((r) => ({ go: r.go, stop: r.stop ?? null })),
    reaction_delay_sec: s.reactionDelay ?? 0.3,
    gesture_hold_range_sec: s.holdRange ?? null,
    segments: s.segments,
    total_samples: s.n,
    recorded_with: "NPG ArmBand Next",
  }, null, 2);
}

function stamp(ms: number) {
  const d = new Date(ms), p = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
export const baseName = (s: SessionMeta) => s.fileBase || `${s.gesture}_trial${s.trial}_${stamp(s.created)}_web`;
export const cleanSeconds = (s: SessionMeta) => s.segments.reduce((a, [x, y]) => a + (y - x), 0) / (s.sr || 500);

export function windowStarts(s: SessionMeta, ws: number, stride: number) {
  const segs = s.segments?.length ? s.segments : [[0, s.n] as [number, number]];
  const starts: number[] = [];
  for (const [a0, b0] of segs) {
    const a = Math.max(0, a0 | 0), b = Math.min(s.n, b0 | 0);
    for (let st = a; st + ws <= b; st += stride) starts.push(st);
  }
  return starts;
}

export function mulberry32(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export async function exportZip(list: SessionMeta[], getFull: (id: number) => Promise<Session>): Promise<Blob> {
  const zip = new globalThis.JSZip();
  const index: { subjects: Record<string, Record<string, { sessions: unknown[] }>> } = { subjects: {} };
  for (const meta of list) {
    const s = await getFull(meta.id!);
    const base = baseName(s), dir = `training_data/${s.subject}/${s.gesture}/`;
    zip.file(dir + base + ".csv", toCsv(s));
    zip.file(dir + base + ".beep.json", toBeepJson(s));
    const subj = (index.subjects[s.subject] ||= {});
    const g = (subj[s.gesture] ||= { sessions: [] });
    g.sessions.push({
      trial: s.trial, csv: base + ".csv", beep_json: base + ".beep.json",
      recorded_at: new Date(s.created).toISOString().slice(0, 19), mode: s.mode,
      num_samples: s.n, num_channels: 3, num_segments: s.segments.length,
      total_valid_samples: s.segments.reduce((a, [x, y]) => a + y - x, 0),
      include_in_training: s.include !== false,
    });
  }
  zip.file("training_data/dataset_index.json", JSON.stringify(index, null, 2));
  return zip.generateAsync({ type: "blob", compression: "DEFLATE" });
}

export interface InFile { path: string; text: () => Promise<string> }

export async function importFiles(files: InFile[], onProgress: (k: number, n: number, path: string) => void) {
  const byPath = new Map(files.map((f) => [f.path, f]));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let index: any = null;
  const idxFile = files.find((f) => f.path.endsWith("dataset_index.json"));
  if (idxFile) { try { index = JSON.parse(await idxFile.text()); } catch { /* ignore */ } }
  const csvs = files.filter((f) => f.path.toLowerCase().endsWith(".csv"));
  const sessions: Session[] = [], errors: string[] = [];
  let k = 0;
  for (const f of csvs) {
    onProgress(++k, csvs.length, f.path);
    try {
      const parts = f.path.split("/").filter(Boolean);
      const base = parts[parts.length - 1].replace(/\.csv$/i, "");
      const m = base.match(/^([A-Za-z0-9-]+)_trial(\d+)/);
      let gesture = parts.length >= 2 ? parts[parts.length - 2] : "";
      let subject = parts.length >= 3 ? parts[parts.length - 3] : "";
      if (!gesture || gesture === "training_data") gesture = m ? m[1] : "unknown";
      if (!subject || subject === "training_data") subject = "imported";
      const trial = m ? parseInt(m[2], 10) : 1;
      const parsed = parseCsv(await f.text());
      let segments: [number, number][] = [[0, parsed.n]];
      let mode: Session["mode"] = gesture === "rest" ? "continuous" : "reps";
      let reps: Session["reps"] = [], hasBeep = false;
      const beep = byPath.get(f.path.replace(/\.csv$/i, ".beep.json"));
      if (beep) {
        const bj = JSON.parse(await beep.text());
        if (bj.segments) { segments = bj.segments; hasBeep = true; }
        mode = bj.mode || mode;
        reps = (bj.rep_sample_indices || []).map((r: { go: number; stop: number | null }) => ({ go: r.go, stop: r.stop }));
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const hit = index?.subjects?.[subject]?.[gesture]?.sessions?.find((x: any) => x.trial === trial);
      sessions.push({
        subject, gesture, trial, created: parsed.t0 ? parsed.t0 * 1000 : Date.now(), sr: 500,
        n: parsed.n, data: parsed.data.buffer as ArrayBuffer, segments, reps, mode,
        include: !(hit && hit.include_in_training === false), hasBeep, fileBase: base, source: "imported",
      });
    } catch (e) { errors.push(`${f.path}: ${(e as Error).message}`); }
  }
  return { sessions, errors };
}

export async function filesFromZip(blob: Blob): Promise<InFile[]> {
  const zip = await globalThis.JSZip.loadAsync(blob);
  const files: InFile[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  zip.forEach((path: string, entry: any) => { if (!entry.dir) files.push({ path, text: () => entry.async("string") }); });
  return files;
}
