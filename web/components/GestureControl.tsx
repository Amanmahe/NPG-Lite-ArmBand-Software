"use client";
import { useEffect } from "react";
import { useApp, useTicker, useSubscribe } from "@/lib/app";
import { bridge } from "@/lib/bridge";
import { requireBridge, helperGate } from "@/lib/helper";
import { toast } from "@/lib/toast";
import { calibrator } from "@/lib/calibrate";
import { GESTURE_SLOTS, type GestureSlot, type Mode, type Target } from "@/lib/control";
import { calSteps, KeyPicker, nameOf } from "./ArmPanel";
import Hand from "./Hand";

const TARGET_NAME: Record<Target, string> = { keyboard: "Key Press", drone: "Drone" };
const GESTURE_TEXT: Record<GestureSlot, [string, string]> = {
  flexion: ["Curl wrist in", "flexion"],
  extension: ["Bend wrist back", "extension"],
  pinch: ["Pinch", "thumb + first finger"],
};

interface Check { ok: boolean; text: string; fix?: { label: string; run: () => void; disabled?: boolean; why?: string }; helper?: boolean }

type App = ReturnType<typeof useApp>;

/** Everything a player needs before Start, done or not. */
export function playerChecks(a: App, pi: number, target: Target): Check[] {
  const p = a.players[pi], cfg = a.controls[pi], calibrating = calibrator.busy;
  const needsHelper = !cfg.dryRun;
  // The drone flies with one armband only (Player 1), so it never says "Player N" there.
  const bandName = target === "drone" ? "the armband" : `Player ${pi + 1}'s armband`;

  const checks: Check[] = [
    { ok: !!p.source, text: p.source ? `${bandName[0].toUpperCase()}${bandName.slice(1)} is connected` : `Connect ${bandName}`, fix: { label: "Go to Live", run: () => a.setTab("live") } },
    { ok: !!a.model, text: a.model ? "Gesture model loaded" : "Choose a gesture model", fix: { label: "Go to Models", run: () => a.setTab("models") } },
    ...(needsHelper ? [{ ok: bridge.connected, helper: true, text: bridge.connected ? "Helper is running" : "Start the helper program", fix: { label: "Get the helper", run: () => helperGate.show() } }] : []),
    ...(target === "drone" && needsHelper ? [{ ok: !!bridge.drone?.running, helper: true, text: bridge.drone?.running ? "Drone is connected" : "Connect the drone (Fly with buttons)" }] : []),
    ...(target === "keyboard" && needsHelper && bridge.connected && bridge.hello?.keys_backend.startsWith("none")
      ? [{ ok: false, text: "The helper can't press keys here. On a Mac: System Settings → Privacy & Security → Accessibility → allow Terminal, then restart the helper." }] : []),
  ];
  // Arm poses (accelerometer): every pose must be recorded for this band before starting.
  if (cfg.useAccel) {
    const todo = p.missingPoses();
    const recordFix = (defs: typeof cfg.poses, label: string) => ({
      label, disabled: !p.source || calibrating, why: !p.source ? "Connect the band first" : "",
      run: () => void calibrator.run(p, calSteps(cfg, target, defs), cfg.calMode, cfg.calCountdownS),
    });
    if (!cfg.poses.length) checks.push({ ok: false, text: "Add your arm poses (Arm poses panel), or untick Arm poses too" });
    else if (!p.source) checks.push({ ok: false, text: `Record your arm poses (${cfg.poses.length}) after the band is connected`, fix: recordFix(cfg.poses, "Record arm poses") });
    else if (todo.length) checks.push({
      ok: false,
      text: todo.length === cfg.poses.length ? `Record your arm poses: ${todo.map((d) => d.name).join(", ")}` : `Record the arm poses that are missing: ${todo.map((d) => d.name).join(", ")}`,
      fix: recordFix(todo, todo.length === 1 ? "Record it" : "Record them"),
    });
    else checks.push({ ok: true, text: cfg.calibrateEachStart ? "Arm poses recorded (recorded again at every start)" : `Arm poses recorded (${cfg.poses.length})` });
  }
  return checks;
}

