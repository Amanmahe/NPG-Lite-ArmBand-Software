"use client";
import { useEffect, useRef, useState } from "react";
import { app, useApp } from "@/lib/app";
import { store } from "@/lib/store";
import { buildDataset, evaluate, makeMeta, train, type Arch, type Dataset, type EpochRec, type EvalResult } from "@/lib/trainer";
import { TfjsGestureModel } from "@/lib/models";
import { download } from "@/lib/download";
import { library, zipModel, tfjsArtifacts, fileName } from "@/lib/library";
import { fitCanvas, useCanvasResize } from "@/lib/canvas";

function Chart({ hist }: { hist: EpochRec[] }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const size = useCanvasResize(ref);
  useEffect(() => {
    const c = ref.current; if (!c || !c.clientWidth) return;
    const { g, W, H } = fitCanvas(c), P = 46;
    g.clearRect(0, 0, W, H);
    g.strokeStyle = "#343a5c";
    for (let i = 0; i <= 4; i++) { const y = P / 2 + ((H - P) * i) / 4; g.beginPath(); g.moveTo(P, y); g.lineTo(W - 8, y); g.stroke(); }
    g.fillStyle = "#a09fba"; g.font = '11px "DM Sans Variable", sans-serif';
    ["100%", "75%", "50%", "25%", "0%"].forEach((t, i) => g.fillText(t, 10, P / 2 + ((H - P) * i) / 4 + 3));
    if (!hist.length) return;
    const n = Math.max(hist.length, 2);
    const X = (i: number) => P + ((W - P - 8) * i) / (n - 1), Y = (v: number) => P / 2 + (H - P) * (1 - Math.max(0, Math.min(1, v)));
    const ml = Math.max(...hist.map((h) => Math.max(h.loss, h.valLoss)), 1e-6);
    const series: [keyof EpochRec, string, number, string][] = [["acc", "#f0b07a", 1, "train acc"], ["valAcc", "#8bb8e8", 1, "val acc"], ["loss", "#74769a", ml, "train loss"], ["valLoss", "#9bd0a8", ml, "val loss"]];
    let lx = P + 4;
    for (const [k, col, sc, name] of series) {
      g.strokeStyle = col; g.lineWidth = 2; g.beginPath();
      hist.forEach((h, i) => { const y = Y((h[k] as number) / sc); if (i) g.lineTo(X(i), y); else g.moveTo(X(i), y); });
      g.stroke();
      g.fillStyle = col; g.fillRect(lx, H - 12, 8, 8); g.font = '11px "DM Sans Variable", sans-serif'; g.fillText(name, lx + 12, H - 4); lx += 82;
    }
  }, [hist, size]);
  return <canvas ref={ref} id="trChart" />;
}

