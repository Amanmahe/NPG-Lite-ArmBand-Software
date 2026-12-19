"use client";
import { useEffect } from "react";
import { useApp, useTicker, useSubscribe } from "@/lib/app";
import { calibrator, savePoseCalibration, type CalStep } from "@/lib/calibrate";
import { JERK_SENSITIVITY, MAX_POSES, newPoseId, type ArmPoseDef, type JerkSensitivity } from "@/lib/engine";
import {
  ARM_MODES, armSlot, isGestureKey, DRONE_CHOICES, droneLabel, KEY_CHOICES, keyLabel,
  type ArmMode, type CalMode, type PlayerControl, type Target,
} from "@/lib/control";
import { toast } from "@/lib/toast";

const SENS_LABEL: Record<JerkSensitivity, string> = { low: "Low (big flick needed)", medium: "Medium", high: "High (small flick is enough)" };

export const nameOf = (t: Target, v: string) => (t === "drone" ? droneLabel(v) : keyLabel(v));

/** A key (Key Press) or drone command (Drone) chooser. */
export function KeyPicker({ label, target, value, onChange, disabled }: { label?: string; target: Target; value: string; onChange: (v: string) => void; disabled?: boolean }) {
  const choices = target === "drone" ? DRONE_CHOICES : KEY_CHOICES;
  const sel = (
    <select value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} aria-label={label}>
      {choices.map((k) => <option key={k} value={k}>{nameOf(target, k)}</option>)}
    </select>
  );
  return label ? <label>{label}{sel}</label> : sel;
}

/** Calibration steps with kid-friendly instructions, in the order given. */
export function calSteps(cfg: PlayerControl, target: Target, defs: ArmPoseDef[]): CalStep[] {
  return defs.map((d) => {
    const k = cfg.maps[target][armSlot(d.id)] ?? "";
    return {
      id: d.id, name: d.name,
      detail: d.rest
        ? "Put your arm the way you rest it. This pose presses nothing. Keep it still."
        : `Hold your arm in this position. It will ${target === "drone" ? "do" : "press"}: ${nameOf(target, k)}. Keep it still.`,
    };
  });
}

