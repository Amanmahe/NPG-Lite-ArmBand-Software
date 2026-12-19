"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { app } from "@/lib/app";
import { store, type SessionMeta } from "@/lib/store";
import { download } from "@/lib/download";
import { baseName, cleanSeconds, exportZip, filesFromZip, importFiles, toBeepJson, toCsv, type InFile } from "@/lib/dataset";

const fmt = (s: number) => (s >= 60 ? `${Math.floor(s / 60)}m ${Math.round(s % 60)}s` : `${s.toFixed(1)}s`);

export { download };

export default function DataTab({ active, goLive }: { active: boolean; goLive: () => void }) {
  const [list, setList] = useState<SessionMeta[]>([]);
  const [msg, setMsg] = useState("");
  const dirRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    const l = await store.listSessions();
    l.sort((a, b) => a.subject.localeCompare(b.subject) || a.gesture.localeCompare(b.gesture) || a.trial - b.trial);
    setList(l);
  }, []);
  useEffect(() => { if (active) void refresh(); }, [active, refresh]);
  useEffect(() => { dirRef.current?.setAttribute("webkitdirectory", ""); }, []);

  async function doImport(files: File[]) {
    try {
      const all: InFile[] = [];
      for (const f of files) {
        if (f.name.toLowerCase().endsWith(".zip")) all.push(...(await filesFromZip(f)));
        else all.push({ path: f.webkitRelativePath || f.name, text: () => f.text() });
      }
      const { sessions, errors } = await importFiles(all, (k, n, p) => setMsg(`Importing ${k}/${n}: ${p}`));
      const key = (s: SessionMeta) => `${s.subject}|${s.gesture}|${s.fileBase || s.trial}`;
      const have = new Set((await store.listSessions()).map(key));
      let added = 0, dup = 0;
      for (const s of sessions) { if (have.has(key(s))) { dup++; continue; } await store.addSession(s); added++; }
      await refresh();
      setMsg(`Imported ${added} recording(s)${dup ? `, skipped ${dup} already present` : ""}${errors.length ? `, ${errors.length} failed: ${errors.slice(0, 3).join("; ")}` : ""}.`);
    } catch (e) { app.showError(e); }
  }

  const counts: Record<string, number> = {};
  list.filter((s) => s.include !== false).forEach((s) => { counts[s.gesture] = (counts[s.gesture] || 0) + cleanSeconds(s); });

  return (
    <div className="card">
      <div className="row wrap">
        <h3 className="grow">My recordings <span className="muted small">{list.length ? `· ${list.length} recording${list.length === 1 ? "" : "s"}` : ""}</span></h3>
        <button className="ghost" title="Add a training_data folder (for example from the Python scripts)" onClick={() => dirRef.current?.click()}>Add a folder</button>
        <button className="ghost" title="Add .csv files or a .zip of recordings" onClick={() => fileRef.current?.click()}>Add files or .zip</button>
        <input ref={dirRef} type="file" multiple hidden onChange={(e) => { const f = [...(e.target.files ?? [])]; e.target.value = ""; void doImport(f); }} />
        <input ref={fileRef} type="file" multiple accept=".csv,.json,.zip" hidden onChange={(e) => { const f = [...(e.target.files ?? [])]; e.target.value = ""; void doImport(f); }} />
        <button className="ghost" onClick={async () => {
          if (!list.length) return app.showError(new Error("Nothing to export yet."));
          setMsg("Building zip…");
          download("npg_training_data.zip", await exportZip(list, (id) => store.getSession(id)));
          setMsg(`Exported ${list.length} recording(s).`);
        }}>Download all (.zip)</button>
        <button className="danger ghost" disabled={!list.length} onClick={async () => { if (!list.length) return; if (confirm(`Delete all ${list.length} recordings from this browser? This can't be undone. Download them first if you want to keep them.`)) { await store.clearSessions(); await refresh(); } }}>Delete all</button>
      </div>
      {list.length > 0 && (() => {
        const all = ["rest", "pinch", "flexion", "extension"];
        const missing = all.filter((g) => !counts[g]);
        return (
          <div className={"nextStep" + (missing.length ? " warn" : "")}>
            <span>
              Ready to train with: {Object.entries(counts).map(([g, sec]) => `${g} ${fmt(sec)}`).join(", ") || "nothing (tick some recordings)"}.
              {missing.length ? <> Still missing: <b>{missing.join(", ")}</b>.</> : " You have every gesture."}
            </span>
            {missing.length > 0 && <button className="ghost" onClick={() => app.setTab("record")}>Record more</button>}
            <button className={missing.length ? "ghost" : "primary"} onClick={() => app.setTab("train")}>Go to Train</button>
          </div>
        );
      })()}
      <details>
        <summary>About the files</summary>
        <p className="muted small">Folders and zips in the Python layout (<code>training_data/&lt;name&gt;/&lt;gesture&gt;/*.csv</code> + <code>.beep.json</code>) can be added directly, including the repo&apos;s own <code>training_data</code>. Downloads use the same layout, so the Python scripts can read them too.</p>
      </details>
      {msg && <div className="muted small">{msg}</div>}
      <div className="tableWrap">
        <table>
          <thead><tr><th title="Ticked recordings are used for training">Use for training</th><th>Name</th><th>Gesture</th><th>Try</th><th>Length</th><th>Holds</th><th title="The part of the recording used for training">Usable</th><th>From</th><th /></tr></thead>
          <tbody>
            {list.length === 0 && <tr><td colSpan={9}>
              <div className="emptyState">
                <b>No recordings yet</b>
                <span>Record your gestures on the Record tab, or add recordings you already have.</span>
                <div className="row"><button className="primary" onClick={() => app.setTab("record")}>Go to Record</button><button className="ghost" onClick={() => fileRef.current?.click()}>Add files or .zip</button></div>
              </div>
            </td></tr>}
            {list.map((s) => (
              <tr key={s.id} className={s.include === false ? "off" : ""}>
                <td><input type="checkbox" checked={s.include !== false} onChange={async (e) => { const full = await store.getSession(s.id!); full.include = e.target.checked; await store.putSession(full); void refresh(); }} /></td>
                <td>{s.subject}</td><td>{s.gesture}</td><td>{s.trial}</td>
                <td>{fmt(s.n / (s.sr || 500))}</td><td>{s.mode === "continuous" ? "—" : s.segments.length}</td>
                <td>{fmt(cleanSeconds(s))}{s.hasBeep === false && <span className="tag warn" title="No beep timing file: the whole recording is used"> no beeps</span>}</td>
                <td><span className="tag">{s.source}</span></td>
                <td>
                  <button className="ghost" title="Play this recording on the Live tab" onClick={async () => { const full = await store.getSession(s.id!); await app.replay(app.players[0], new Float32Array(full.data), `${s.subject}/${s.gesture} trial ${s.trial}`); goLive(); }}>Replay</button>{" "}
                  <button className="ghost" onClick={async () => { const full = await store.getSession(s.id!); download(baseName(full) + ".csv", toCsv(full), "text/csv"); setTimeout(() => download(baseName(full) + ".beep.json", toBeepJson(full), "application/json"), 400); }}>CSV</button>{" "}
                  <button className="ghost" onClick={async () => { if (confirm(`Delete ${s.subject}'s ${s.gesture} try ${s.trial}?`)) { await store.deleteSession(s.id!); void refresh(); } }}>Delete</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