export default function TrainTab({ active, goLive }: { active: boolean; goLive: () => void }) {
  const a = useApp();
  const [arch, setArch] = useState<Arch>("cnn");
  const [subject, setSubject] = useState("");
  const [subjects, setSubjects] = useState<string[]>([]);
  const [epochs, setEpochs] = useState(40);
  const [batch, setBatch] = useState(32);
  const [log, setLog] = useState<string[]>([]);
  const [hist, setHist] = useState<EpochRec[]>([]);
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<{ r: { train: EvalResult; val: EvalResult; test: EvalResult }; ds: Dataset } | null>(null);
  const stop = useRef(false);
  const logRef = useRef<HTMLPreElement>(null);

  const [ready, setReady] = useState<{ n: number; gestures: string[] } | null>(null);
  useEffect(() => {
    if (!active) return;
    void store.listSessions().then((l) => {
      setSubjects([...new Set(l.map((s) => s.subject))]);
      const use = l.filter((s) => s.include !== false && (!subject || s.subject === subject));
      setReady({ n: use.length, gestures: [...new Set(use.map((s) => s.gesture))].sort() });
    });
  }, [active, subject]);
  useEffect(() => { logRef.current?.scrollTo(0, 1e9); }, [log]);
  const say = (m: string) => setLog((l) => [...l, m]);

  async function run() {
    setLog([]); setHist([]); setRes(null); stop.current = false; setBusy(true);
    try {
      const metas = (await store.listSessions()).filter((s) => s.include !== false && (!subject || s.subject === subject));
      if (!metas.length) throw new Error("No recordings ticked for training. Record or import some first.");
      say(`Loading ${metas.length} recording(s)…`);
      const sessions = await Promise.all(metas.map((m) => store.getSession(m.id!)));
      const ds = buildDataset(sessions);
      say(`Classes: ${ds.classes.join(", ")}`);
      say(`Windows per class: ${ds.classes.map((c, i) => `${c}=${ds.counts[i]}`).join(", ")}`);
      say(`Train/Val/Test: ${ds.train.n}/${ds.val.n}/${ds.test.n}`);
      if (!ds.classes.includes("rest")) say("Warning: no 'rest' class - the model will always force an active gesture. Record rest too.");
      if (ds.classes.length < 2) throw new Error("Need at least 2 gesture classes to train.");
      await globalThis.tf.ready();
      say(`TensorFlow.js backend: ${globalThis.tf.getBackend()} · training ${arch}…`);
      const model = await train(ds, {
        arch, epochs, batchSize: batch, shouldStop: () => stop.current,
        onEpoch: (r, h) => { setHist([...h]); say(`epoch ${String(r.epoch).padStart(3)}  loss ${r.loss.toFixed(4)}  acc ${(r.acc * 100).toFixed(1)}%  val_acc ${(r.valAcc * 100).toFixed(1)}%  ${r.sec.toFixed(1)}s`); },
      });
      say("Evaluating…");
      const r = { train: await evaluate(model, ds.train, ds), val: await evaluate(model, ds.val, ds), test: await evaluate(model, ds.test, ds) };
      const meta = makeMeta(ds, arch, r, [...new Set(sessions.map((s) => s.subject))]);
      const old = a.trained?.wrapper;
      // Saved to the model list straight away, so it is never lost.
      const n = library.entries.filter((e) => e.origin === "trained").length + 1;
      let name = `My model ${n}`;
      while (library.all.some((e) => e.name === name)) name = `My model ${n + 1}`;
      const wrapper = new TfjsGestureModel(model, meta, name);
      try { wrapper.libraryId = (await library.addTfjs(model, meta, name, "trained")).id; say(`Saved as "${name}" in the Models tab.`); }
      catch (e) { say("Couldn't save it in the browser: " + (e as Error).message); a.showError(e); }
      a.trained = { model, meta, wrapper };
      // The previous trained model may still be running live: it is freed when Live switches away from it.
      if (old && old !== a.model) old.dispose();
      setRes({ r, ds });
      say(`Done. Test accuracy ${(r.test.acc * 100).toFixed(1)}%`);
    } catch (e) { say("ERROR: " + (e as Error).message); a.showError(e); }
    finally { setBusy(false); }
  }

  async function downloadTrained() {
    const t = a.trained;
    if (!t) return;
    try { download(fileName(t.wrapper.label) + ".zip", await zipModel("tfjs", await tfjsArtifacts(t.model), t.meta, t.wrapper.label), "application/zip"); }
    catch (e) { a.showError(e); }
  }

  const pct = (v: number) => (v * 100).toFixed(1) + "%";
  return (
    <div className="grid2">
      <div className="card">
        <h3>Teach a new model</h3>
        <p className="muted">The app learns your gestures from your recordings. It takes a minute or two. When it is done, the new model is saved on the <b>Models</b> tab.</p>
        {ready && ready.n === 0 && (
          <div className="nextStep warn">
            <span>There are no recordings to learn from yet. Record <b>rest</b> and each gesture first.</span>
            <button className="primary" onClick={() => app.setTab("record")}>Go to Record</button>
          </div>
        )}
        {ready && ready.n > 0 && (
          <div className={"nextStep" + (ready.gestures.length < 2 || !ready.gestures.includes("rest") ? " warn" : "")}>
            <span>
              {ready.n} recording{ready.n === 1 ? "" : "s"} ready: {ready.gestures.join(", ")}.
              {ready.gestures.length < 2 ? " You need at least 2 different gestures." : !ready.gestures.includes("rest") ? " Record rest too, or the model will never rest." : ""}
            </span>
            <button className="ghost" onClick={() => app.setTab("data")}>Check recordings</button>
          </div>
        )}
        <div className="form">
          <label>Whose recordings
            <select value={subject} disabled={busy} onChange={(e) => setSubject(e.target.value)}>
              <option value="">everyone ({subjects.length})</option>
              {subjects.map((s) => <option key={s}>{s}</option>)}
            </select>
          </label>
          <label>Model type
            <select value={arch} disabled={busy} onChange={(e) => setArch(e.target.value as Arch)}>
              <option value="cnn">Fast (CNN) - recommended</option>
              <option value="cnn_lstm">Careful (CNN-LSTM) - slower</option>
              <option value="lstm">Slowest (BiLSTM)</option>
            </select>
          </label>
        </div>
        <details>
          <summary>Advanced</summary>
          <div className="form">
            <label>Max epochs <input type="number" min={1} max={200} value={epochs} disabled={busy} onChange={(e) => setEpochs(Number(e.target.value) || 40)} /></label>
            <label>Batch size <input type="number" min={8} max={256} value={batch} disabled={busy} onChange={(e) => setBatch(Number(e.target.value) || 32)} /></label>
          </div>
          <p className="muted small">Same pipeline as <code>train_gesture_model.py</code>: 0.5 s windows inside the clean beep segments, 70/15/15 split, z-score, early stopping.</p>
        </details>
        <div className="row">
          <button className="primary" disabled={busy || !ready || ready.gestures.length < 2} onClick={() => void run()}>{busy ? "Training…" : "Start training"}</button>
          <button className="danger" disabled={!busy} onClick={() => { stop.current = true; say("Stopping after this round…"); }}>Stop early</button>
        </div>
        {log.length > 0 && <pre ref={logRef} className="log">{log.join("\n")}</pre>}
      </div>
      <div className="card">
        <h3>Progress</h3>
        <Chart hist={hist} />
        {!hist.length && !res && <p className="muted small center">{busy ? "Getting the recordings ready…" : "The lines show how well the model is learning. Higher is better."}</p>}
        {res && (
          <>
            {(() => {
              const t = res.r.test.acc;
              const worst = [...res.r.test.report].sort((x, y) => x.recall - y.recall)[0];
              return (
                <div className={"nextStep" + (t < 0.8 ? " warn" : "")}>
                  <span>
                    <b style={{ fontSize: 18 }}>Score: {Math.round(t * 100)}%</b>{" "}
                    {t >= 0.9 ? "Great! The model knows your gestures well." : t >= 0.8 ? "Good. It should work well." : "Not great yet. Record more tries of each gesture and train again."}
                    {worst && worst.recall < 0.8 ? ` It finds "${worst.cls}" hardest: record more of it.` : ""}
                  </span>
                </div>
              );
            })()}
            <div className="row wrap">
              {a.model && a.model === a.trained?.wrapper
                ? <span className="pill ok">This model is running live now</span>
                : <button className="primary" onClick={() => { if (a.trained) { a.setModel(a.trained.wrapper); goLive(); } }}>Use this model live</button>}
              <button className="ghost" onClick={() => void downloadTrained()}>Download model (.zip)</button>
              <button className="ghost" onClick={() => app.setTab("models")}>Open Models</button>
              {a.trained && <span className="muted small">{a.trained.wrapper.libraryId ? `Saved as "${a.trained.wrapper.label}".` : "Not saved in the browser - download it to keep it."}</span>}
            </div>
            <details>
              <summary>Details</summary>
              <p className="small">Train <b>{pct(res.r.train.acc)}</b> · Val <b>{pct(res.r.val.acc)}</b> · Test <b>{pct(res.r.test.acc)}</b></p>
            <table className="cm">
              <tbody>
                <tr><th className="muted small">true / predicted</th>{res.ds.classes.map((c) => <th key={c}>{c}</th>)}</tr>
                {res.ds.classes.map((c, i) => {
                  const mx = Math.max(1, ...res.r.test.cm[i]);
                  return <tr key={c}><th>{c}</th>{res.r.test.cm[i].map((v, j) => <td key={j} style={{ background: `rgba(240,176,122,${Math.min(0.8, (v / mx) * 0.8)})`, fontWeight: i === j ? 700 : 400 }}>{v}</td>)}</tr>;
                })}
              </tbody>
            </table>
            <table className="cm">
              <tbody>
                <tr><th>class</th><th>precision</th><th>recall</th><th>f1</th><th>n</th></tr>
                {res.r.test.report.map((r) => <tr key={r.cls}><td>{r.cls}</td><td>{r.precision.toFixed(3)}</td><td>{r.recall.toFixed(3)}</td><td>{r.f1.toFixed(3)}</td><td>{r.support}</td></tr>)}
              </tbody>
            </table>
            </details>
            <p className="muted small">The .zip has <code>model.json</code>, <code>model.weights.bin</code> and <code>meta.json</code>. Add it again any time on the <b>Models</b> tab.</p>
          </>
        )}
      </div>
    </div>
  );
}