/** Calibration instructions (like CalBanner in controller_gui.py). */
function CalBanner({ pi }: { pi: number }) {
  useSubscribe(calibrator);
  const v = calibrator.view;
  useEffect(() => {
    if (!v || v.state !== "wait") return;
    const onKey = (e: KeyboardEvent) => { if ((e.key === " " || e.key === "Enter") && !isGestureKey(e.key)) { e.preventDefault(); calibrator.next(); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [v?.state, v]);
  if (!v || v.player !== pi) return null;
  const s = v.steps[v.step];
  return (
    <div className={"calBanner " + v.state}>
      <div className="calTitle">
        {v.state === "wait" ? `Player ${pi + 1}: ${s.name}` : v.state === "ready" ? `Get ready - ${s.name}` : `${s.name} - HOLD STILL`}
      </div>
      <div className="calDetail">Step {v.step + 1} of {v.steps.length} · {s.detail}</div>
      {v.state === "ready" && <div className="calDetail"><b>Recording starts in {v.countdown.toFixed(1)} s</b></div>}
      <div className="calBar"><div style={{ width: (v.state === "record" ? v.progress * 100 : 0) + "%" }} /></div>
      <div className="row">
        {v.state === "wait" && <button className="calNext" onClick={() => calibrator.next()}>Next (I&apos;m in position, record it)</button>}
        <button className="ghost" onClick={() => calibrator.cancel()}>Cancel</button>
      </div>
    </div>
  );
}

/** The user's own arm poses: how many, which is REST, the key of each, and the recording order. */
export default function ArmPanel({ pi, setPi, target, active }: { pi: number; setPi?: (i: number) => void; target: Target; active: boolean }) {
  const a = useApp();
  useSubscribe(calibrator);
  useTicker(8, active);
  const p = a.players[pi], cfg = a.controls[pi], ctl = a.controllers[pi];
  const map = cfg.maps[target];
  const running = !!ctl;
  const calibrating = calibrator.busy;
  const locked = running || calibrating;
  const update = (fn: () => void) => { fn(); a.saveControls(); ctl?.reset(); a.emit(); };
  /** Change the pose list itself (add / remove / order / rest). */
  const edit = (fn: () => void) => update(() => { fn(); p.setPoses(cfg.poses); savePoseCalibration(p); });

  function addPose(rest: boolean) {
    if (cfg.poses.length >= MAX_POSES) { toast.info(`You can have up to ${MAX_POSES} arm poses.`); return; }
    const taken = new Set(cfg.poses.map((d) => d.name.toUpperCase()));
    let n = rest ? 1 : cfg.poses.filter((d) => !d.rest).length + 1;
    const nameFor = (k: number) => (rest ? (k === 1 ? "REST" : `REST ${k}`) : `POSE ${k}`);
    while (taken.has(nameFor(n))) n++;
    const d: ArmPoseDef = { id: newPoseId(), name: nameFor(n), rest };
    edit(() => { cfg.poses.push(d); });
  }
  function removePose(i: number) {
    const [d] = cfg.poses.slice(i, i + 1);
    edit(() => {
      cfg.poses.splice(i, 1);
      for (const t of Object.keys(cfg.maps) as Target[]) delete cfg.maps[t][armSlot(d.id)];
    });
  }
  function move(i: number, by: number) {
    const j = i + by;
    if (j < 0 || j >= cfg.poses.length) return;
    edit(() => { const [d] = cfg.poses.splice(i, 1); cfg.poses.splice(j, 0, d); });
  }
  async function record(defs: ArmPoseDef[]) {
    if (!p.source) { toast.warn(`Connect Player ${pi + 1}'s armband first.`, a.goTo("live", "Go to Live")); return; }
    await calibrator.run(p, calSteps(cfg, target, defs), cfg.calMode, cfg.calCountdownS);
  }

  const live = p.source && p.armReady ? p.pose : null;
  const flick = cfg.armMode === "jerk" && p.jerkDir && performance.now() - p.jerkTime < 400 ? p.jerkDir : null;
  const missing = p.missingPoses();
  const savedWhen = p.calib ? new Date(p.calib.savedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "";
  const calInfo = !cfg.poses.length ? "Add a pose to start."
    : !p.source ? "Connect the band to record poses (recordings are saved for each band)."
      : missing.length ? `Not recorded yet: ${missing.map((d) => d.name).join(", ")}.`
        : cfg.calibrateEachStart ? "All poses are recorded. They will be recorded again every time you press Start."
          : `All poses are recorded (saved ${savedWhen}).`;

  return (
    <div className="card">
      <div className="row">
        <h3 className="grow">Arm poses</h3>
        {setPi && (
          <select className="playerSelect" value={pi} disabled={calibrating} aria-label="Player" onChange={(e) => setPi(Number(e.target.value))}>
            <option value={0}>Player 1</option><option value={1}>Player 2</option>
          </select>
        )}
        <span className={"chip " + (cfg.useAccel ? "ok" : "")}>{cfg.useAccel ? "accelerometer on" : "accelerometer off"}</span>
      </div>
      <CalBanner pi={pi} />
      {!cfg.useAccel && (
        <div className="row wrap">
          <span className="muted small grow">Hold your arm in different positions to press more {target === "drone" ? "drone commands" : "keys"}: for example arm up, arm down, arm to the side. Turn it on to set your poses.</span>
          <button className="ghost" disabled={locked} onClick={() => update(() => { cfg.useAccel = true; })}>Turn on</button>
        </div>
      )}

      {cfg.useAccel && (
        <>
      <div className="form">
        <label>Arm keys by
          <select value={cfg.armMode} onChange={(e) => update(() => { cfg.armMode = e.target.value as ArmMode; })}>
            {(Object.keys(ARM_MODES) as ArmMode[]).map((m) => <option key={m} value={m}>{ARM_MODES[m]}</option>)}
          </select>
        </label>
        {cfg.armMode === "jerk" && (
          <label>Flick sensitivity
            <select value={cfg.jerkSensitivity} onChange={(e) => update(() => { cfg.jerkSensitivity = e.target.value as JerkSensitivity; })}>
              {(Object.keys(JERK_SENSITIVITY) as JerkSensitivity[]).map((k) => <option key={k} value={k}>{SENS_LABEL[k]}</option>)}
            </select>
          </label>
        )}
      </div>

      <h4>Your poses <span className="muted">(recorded from top to bottom · the same poses are used on the {target === "drone" ? "Key Press" : "Drone"} tab)</span></h4>
      <div className="poseList">
        {cfg.poses.map((d, i) => {
          const recorded = !!p.calib?.vecs[d.id];
          const here = live === d.id;
          return (
            <div key={d.id} className={"poseRow" + (here ? " on" : "") + (flick === d.id ? " flick" : "") + (d.rest ? " rest" : "")}>
              <div className="poseLine">
                <span className="poseNum">{i + 1}</span>
                <input className="poseName" value={d.name} maxLength={16} aria-label="Pose name"
                  onChange={(e) => update(() => { d.name = e.target.value; })}
                  onBlur={() => { if (!d.name.trim()) update(() => { d.name = d.rest ? "REST" : `POSE ${i + 1}`; }); }} />
                <label className="check small" title="A rest pose presses nothing"><input type="checkbox" checked={d.rest} disabled={locked} onChange={(e) => edit(() => { d.rest = e.target.checked; })} /> Rest</label>
                {d.rest
                  ? <span className="muted small poseKey">presses nothing</span>
                  : <span className="poseKey"><KeyPicker target={target} value={map[armSlot(d.id)] ?? ""} onChange={(v) => update(() => { map[armSlot(d.id)] = v; })} /></span>}
              </div>
              <div className="poseLine">
                <span className={"chip " + (here ? "ok" : recorded ? "" : "bad")}>{here ? "arm is here" : recorded ? "recorded" : "not yet"}</span>
                <span className="grow" />
                <button className="ghost" disabled={locked} onClick={() => void record([d])}>Record</button>
                <button className="ghost" disabled={locked || i === 0} onClick={() => move(i, -1)}>Up</button>
                <button className="ghost" disabled={locked || i === cfg.poses.length - 1} onClick={() => move(i, 1)}>Down</button>
                <button className="ghost" disabled={locked} onClick={() => removePose(i)}>Remove</button>
              </div>
            </div>
          );
        })}
        {!cfg.poses.length && <p className="muted small">No poses yet. Add one below.</p>}
      </div>
      <div className="row wrap">
        <button className="ghost" disabled={locked || cfg.poses.length >= MAX_POSES} onClick={() => addPose(false)}>Add pose</button>
        <button className="ghost" disabled={locked || cfg.poses.length >= MAX_POSES} onClick={() => addPose(true)}>Add rest pose</button>
        <span className="muted small">{cfg.poses.length} of {MAX_POSES}</span>
      </div>

      <h4>Recording</h4>
      <div className="form">
        <label>Steps
          <select value={cfg.calMode} disabled={calibrating} onChange={(e) => update(() => { cfg.calMode = e.target.value as CalMode; })}>
            <option value="auto">Auto - timer between steps</option>
            <option value="manual">Manual - click Next for each step</option>
          </select>
        </label>
        {cfg.calMode === "auto" && <label>Get-ready time (s) <input type="number" min={2} max={20} value={cfg.calCountdownS} disabled={calibrating} onChange={(e) => update(() => { cfg.calCountdownS = Math.min(20, Math.max(2, Number(e.target.value) || 5)); })} /></label>}
        <label className="check"><input type="checkbox" checked={cfg.calibrateEachStart} disabled={calibrating} onChange={(e) => update(() => { cfg.calibrateEachStart = e.target.checked; })} /> Record again every start</label>
      </div>
      <div className="row wrap">
        <span className="muted small grow">{calInfo}</span>
        <button className="ghost" disabled={locked || !cfg.poses.length} onClick={() => void record(cfg.poses)}>Record all poses</button>
      </div>
        </>
      )}
    </div>
  );
}
