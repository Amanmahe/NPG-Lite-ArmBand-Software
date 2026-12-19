"use client";
import { useEffect, useRef, useState } from "react";
import { useApp, useSubscribe, useTicker } from "@/lib/app";
import { bridge } from "@/lib/bridge";
import { calibrator } from "@/lib/calibrate";
import { isGestureKey, keyLabel, sharedKeys } from "@/lib/control";
import GestureControl, { playerChecks, startPlayer } from "./GestureControl";
import ArmPanel from "./ArmPanel";

/** The keys each player's gestures pressed, and what reaches this page. */
function TryCard({ players, active }: { players: number[]; active: boolean }) {
  const a = useApp();
  useTicker(12, active);
  const [sent, setSent] = useState<string[][]>([[], []]);
  const [held, setHeld] = useState<string[]>([]);
  const seen = useRef([0, 0]);

  // Keys the controllers pressed (also in practice mode).
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => {
      a.controllers.forEach((c, i) => {
        if (!c || c.cfg.target !== "keyboard" || c.lastFiredAt === seen.current[i]) return;
        seen.current[i] = c.lastFiredAt;
        const k = keyLabel(c.lastFired) + (c.cfg.dryRun ? " (practice)" : "");
        setSent((s) => s.map((l, j) => (j === i ? [k, ...l].slice(0, 6) : l)));
      });
    }, 50);
    return () => clearInterval(id);
  }, [active, a]);
  // Real keys that reach this page while it is in front.
  useEffect(() => {
    if (!active) return;
    const down = (e: KeyboardEvent) => setHeld((h) => (h.includes(e.key) ? h : [...h, e.key]));
    const up = (e: KeyboardEvent) => setHeld((h) => h.filter((k) => k !== e.key));
    const clear = () => setHeld([]);
    window.addEventListener("keydown", down); window.addEventListener("keyup", up); window.addEventListener("blur", clear);
    return () => { window.removeEventListener("keydown", down); window.removeEventListener("keyup", up); window.removeEventListener("blur", clear); };
  }, [active]);

  return (
    <div className="card">
      <h3>Try it</h3>
      {players.map((i) => {
        const c = a.controllers[i], fresh = !!c && performance.now() - c.lastFiredAt < 300;
        return (
          <div key={i}>
            <h4>{players.length > 1 ? `Player ${i + 1} pressed` : "Keys pressed by your gestures"}</h4>
            <div className="keyChips">{sent[i].length ? sent[i].map((k, n) => <span key={n} className={"chip" + (n === 0 && fresh ? " ok" : "")}>{k}</span>) : <span className="muted small">None yet. Press Start, then do a gesture.</span>}</div>
          </div>
        );
      })}
      <h4>Keys held down on this page now</h4>
      <div className="keyChips">{held.length ? held.map((k) => <span key={k} className="chip ok">{keyLabel(k)}</span>) : <span className="muted small">None</span>}</div>
      {players.length === 1 && (
        <>
          <h4>How to use</h4>
          <ol className="kidSteps small">
            <li>Do everything in <b>Before you start</b>.</li>
            <li>Pick a key under each gesture.</li>
            <li>Press <b>Start pressing keys</b>, then click into your game.</li>
            <li>Not sure yet? Tick <b>Practice mode</b> to try without the helper.</li>
          </ol>
        </>
      )}
    </div>
  );
}

export default function KeyPressTab({ active }: { active: boolean }) {
  const a = useApp();
  useSubscribe(bridge);
  useSubscribe(calibrator);
  const [pi, setPi] = useState(0);
  const [armPi, setArmPi] = useState(0);
  const [choice, setChoice] = useState<1 | 2 | null>(null);

  const on = a.controllers.map((c) => !!c && c.cfg.target === "keyboard");
  const bothOn = on[0] && on[1];
  // Two connected bands mean two players, until you choose yourself. Never hide a running player.
  const two = bothOn || (choice ?? (a.players.every((p) => p.source) ? 2 : 1)) === 2;

  // Show the arm poses of the player who is recording them.
  const calPlayer = calibrator.view?.player;
  useEffect(() => { if (calPlayer !== undefined) setArmPi(calPlayer); }, [calPlayer]);

  // Keys pressed by a gesture also reach this page while it is in front. Don't let one
  // player's Space or arrows click a button or change a menu the other one is using.
  useEffect(() => {
    if (!active) return;
    const guard = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLElement && e.target.closest("button, select, summary, input[type=checkbox]") && isGestureKey(e.key)) e.preventDefault();
    };
    window.addEventListener("keydown", guard, true); window.addEventListener("keyup", guard, true);
    return () => { window.removeEventListener("keydown", guard, true); window.removeEventListener("keyup", guard, true); };
  }, [active]);

  const waiting = [0, 1].filter((i) => !on[i]);
  const ready = waiting.every((i) => !a.controllers[i] && playerChecks(a, i, "keyboard").every((c) => c.ok)) && !calibrator.busy;
  const same = two ? sharedKeys(a.controls[0], a.controls[1]) : [];
  async function startBoth() { for (const i of waiting) if (!(await startPlayer(a, i, "keyboard"))) return; }

  return (
    <>
      <div className="card playersBar">
        <b>Who is playing?</b>
        <div className="seg" role="group" aria-label="Number of players">
          <button className={two ? "ghost" : "primary"} aria-pressed={!two} disabled={bothOn} title={bothOn ? "Stop a player first" : ""} onClick={() => { setPi(on[1] ? 1 : 0); setChoice(1); }}>1 player</button>
          <button className={two ? "primary" : "ghost"} aria-pressed={two} onClick={() => setChoice(2)}>2 players</button>
        </div>
        <span className={"small grow " + (same.length ? "warnText" : "muted")}>
          {!two ? "Two armbands? Choose 2 players to play at the same time."
            : same.length ? `Both players use ${same.map(keyLabel).join(", ")}. Pick different keys, or the game can't tell you apart.`
              : bothOn ? "Both players are on. Click into your game!"
                : ready ? "Each player has their own band and their own keys." : "Finish both To do lists, then start together or one by one."}
        </span>
        {two && (bothOn
          ? <button className="danger" onClick={() => { a.stopControl(0); a.stopControl(1); }}>Stop both</button>
          : <button className="primary" disabled={!ready} onClick={() => void startBoth()}>Start both</button>)}
      </div>
      {two ? (
        <div className="grid2 keysGrid two">
          <GestureControl key="p1" pi={0} target="keyboard" active={active} />
          <GestureControl key="p2" pi={1} target="keyboard" active={active} />
          <div className="sideStack">
            <TryCard players={[0, 1]} active={active} />
            <ArmPanel pi={armPi} setPi={setArmPi} target="keyboard" active={active} />
          </div>
        </div>
      ) : (
        <div className="grid2 keysGrid">
          <GestureControl pi={pi} setPi={setPi} target="keyboard" active={active} />
          <ArmPanel pi={pi} target="keyboard" active={active} />
          <TryCard players={[pi]} active={active} />
        </div>
      )}
    </>
  );
}
