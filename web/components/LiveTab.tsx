"use client";
import { useRef } from "react";
import { app, useApp, useTicker } from "@/lib/app";
import type { Player } from "@/lib/engine";
import { ORIGIN_LABEL } from "@/lib/models";
import { parseCsv } from "@/lib/dataset";
import { unlockAudio } from "@/lib/recorder";
import Hand from "./Hand";
import Scope from "./Scope";
import { asset } from "@/lib/paths";

function PlayerCard({ p, active }: { p: Player; active: boolean }) {
  useTicker(15, active);
  const replayRef = useRef<HTMLInputElement>(null);
  const m = app.model;
  const classes = m?.meta.classes ?? [];
  const pct = Math.round(p.top * 100);
  const ctl = app.controllers[p.index];
  return (
    <div className="card player">
      <div className="row">
        <h3 className="grow">Player {p.index + 1}</h3>
        <span className={"pill " + p.statusKind}>{p.status}</span>
      </div>
      <div className="row wrap">
        <button className="primary" onClick={() => { unlockAudio(); void app.connectBand(p); }}>Connect band</button>
        <button className="ghost" onClick={() => replayRef.current?.click()}>Replay CSV</button>
        <input ref={replayRef} type="file" accept=".csv" hidden onChange={async (e) => {
          const f = e.target.files?.[0]; e.target.value = "";
          if (!f) return;
          try { await app.replay(p, parseCsv(await f.text()).data, f.name); } catch (err) { app.showError(err); }
        }} />
        <button className="ghost" disabled={!p.source} onClick={() => void app.disconnect(p)}>Disconnect</button>
      </div>
      {!p.source ? (
        <div className="connectGuide">
          {p.index === 0
            ? <img src={asset("img/armband_placement.webp")} alt="Where to wear the armband: on the forearm, just below the elbow" />
            : <p className="muted center">Playing with a friend? Connect a second band here. You don&apos;t need it to play alone.</p>}
          <ol className="kidSteps">
            <li>Put the band on your <b>forearm</b>, just below the elbow.</li>
            <li>Switch the band <b>on</b>.</li>
            <li>Press <b>Connect band</b> and choose it from the list.</li>
          </ol>
          <p className="muted small center">No band with you? Press <b>Replay CSV</b> to play a saved recording.</p>
        </div>
      ) : (
        <>
        <div className="liveBody">
        <div className="stage">
          <div className={"handRing" + (p.probs && p.voted !== "rest" ? " on" : "")}><Hand live glow={false} gesture={p.probs ? p.voted : "rest"} /></div>
          <div className={"gestureLabel " + (p.voted === "rest" ? "rest" : "")}>{p.probs ? p.voted : "rest"}</div>
        </div>
        <div className="numbers">
        <div className="confWrap">
          <div className="bigPct">{pct}%<small>{p.probs ? `sure it's ${p.topLabel}` : "getting ready"}</small></div>
        </div>
        <div className="classBars">
          {classes.map((c, i) => {
            const v = Math.round((p.probs?.[i] ?? 0) * 100);
            const thr = (app.settings.classThresholds[c] ?? app.settings.threshold) * 100;
            return (
              <div key={c} className={"classRow " + (c === p.voted && p.probs ? "active" : "")}>
                <span className="name">{c}</span>
                <div className="barBg"><div className="barFill" style={{ width: v + "%" }} /><div className="thr" style={{ left: thr + "%" }} /></div>
                <span className="pct">{v}%</span>
              </div>
            );
          })}
        </div>
        </div>
        <div className="liveSignal"><Scope player={p} active={active} height={96} /></div>
        </div>
        {p.filled < p.ws && <div className="nextStep"><span>Getting ready… keep your hand relaxed for a moment.</span></div>}
        {p.armReady && <div className="muted small">Arm pose: <b>{p.poseName(p.pose)}</b></div>}
        {ctl && <div className="muted small">Gesture control is on ({ctl.cfg.target === "drone" ? "drone" : "key presses"}): {ctl.status}</div>}
        <details>
          <summary>Signal details</summary>
          <div className="stats muted small mono">
            {`${p.rate} samples/s · infer ${p.inferMs.toFixed(1)} ms · raw ${p.raw} · acc ${p.lastAccel.map((v) => Math.round(v)).join(", ")}${p.source?.dropped ? ` · dropped ${p.source.dropped}` : ""}`}
          </div>
        </details>
        </>
      )}
    </div>
  );
}

export default function LiveTab({ active }: { active: boolean }) {
  const a = useApp();
  const m = a.model;
  return (
    <>
      <div className="grid2">{a.players.map((p) => <PlayerCard key={p.index} p={p} active={active} />)}</div>
      <div className="card modelCard">
        <div className="modelNow">
          <span className="muted small">Using now</span>
          {m ? (
            <>
              <div className="modelName"><span className={"originBadge " + m.origin}>{ORIGIN_LABEL[m.origin]}</span> {m.label}</div>
              <div className="muted small">
                Gestures: <b>{m.meta.classes.join(", ")}</b> · {m.kind === "tflite" ? "TensorFlow Lite" : "TensorFlow.js"}{m.bytes ? ` · ${(m.bytes / 1024).toFixed(0)} KB` : ""} · window {m.meta.window_size} samples
                {Array.isArray(m.meta.subjects) && m.meta.subjects.length ? ` · recorded by ${(m.meta.subjects as string[]).join(", ")}` : ""}
              </div>
            </>
          ) : <div className="modelName muted">{a.modelError ? "No model loaded" : "Loading…"}</div>}
        </div>
        <div className="row wrap">
          <button className="ghost" onClick={() => a.setTab("models")}>Change model</button>
        </div>
      </div>
    </>
  );
}
