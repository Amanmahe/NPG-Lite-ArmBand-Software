"use client";
import { useEffect, useRef, useState } from "react";
import { app, useApp } from "@/lib/app";
import { Recorder, unlockAudio, type CueKind } from "@/lib/recorder";
import { store } from "@/lib/store";
import { asset } from "@/lib/paths";
import Scope from "./Scope";

const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9_-]/g, "");
const fmt = (s: number) => (s >= 60 ? `${Math.floor(s / 60)}m ${Math.round(s % 60)}s` : `${s.toFixed(1)}s`);

export default function RecordTab({ active }: { active: boolean }) {
  const a = useApp();
  const [pi, setPi] = useState(0);
  const [subject, setSubject] = useState("");
  const [gesture, setGesture] = useState("rest");
  const [custom, setCustom] = useState("");
  const [trial, setTrial] = useState(1);
  const [maxS, setMaxS] = useState(60);
  const [hold, setHold] = useState({ min: 1.5, max: 5, relax: 3, reaction: 0.3 });
  const [cue, setCue] = useState<{ k: CueKind; text: string }>({ k: "idle", text: "Ready" });
  const [prog, setProg] = useState({ pct: 0, text: "" });
  const [saved, setSaved] = useState(false);
  const rec = useRef<Recorder | null>(null);
  const [busy, setBusy] = useState(false);
  const g = gesture === "__custom" ? clean(custom) : gesture;

  useEffect(() => {
    if (!active || busy) return;
    const subj = clean(subject) || "me";
    void store.listSessions().then((l) => setTrial(l.filter((s) => s.subject === subj && s.gesture === g).reduce((m, s) => Math.max(m, s.trial), 0) + 1));
  }, [subject, g, active, busy]);

  async function start() {
    unlockAudio();
    const p = a.players[pi];
    if (!p.source) return a.showError(new Error(`Player ${pi + 1}'s band isn't connected. Connect it on the Live tab first.`));
    if (p.source.kind !== "ble") return a.showError(new Error("You can't record from a CSV replay. Stop the replay and connect a real band on the Live tab."));
    if (!g) return a.showError(new Error("Enter a gesture name."));
    const subj = clean(subject) || "me";
    setSubject(subj);
    rec.current = new Recorder(p, { maxSeconds: maxS, holdMin: hold.min, holdMax: hold.max, repInterval: hold.relax, reactionDelay: hold.reaction }, {
      cue: (k, text) => setCue({ k, text }),
      progress: (sec, max, reps) => setProg({ pct: Math.min(100, (sec / max) * 100), text: `${fmt(sec)} / ${max}s${g === "rest" ? "" : ` · rep ${reps}`}` }),
    });
    setBusy(true); setSaved(false);
    try {
      const s = await rec.current.run({ subject: subj, gesture: g, trial });
      if (!s) setCue({ k: "idle", text: "Stopped - not saved" });
      else if (!s.segments.length) a.showError(new Error("That trial had no usable segments (stopped too early?) - not saved."));
      else {
        await store.addSession(s);
        const cl = s.segments.reduce((x, [u, v]) => x + v - u, 0) / s.sr;
        setProg({ pct: 0, text: `Saved ${subj}/${g} try ${trial}: ${fmt(s.n / s.sr)} recorded, ${fmt(cl)} of it usable.` });
        setCue({ k: "idle", text: "Saved!" });
        setSaved(true);
      }
    } catch (e) { a.showError(e); }
    finally { rec.current = null; setBusy(false); }
  }

  const p = a.players[pi];
  // Recordings must come from a real band: a CSV replay is someone else's old data.
  const isReplay = p.source?.kind === "replay";
  const live = !!p.source && !isReplay;
  const HOW: Record<string, string> = {
    rest: "Keep your hand and wrist relaxed the whole time.",
    pinch: "Touch your thumb and first finger together.",
    flexion: "Curl your wrist in, toward you.",
    extension: "Bend your wrist back, away from you.",
  };
  return (
    <div className="grid2">
      <div className="card">
        <h3>Record your gestures</h3>
        <p className="muted">Record yourself doing a gesture, so you can teach the app your own way of moving. <b>One high beep</b> = do the gesture and hold it. <b>Two low beeps</b> = relax. Wait for the low beeps: the hold time changes each time.</p>
        {!live && !busy && (
          <div className="nextStep warn">
            <span>{isReplay
              ? <>Player {pi + 1} is playing a CSV replay. You can only record from a real band: stop the replay and connect the band on the Live tab.</>
              : <>Player {pi + 1}&apos;s band isn&apos;t connected. Connect it on the Live tab first.</>}</span>
            <button className="ghost" onClick={() => a.setTab("live")}>Go to Live</button>
          </div>
        )}
        <div className="form">
          <label>Player <select value={pi} disabled={busy} onChange={(e) => setPi(Number(e.target.value))}><option value={0}>Player 1</option><option value={1}>Player 2</option></select></label>
          <label>Your name <input value={subject} disabled={busy} placeholder="e.g. aman" onChange={(e) => setSubject(e.target.value)} /></label>
          <label>Gesture
            <select value={gesture} disabled={busy} onChange={(e) => setGesture(e.target.value)}>
              {["rest", "pinch", "flexion", "extension"].map((x) => <option key={x}>{x}</option>)}
              <option value="__custom">my own gesture…</option>
            </select>
          </label>
          {gesture === "__custom" && <label>Gesture name <input value={custom} disabled={busy} placeholder="e.g. fist" onChange={(e) => setCustom(e.target.value)} /></label>}
          <label>Try number <input type="number" min={1} value={trial} disabled={busy} onChange={(e) => setTrial(Number(e.target.value) || 1)} /></label>
          <label>How long (seconds) <input type="number" min={10} max={300} value={maxS} disabled={busy} onChange={(e) => setMaxS(Number(e.target.value) || 60)} /></label>
        </div>
        <details><summary>Beep timing</summary>
          <div className="form">
            <label>Shortest hold (s) <input type="number" step={0.1} value={hold.min} onChange={(e) => setHold({ ...hold, min: Number(e.target.value) })} /></label>
            <label>Longest hold (s) <input type="number" step={0.1} value={hold.max} onChange={(e) => setHold({ ...hold, max: Number(e.target.value) })} /></label>
            <label>Relax time (s) <input type="number" step={0.1} value={hold.relax} onChange={(e) => setHold({ ...hold, relax: Number(e.target.value) })} /></label>
            <label>Reaction time (s) <input type="number" step={0.05} value={hold.reaction} onChange={(e) => setHold({ ...hold, reaction: Number(e.target.value) })} /></label>
          </div>
        </details>
        <div className="row">
          <button className="primary" disabled={busy || !live} title={live ? "" : isReplay ? "Can't record from a CSV replay" : "Connect the band first"} onClick={() => void start()}>Start recording</button>
          <button className="danger" disabled={!busy} onClick={() => rec.current?.stop()}>Stop</button>
        </div>
        {saved && !busy && (
          <div className="nextStep">
            <span>Saved! Record the next gesture, or teach a model when you have recorded them all.</span>
            <button className="ghost" onClick={() => a.setTab("data")}>See recordings</button>
            <button className="ghost" onClick={() => a.setTab("train")}>Go to Train</button>
          </div>
        )}
        <p className="muted small">Tip: record <b>rest</b> and every gesture, 3 to 5 tries each. Keep the band in the same place the whole time.</p>
      </div>
      <div className="card cueCard">
        <div className={"cue " + cue.k}>{!live && !busy ? (isReplay ? "Replay is playing - can't record" : "No band connected") : cue.text}</div>
        <div className="muted center">{g ? <><b>{g}</b>: {HOW[g] ?? "Do your gesture and hold it."}</> : "Type a name for your gesture."}</div>
        {["pinch", "flexion", "extension"].includes(gesture) && <img className="recImg" alt={gesture} src={asset(`img/gesture_${gesture}.webp`)} />}
        <div className="progress"><div style={{ width: prog.pct + "%" }} /></div>
        {prog.text && <div className="muted center">{prog.text}</div>}
        <Scope player={p} active={active} height={140} />
      </div>
    </div>
  );
}
