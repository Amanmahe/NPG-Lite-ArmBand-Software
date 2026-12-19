"use client";
import { useEffect, useRef, useState } from "react";
import { useApp, useSubscribe } from "@/lib/app";
import { bridge, DRONE_ACTIONS } from "@/lib/bridge";
import { requireBridge } from "@/lib/helper";
import { toast } from "@/lib/toast";
import GestureControl from "./GestureControl";
import ArmPanel from "./ArmPanel";
import { helperGate } from "@/lib/helper";

// Same keys as drone_key_control.py, so the keyboard works here too.
const KEYMAP: Record<string, string> = {
  t: "t", l: "l", c: "c", r: "r", "1": "1", "2": "2", "3": "3",
  ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right", Escape: "esc",
};

const NEED_HELPER = "To fly the drone, the website needs a little helper program on your computer.";

/** true if the helper is running AND the drone is connected; otherwise explains what to do. */
function droneReady() {
  if (!requireBridge(NEED_HELPER)) return false;
  if (!bridge.drone?.running) { toast.warn("First press the big Connect drone button."); return false; }
  return true;
}

function HoldButton({ action, children }: { action: string; children: React.ReactNode }) {
  const k = DRONE_ACTIONS[action].key;
  const [down, setDown] = useState(false);
  const up = () => { if (down) { bridge.droneKey("up", k); setDown(false); } };
  return (
    <button className={"holdBtn " + (down ? "pressed" : "")}
      onPointerDown={(e) => {
        if (!droneReady()) return;
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
        bridge.droneKey("down", k); setDown(true);
      }}
      onPointerUp={up} onPointerCancel={up} onLostPointerCapture={up}>{children}</button>
  );
}

const STATE_TEXT = { LANDED: "On the ground", FLYING: "Flying", STOPPED: "Stopped" } as const;