/** Starts one player (asks for the helper, records arm poses if needed). */
export async function startPlayer(a: App, pi: number, target: Target): Promise<boolean> {
  const p = a.players[pi], cfg = a.controls[pi], needsHelper = !cfg.dryRun;
  const bandName = target === "drone" ? "the armband" : `Player ${pi + 1}'s armband`;
  try {
    if (!p.source) { toast.warn(`Connect ${bandName} first.`, a.goTo("live", "Go to Live")); return false; }
    if (needsHelper && !requireBridge(
      target === "drone" ? "To fly the drone with gestures, the website needs a little helper program on your computer."
        : "To press real keys on your computer, the website needs a little helper program.",
      () => void startPlayer(a, pi, target))) return false;
    if (target === "drone" && needsHelper && !bridge.drone?.running) { toast.warn("Connect the drone first: press Connect drone."); return false; }
    if (target === "keyboard" && needsHelper && bridge.hello?.keys_backend.startsWith("none")) {
      toast.error("The helper can't press keys on this computer. On a Mac, allow Terminal in System Settings → Privacy & Security → Accessibility, then restart the helper.");
      return false;
    }
    if (cfg.useAccel) {
      if (!cfg.poses.length) { toast.warn("Add at least one arm pose, or switch the arm poses off."); return false; }
      const todo = cfg.calibrateEachStart ? cfg.poses : p.missingPoses();
      if (todo.length) {
        if (!cfg.calibrateEachStart) toast.info("Some arm poses aren't recorded yet - recording them now (they are saved for next time).");
        if (!(await calibrator.run(p, calSteps(cfg, target, todo), cfg.calMode, cfg.calCountdownS))) return false;
      }
    }
    cfg.target = target;
    // Real key presses can land on this page too: don't let Space/Enter click a focused button.
    (document.activeElement as HTMLElement | null)?.blur?.();
    if (!a.startControl(pi)) return false;
    toast.success((target === "keyboard" ? `Player ${pi + 1}: ` : "") + (cfg.dryRun ? "Practice mode is on: nothing is really pressed." : target === "drone" ? "Gesture control is on. Fly carefully." : "Gesture control is on. Click into your game!"));
    return true;
  } catch (e) { a.showError(e); return false; }
}

/**
 * Gesture -> key (Key Press) or drone command (Drone) for one player:
 * what is still missing, one big Start/Stop, and a card per gesture that
 * lights up while you do it.
 */
