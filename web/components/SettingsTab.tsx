"use client";
import { useEffect, useState } from "react";
import { app, SETTINGS_DEFAULTS, useApp } from "@/lib/app";
import type { EngineSettings } from "@/lib/engine";
import { bridge, DEFAULT_BRIDGE_URL } from "@/lib/bridge";
import { downloadHelper } from "@/lib/helper";
import { toast } from "@/lib/toast";

export default function SettingsTab({ active }: { active: boolean }) {
  const a = useApp();
  const [s, setS] = useState<EngineSettings>(structuredClone(a.settings));
  useEffect(() => { if (active) setS(structuredClone(app.settings)); }, [active]);
  const num = (k: keyof EngineSettings) => (e: React.ChangeEvent<HTMLInputElement>) => setS({ ...s, [k]: Number(e.target.value) });
  const classes = a.model?.meta.classes ?? [];
  const [helperUrl, setHelperUrl] = useState(bridge.url);

  async function save() {
    const v = { ...s };
    v.inferStride = Math.max(5, v.inferStride || 25);
    v.votes = Math.max(1, v.votes || 5);
    v.votesNeeded = Math.min(v.votes, Math.max(1, v.votesNeeded || 4));
    v.holdVotes = Math.min(v.votesNeeded, Math.max(1, v.holdVotes || 3));
    v.serviceUuid = v.serviceUuid.trim().toLowerCase() || SETTINGS_DEFAULTS.serviceUuid;
    Object.assign(app.settings, v); // players hold a reference to this object
    await app.saveSettings();
    setS(structuredClone(app.settings));
    toast.success("Settings saved.");
  }

  const dirty = JSON.stringify(s) !== JSON.stringify(a.settings);
  const field = (label: string, hint: string, input: React.ReactNode) => (
    <label>{label}{input}<span className="hint">{hint}</span></label>
  );

  return (
    <div className="card">
      <div className="row">
        <h3 className="grow">Settings</h3>
        <span className="muted small">Most people never need to change these.</span>
      </div>

      <h4>Gesture detection</h4>
      <div className="form settingsForm">
        {field("How sure before a gesture counts", "0 to 1. Higher = fewer mistakes, but gestures must be clearer.",
          <input type="number" min={0} max={1} step={0.01} value={s.threshold} onChange={num("threshold")} />)}
        {field("Checks needed to start a gesture", `Out of the last ${s.votes} checks. Higher = steadier but slower.`,
          <input type="number" min={1} max={15} value={s.votesNeeded} onChange={num("votesNeeded")} />)}
        {field("Checks needed to keep it", "Lower = a held gesture doesn't drop out as easily.",
          <input type="number" min={1} max={15} value={s.holdVotes} onChange={num("holdVotes")} />)}
        {field("Arm pose switch point", "0.5 to 1. Higher = the arm must move further before the pose changes.",
          <input type="number" min={0.5} max={1} step={0.05} value={s.posEnterFrac} onChange={num("posEnterFrac")} />)}
      </div>
      <h4>How sure, for each gesture</h4>
      <div className="form settingsForm">
        {classes.length ? classes.map((c) => (
          <label key={c}>{c} <input type="number" min={0} max={1} step={0.01} value={s.classThresholds[c] ?? s.threshold}
            onChange={(e) => setS({ ...s, classThresholds: { ...s.classThresholds, [c]: Number(e.target.value) } })} /></label>
        )) : <span className="muted small">Choose a model first (Models tab).</span>}
      </div>

      <h4>Armband</h4>
      <div className="form settingsForm">
        {field("Power-line filter", "Use the one for your country. It must match how the recordings were made (built-in model: 50 Hz).",
          <select value={s.notchType} onChange={(e) => setS({ ...s, notchType: Number(e.target.value) as 0 | 1 | 2 })}>
            <option value={1}>50 Hz (India, Europe)</option><option value={2}>60 Hz (USA)</option><option value={0}>Off</option>
          </select>)}
      </div>
      <details>
        <summary>Advanced</summary>
        <div className="form settingsForm">
          {field("Check for gestures every N samples", "Lower = faster reaction, but more work for the computer.",
            <input type="number" min={5} max={250} value={s.inferStride} onChange={num("inferStride")} />)}
          {field("Checks to look at", "How many recent checks are compared.",
            <input type="number" min={1} max={15} value={s.votes} onChange={num("votes")} />)}
          <label style={{ gridColumn: "span 2" }}>Bluetooth service ID <input className="mono" value={s.serviceUuid} onChange={(e) => setS({ ...s, serviceUuid: e.target.value })} /><span className="hint">Only change this for a different kind of band. Takes effect next time you connect.</span></label>
        </div>
      </details>

      <div className="row wrap">
        <button className="primary" disabled={!dirty} onClick={() => void save()}>Save</button>
        <button className="ghost" onClick={() => setS(structuredClone(SETTINGS_DEFAULTS))}>Back to defaults</button>
        {dirty && <span className="small" style={{ color: "var(--warn)" }}>You have changes that aren&apos;t saved yet.</span>}
      </div>

      <h4>Helper (for the drone and real key presses)</h4>
      <div className="row wrap">
        <input className="mono" style={{ width: 240 }} value={helperUrl} onChange={(e) => setHelperUrl(e.target.value)} aria-label="Helper address" />
        <button className="ghost" onClick={() => { bridge.setUrl(helperUrl); toast.info("Looking for the helper at " + bridge.url); }}>Use this address</button>
        <button className="ghost" onClick={() => { setHelperUrl(DEFAULT_BRIDGE_URL); bridge.setUrl(DEFAULT_BRIDGE_URL); }}>Reset</button>
        <button className="ghost" onClick={() => void downloadHelper()}>Download helper</button>
      </div>
      <p className="muted small">The address only needs changing if the helper was started with a different <code>--port</code>.</p>
    </div>
  );
}