export default function DroneTab({ active }: { active: boolean }) {
  useApp();
  useSubscribe(bridge);
  const [ip, setIp] = useState("192.168.1.1");
  const [dry, setDry] = useState(false);
  const [upSpeed, setUpSpeed] = useState(20);
  const [step, setStep] = useState(0.5);
  const [connecting, setConnecting] = useState(false);
  const d = bridge.drone;
  const lastWarn = useRef(0);

  useEffect(() => { if (d?.running) setConnecting(false); }, [d?.running]);
  useEffect(() => {
    if (!connecting) return;
    const t = setTimeout(() => { setConnecting(false); if (!bridge.drone?.running) toast.error("The drone didn't start. Try Connect drone again."); }, 5000);
    return () => clearTimeout(t);
  }, [connecting]);

  function connectDrone(practice: boolean) {
    setDry(practice);
    const go = () => { setConnecting(true); bridge.droneConnect({ ip, dry_run: practice, up_speed: upSpeed, step }); };
    if (requireBridge(NEED_HELPER, go)) go();
  }

  // keyboard flying while this tab is open (real key presses only)
  useEffect(() => {
    if (!active) return;
    const held = new Set<string>();
    const onDown = (e: KeyboardEvent) => {
      if (!e.isTrusted) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
      const k = KEYMAP[e.key.length === 1 ? e.key.toLowerCase() : e.key];
      if (!k) return;
      e.preventDefault();
      if (held.has(k)) return; // OS auto-repeat
      if (!bridge.connected || !bridge.drone?.running) {
        // Don't pop the dialog on every key: at most once every few seconds.
        if (performance.now() - lastWarn.current > 3000) { lastWarn.current = performance.now(); droneReady(); }
        return;
      }
      held.add(k); bridge.droneKey("down", k);
    };
    const onUp = (e: KeyboardEvent) => {
      const k = KEYMAP[e.key.length === 1 ? e.key.toLowerCase() : e.key];
      if (k && held.delete(k)) bridge.droneKey("up", k);
    };
    const blur = () => { held.forEach((k) => bridge.droneKey("up", k)); held.clear(); };
    window.addEventListener("keydown", onDown); window.addEventListener("keyup", onUp); window.addEventListener("blur", blur);
    return () => { blur(); window.removeEventListener("keydown", onDown); window.removeEventListener("keyup", onUp); window.removeEventListener("blur", blur); };
  }, [active]);

  const tap = (action: string) => { if (droneReady()) bridge.droneTap(action); };
  const logs = bridge.logs.filter((l) => l.src === "drone" || l.src === "error" || l.src === "bridge").slice(-80);
  const stateCls = d?.state === "FLYING" ? "flying" : d?.state === "STOPPED" ? "stopped" : "";
  const calText = d?.cal === "ok" ? "calibrated" : d?.cal === "calibrating" ? "calibrating… keep it still" : "needs calibrating";

  const running = !!d?.running;
  return (
    <>
      {/* Always visible: what the drone is doing, and the emergency stop. */}
      <div className="card droneBar">
        <div className={"droneState " + stateCls}>{running ? STATE_TEXT[d!.state] + (d!.dry_run ? " (practice)" : "") : "Drone not connected"}</div>
        {running && (
          <div className="droneChips">
            <span className={"chip " + (d!.answered ? "ok" : "bad")}>{d!.answered ? "drone found" : "looking for drone…"}</span>
            <span className={"chip " + (d!.cal === "ok" ? "ok" : "")}>{calText}</span>
            <span className={"chip " + (d!.ready ? "ok" : "")}>{d!.ready ? "ready to take off" : d!.state === "FLYING" ? "flying" : "not ready yet"}</span>
            <span className="chip">speed {d!.speed}%</span>
          </div>
        )}
        <span className="grow" />
        {running && <button className="ghost" onClick={() => bridge.droneDisconnect()}>Disconnect</button>}
        <button className="emergency" disabled={!running} title={running ? "Stops the motors at once" : "Nothing to stop: the drone isn't connected"} onClick={() => bridge.droneTap("emergency")}>
          EMERGENCY STOP <span className="small">(Esc)</span>
        </button>
      </div>

      <div className="grid2 droneLayout">
        <div className="card">
          <h3>Fly with buttons</h3>
          {!running ? (
            <>
              {!bridge.connected && (
                <div className="nextStep warn">
                  <span>Flying needs the helper program on this computer.</span>
                  <button className="primary" onClick={() => helperGate.show()}>Get the helper</button>
                </div>
              )}
              <ol className="kidSteps">
                <li>Switch the drone on and put it on a <b>flat floor</b>.</li>
                <li>Connect this computer&apos;s <b>Wi-Fi</b> to the drone (its name starts with <b>FLOW-UFO</b>).</li>
                <li>Press <b>Connect drone</b>.</li>
              </ol>
              <div className="row wrap">
                <button className="primary grow" disabled={connecting} onClick={() => connectDrone(false)}>{connecting && !dry ? "Connecting…" : "Connect drone"}</button>
                <button className="ghost" disabled={connecting} onClick={() => connectDrone(true)} title="Try all the buttons without a drone: nothing really flies">{connecting && dry ? "Starting…" : "Practice (no drone)"}</button>
              </div>
              <details>
                <summary>Grown-up settings</summary>
                <div className="form">
                  <label>Drone IP <input className="mono" value={ip} onChange={(e) => setIp(e.target.value)} /></label>
                  <label>Climb speed % <input type="number" min={5} max={100} value={upSpeed} onChange={(e) => setUpSpeed(Number(e.target.value) || 20)} /></label>
                  <label>Shortest move (s) <input type="number" min={0.05} step={0.05} value={step} onChange={(e) => setStep(Number(e.target.value) || 0.5)} /></label>
                </div>
              </details>
            </>
          ) : (
            <>
              {!d!.ready && d!.state === "LANDED" && <div className="nextStep warn"><span>{d!.cal === "calibrating" ? "Calibrating: keep the drone still on the floor…" : !d!.answered ? "Waiting for the drone to answer. Is this computer on the drone's Wi-Fi?" : "Getting ready… Take off works in a moment."}</span></div>}
              {d!.state === "STOPPED" && <div className="nextStep warn"><span>Emergency stop is on. Press <b>Clear stop</b> before flying again.</span><button className="ghost" onClick={() => tap("clear")}>Clear stop</button></div>}
              <div className="droneButtons">
                <button className="primary" disabled={d!.state === "FLYING" || (d!.state === "LANDED" && !d!.ready)} onClick={() => tap("takeoff")}>Take off</button>
                <button onClick={() => tap("land")}>Land</button>
              </div>
              <div className="droneButtons four">
                <HoldButton action="up">Climb</HoldButton>
                <HoldButton action="down">Down</HoldButton>
                <HoldButton action="forward">Forward</HoldButton>
                <HoldButton action="rotate">Turn</HoldButton>
              </div>
              <p className="muted small center">Hold a button to keep moving. Let go to stop.</p>
              <div className="row wrap">
                <span className="muted small">Speed:</span>
                {(["speed1", "speed2", "speed3"] as const).map((sp, i) => (
                  <button key={sp} className={"ghost " + (d!.speed === [50, 75, 100][i] ? "on" : "")} onClick={() => tap(sp)}>{["Slow", "Medium", "Fast"][i]}</button>
                ))}
              </div>
              <details>
                <summary>More</summary>
                <div className="row wrap">
                  <button className="ghost" disabled={d!.state === "FLYING"} onClick={() => tap("calibrate")}>Calibrate again</button>
                  <button className="ghost" onClick={() => tap("clear")}>Clear stop</button>
                </div>
                <p className="muted small">Keyboard: T take off · arrow keys move (hold) · L land · Esc emergency stop · R clear stop · C calibrate · 1/2/3 speed.</p>
              </details>
            </>
          )}
        </div>
        <GestureControl pi={0} target="drone" active={active} />
        <ArmPanel pi={0} target="drone" active={active} />
      </div>
      <details className="card">
        <summary>Drone messages</summary>
        <pre className="log" style={{ height: 200 }}>{logs.map((l) => `${l.time} ${l.msg}`).join("\n") || "—"}</pre>
      </details>
    </>
  );
}
