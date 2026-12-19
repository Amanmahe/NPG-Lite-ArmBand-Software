"use client";
import { useRef, useState } from "react";
import { useApp, useSubscribe } from "@/lib/app";
import { library, readModelFiles, fileName, BUILTIN_ID, type ModelEntry } from "@/lib/library";
import { ORIGIN_LABEL } from "@/lib/models";
import { download } from "@/lib/download";
import { toast } from "@/lib/toast";

const kb = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

function details(e: ModelEntry) {
  const m = e.meta, parts: string[] = [];
  if (m.arch) parts.push(String(m.arch).toUpperCase().replace("_", "-"));
  if (typeof m.test_accuracy === "number") parts.push(`${Math.round(m.test_accuracy * 100)}% test accuracy`);
  parts.push(e.kind === "tflite" ? "TensorFlow Lite" : "TensorFlow.js");
  if (e.bytes) parts.push(kb(e.bytes));
  const when = typeof m.trained_at === "string" ? new Date(m.trained_at) : e.addedAt ? new Date(e.addedAt) : null;
  if (when && !isNaN(when.getTime())) parts.push((typeof m.trained_at === "string" ? "trained " : "added ") + when.toLocaleString([], { dateStyle: "medium", timeStyle: "short" }));
  return parts.join(" · ");
}

function ModelRow({ e }: { e: ModelEntry }) {
  const a = useApp();
  const [busy, setBusy] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [name, setName] = useState(e.name);
  const using = a.model?.libraryId === e.id;
  const run = async (what: string, fn: () => Promise<void>) => {
    setBusy(what);
    try { await fn(); } catch (err) { a.showError(err); } finally { setBusy(""); }
  };
  const subjects = Array.isArray(e.meta.subjects) && e.meta.subjects.length ? (e.meta.subjects as string[]).join(", ") : "";
  return (
    <div className={"modelRow" + (using ? " on" : "")}>
      <div className="row">
        <span className={"originBadge " + e.origin}>{ORIGIN_LABEL[e.origin]}</span>
        {e.id === BUILTIN_ID
          ? <b className="grow">{e.name}</b>
          : <input className="grow modelRename" value={name} maxLength={60} aria-label="Model name"
              onChange={(ev) => setName(ev.target.value)}
              onBlur={() => { const n = name.trim() || e.name; setName(n); if (n !== e.name) void library.rename(e.id, n).then(() => { if (a.model?.libraryId === e.id) { a.model.label = n; a.emit(); } }); }}
              onKeyDown={(ev) => { if (ev.key === "Enter") (ev.target as HTMLInputElement).blur(); }} />}
        {using && <span className="chip ok">Using now</span>}
      </div>
      <div className="muted small">{details(e)}</div>
      <div className="muted small">Gestures: <b>{e.meta.classes.join(", ")}</b>{subjects ? ` · recorded by ${subjects}` : ""}</div>
      <div className="row wrap">
        {confirm ? (
          <>
            <span className="small grow">Remove “{e.name}”? {e.id === BUILTIN_ID ? "You can bring it back later." : "Download it first if you want to keep it."}</span>
            <button className="danger" disabled={!!busy} onClick={() => run("remove", async () => { await a.removeModel(e.id); setConfirm(false); })}>Yes, remove</button>
            <button className="ghost" onClick={() => setConfirm(false)}>Keep it</button>
          </>
        ) : (
          <>
            <button className="primary" disabled={using || !!busy} onClick={() => run("use", () => a.useModel(e.id))}>{busy === "use" ? "Loading…" : using ? "In use" : "Use this model"}</button>
            <button className="ghost" disabled={!!busy} onClick={() => run("zip", async () => download(fileName(e.name) + ".zip", await library.zip(e), "application/zip"))}>{busy === "zip" ? "Preparing…" : "Download"}</button>
            <span className="grow" />
            <button className="ghost" disabled={!!busy} onClick={() => setConfirm(true)}>Remove</button>
          </>
        )}
      </div>
    </div>
  );
}

export default function ModelsTab() {
  const a = useApp();
  useSubscribe(library);
  const input = useRef<HTMLInputElement>(null);
  const [drag, setDrag] = useState(false);
  const [adding, setAdding] = useState(false);
  const list = library.all;

  async function add(files: File[]) {
    if (!files.length) return;
    setAdding(true);
    try {
      const found = await readModelFiles(files);
      const e = await found.add();
      toast.success(`Added "${e.name}".`, { label: "Use it now", run: () => { a.useModel(e.id).catch((err) => a.showError(err)); } });
    } catch (err) { a.showError(err); }
    finally { setAdding(false); }
  }

  return (
    <div className="grid2 modelsGrid">
      <div className="card">
        <div className="row">
          <h3 className="grow">My models</h3>
          <span className="muted small">{list.length} model{list.length === 1 ? "" : "s"}</span>
        </div>
        <div className="modelList">
          {list.map((e) => <ModelRow key={e.id} e={e} />)}
          {!list.length && <p className="muted">No models yet. Add one, or train one on the Train tab.</p>}
        </div>
        {library.builtinHidden && library.builtin && (
          <div className="row wrap">
            <span className="muted small grow">The built-in model is hidden.</span>
            <button className="ghost" onClick={() => void library.showBuiltin()}>Bring back the built-in model</button>
          </div>
        )}
      </div>

      <div className="card">
        <h3>Add a model</h3>
        <div className={"dropZone" + (drag ? " drag" : "")}
          onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
          onDragLeave={() => setDrag(false)}
          onDrop={(e) => { e.preventDefault(); setDrag(false); void add([...e.dataTransfer.files]); }}>
          <p><b>Drop model files here</b></p>
          <p className="muted small">or</p>
          <button className="primary" disabled={adding} onClick={() => input.current?.click()}>{adding ? "Adding…" : "Choose files"}</button>
          <input ref={input} type="file" multiple hidden accept=".zip,.tflite,.json,.bin"
            onChange={(e) => { const f = [...(e.target.files ?? [])]; e.target.value = ""; void add(f); }} />
        </div>
        <h4>What can I add?</h4>
        <ul className="small helpList">
          <li>A <b>.zip</b> downloaded from this app (from the Train tab or the Download button here).</li>
          <li>A <b>.tflite</b> file together with its <b>meta.json</b> (pick both at once).</li>
          <li>A TensorFlow.js model: <b>model.json</b>, its <b>.bin</b> weights file and <b>meta.json</b> (pick all three).</li>
        </ul>
        <p className="muted small">Models are kept in this browser, so they are still here next time. The model you use is remembered too.</p>
        <div className="row">
          <button className="ghost" onClick={() => a.setTab("train")}>Train a new model</button>
        </div>
      </div>
    </div>
  );
}