export default function GestureControl({ pi, setPi, target, active }: { pi: number; setPi?: (i: number) => void; target: Target; active: boolean }) {
  const a = useApp();
  useSubscribe(bridge);
  useSubscribe(calibrator);
  useTicker(12, active);
  const p = a.players[pi], cfg = a.controls[pi], ctl = a.controllers[pi];
  // Each tab sends to its own output; switch when the player isn't running elsewhere.
  useEffect(() => {
    if (active && cfg.target !== target && !ctl) { cfg.target = target; a.emit(); }
  }, [active, target, cfg, ctl, a]);
  const map = cfg.maps[target];
  const running = !!ctl && cfg.target === target;
  const elsewhere = !!ctl && cfg.target !== target;
  // Only this player's own recording blocks them: the other one can keep playing.
  const calibrating = calibrator.view?.player === pi;
  const update = (fn: () => void) => { fn(); a.saveControls(); ctl?.reset(); a.emit(); };
  const needsHelper = !cfg.dryRun;
  const checks = playerChecks(a, pi, target);
  const missing = checks.filter((c) => !c.ok);

  const now = performance.now();
  const fired = running && ctl && now - ctl.lastFiredAt < 400 ? ctl.lastFired : null;
  const doing = running && p.probs ? p.voted : "rest";

  return (
    <div className="card gestureControl">
      <div className="row">
        <h3 className="grow">{target === "drone" ? "Fly with gestures" : setPi ? "Gesture keys" : `Player ${pi + 1}`}</h3>
        {setPi
          ? <select className="playerSelect" value={pi} aria-label="Player" onChange={(e) => setPi(Number(e.target.value))}>
              <option value={0}>Player 1</option><option value={1}>Player 2</option>
            </select>
          : target === "drone" && <span className="chip" title="The drone is flown with one armband: the first one you connect (Player 1).">One armband</span>}
      </div>

      {/* 1. What is still missing */}
      {!running && !elsewhere && (missing.length ? (
        <div className="checkList">
          <div className="small muted">Before you start:</div>
          {missing.map((c, i) => (
            <div key={i} className="checkRow todo">
              <span className="checkMark">To do</span>
              <span className="grow">{c.text}</span>
              {c.fix && <button className="ghost" disabled={c.fix.disabled} title={c.fix.why} onClick={c.fix.run}>{c.fix.label}</button>}
            </div>
          ))}
          {checks.some((c) => c.ok) && <div className="small muted"><span className="checkDone">Done</span> {checks.filter((c) => c.ok).map((c) => c.text).join(" · ")}</div>}
        </div>
      ) : <div className="nextStep"><span>Everything is ready. Choose your {target === "drone" ? "commands" : "keys"} below, then press Start.</span></div>)}
      {elsewhere && (
        <div className="nextStep warn">
          <span>Player {pi + 1} is already playing on the {TARGET_NAME[cfg.target]} tab.</span>
          <button className="ghost" onClick={() => a.stopControl(pi)}>Stop it</button>
        </div>
      )}

      {calibrating && (
        <div className="nextStep"><span>Recording arm poses: follow the coloured box in the <b>Arm poses</b> panel.</span></div>
      )}

      {/* 2. One big button */}
      <div className="startRow">
        {running
          ? <button className="danger big grow" onClick={() => a.stopControl(pi)}>Stop</button>
          : <button className="primary big grow" disabled={calibrating || elsewhere || missing.length > 0} onClick={() => void startPlayer(a, pi, target)}>
              {cfg.dryRun ? "Start practice" : target === "drone" ? "Start flying with gestures" : "Start pressing keys"}
            </button>}
      </div>
      <div className={"runState" + (running ? " on" : "")}>
        {running
          ? <>On{cfg.dryRun ? " (practice: nothing is really pressed)" : ""}. Now: <b>{doing === "rest" ? "resting" : doing}</b>{fired ? <> → <b className="keyFlash">{nameOf(target, fired)}</b></> : ""}{ctl?.armStatus ? <span className="muted"> · {ctl.armStatus.replace(/^ARM /, "arm ")}</span> : ""}</>
          : missing.length && !elsewhere ? "Finish the To do list first." + (needsHelper && missing.some((c) => c.helper) ? " Or tick Practice mode below to try without the helper." : "") : "Off"}
      </div>

      {/* 3. A card per gesture */}
      <h4>{target === "drone" ? "Each gesture does" : "Each gesture presses"}</h4>
      <div className="gcards">
        {GESTURE_SLOTS.map(([slot]) => {
          const on = doing === slot;
          const key = map[slot] ?? "";
          return (
            <div key={slot} className={"gcard" + (on ? " on" : "") + (on && fired === key && key ? " fired" : "")}>
              <div className="gcardHand"><Hand gesture={slot} glow={on} /></div>
              <b>{GESTURE_TEXT[slot][0]}</b>
              <span className="muted small">{GESTURE_TEXT[slot][1]}</span>
              <KeyPicker target={target} value={key} onChange={(v) => update(() => { map[slot] = v; })} label={undefined} />
            </div>
          );
        })}
      </div>

      <label className="check"><input type="checkbox" checked={cfg.useAccel} disabled={running || calibrating} onChange={(e) => update(() => { cfg.useAccel = e.target.checked; })} />
        Arm poses too (hold your arm in different positions for more {target === "drone" ? "commands" : "keys"})</label>
      <label className="check"><input type="checkbox" checked={cfg.dryRun} disabled={running} onChange={(e) => update(() => { cfg.dryRun = e.target.checked; })} />
        Practice mode (nothing is really pressed{target === "drone" ? " or sent to the drone" : ""}; no helper needed)</label>

      <details>
        <summary>More options</summary>
        <div className="form">
          <label>When you hold a gesture
            <select value={cfg.mode} onChange={(e) => update(() => { cfg.mode = e.target.value as Mode; })}>
              <option value="hold">Hold - keep it pressed</option>
              <option value="tap">Tap - press once</option>
              <option value="repeat">Repeat - press again and again</option>
            </select>
          </label>
          {cfg.mode === "repeat" && <label>Repeat every (ms) <input type="number" min={100} max={2000} step={50} value={cfg.repeatMs} onChange={(e) => update(() => { cfg.repeatMs = Number(e.target.value) || 250; })} /></label>}
        </div>
        {ctl && <div className="statusLine">{p.voted.toUpperCase().padEnd(9)} | p={p.top.toFixed(2)}/{p.thr.toFixed(2)} | {ctl.status}{ctl.armStatus ? ` | ${ctl.armStatus}` : ""}</div>}
        {target === "keyboard" && <p className="muted small">Real keys go to whatever window is in front, so click into your game after pressing Start.</p>}
      </details>
    </div>
  );
}
