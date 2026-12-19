"use client";
import { useEffect } from "react";
import { app, useApp, useSubscribe, type TabId } from "@/lib/app";
import { bridge } from "@/lib/bridge";
import { helperGate } from "@/lib/helper";
import LiveTab from "./LiveTab";
import RecordTab from "./RecordTab";
import DataTab from "./DataTab";
import TrainTab from "./TrainTab";
import ModelsTab from "./ModelsTab";
import KeyPressTab from "./KeyPressTab";
import DroneTab from "./DroneTab";
import SettingsTab from "./SettingsTab";
import Toaster from "./Toaster";
import HelperDialog from "./HelperDialog";

/** Tabs in the order you use them: play first, then making your own model. */
const GROUPS: { name: string; tabs: [TabId, string, string][] }[] = [
  { name: "Play", tabs: [
    ["live", "Live", "Connect your armband and see your gestures"],
    ["keys", "Key Press", "Turn your gestures into key presses for any game"],
    ["drone", "Drone", "Fly the drone with buttons or gestures"],
  ] },
  { name: "Make your own model", tabs: [
    ["record", "Record", "Step 1: record your own gestures"],
    ["data", "Data", "Step 2: check your recordings"],
    ["train", "Train", "Step 3: teach a new model from your recordings"],
    ["models", "Models", "Step 4: choose which model to use"],
  ] },
  { name: "Settings", tabs: [["settings", "Settings", "Settings for grown-ups"]] },
];
export type { TabId };

export default function AppShell() {
  const a = useApp();
  useSubscribe(bridge);
  const tab = a.tab;
  const setTab = (t: TabId) => app.setTab(t);

  useEffect(() => {
    void app.boot();
    const bye = () => { app.controllers.forEach((c) => c?.destroy()); bridge.releaseAll(); app.players.forEach((p) => p.source?.disconnect()); };
    window.addEventListener("beforeunload", bye);
    return () => window.removeEventListener("beforeunload", bye);
  }, []);

  // Look for the helper quietly while a tab that needs it is open.
  useEffect(() => { bridge.want("tab", tab === "keys" || tab === "drone"); }, [tab]);

  const m = a.model;
  const d = bridge.drone;
  const bands = a.players.filter((p) => p.source).length;
  return (
    <div className="shell">
      <header>
        <div className="brand">NPG-Lite <span>ArmBand</span></div>
        <nav>
          {GROUPS.map((g) => (
            <div key={g.name} className="navGroup" role="group" aria-label={g.name}>
              {g.tabs.map(([id, label, tip]) => (
                <button key={id} className={tab === id ? "on" : ""} title={tip} aria-current={tab === id ? "page" : undefined} onClick={() => setTab(id)}>{label}</button>
              ))}
            </div>
          ))}
        </nav>
        <button className={"pill pillBtn " + (bands ? "ok" : "")} title="Your armband. Click to go to the Live tab." onClick={() => setTab("live")}>
          {bands === 0 ? "no band" : bands === 1 ? "band on" : `${bands} bands on`}
        </button>
        <button className={"pill pillBtn " + (bridge.connected ? "ok" : "")} title="The helper program lets this page press real keys and fly the drone"
          onClick={() => { if (!bridge.connected) helperGate.show(); }}>
          helper {bridge.connected ? "on" : "off"}{d?.running ? ` · drone ${d.state.toLowerCase()}` : ""}
        </button>
        <button className={"pill pillBtn modelPill " + (m ? "ok" : a.modelError ? "err" : "")} title={m ? `Model in use: ${m.label}\nGestures: ${m.meta.classes.join(", ")}` : ""} onClick={() => setTab("models")}>
          Model: {m ? m.label.split(" · ")[0] + (m.origin === "trained" && m.meta.test_accuracy != null ? ` · ${Math.round(Number(m.meta.test_accuracy) * 100)}%` : "") : a.modelError ? "model failed" : "loading model…"}
        </button>
      </header>
      <main>
        <section className={"tab " + (tab === "live" ? "on" : "")}><LiveTab active={tab === "live"} /></section>
        <section className={"tab " + (tab === "record" ? "on" : "")}><RecordTab active={tab === "record"} /></section>
        <section className={"tab " + (tab === "data" ? "on" : "")}><DataTab active={tab === "data"} goLive={() => setTab("live")} /></section>
        <section className={"tab " + (tab === "train" ? "on" : "")}><TrainTab active={tab === "train"} goLive={() => setTab("live")} /></section>
        <section className={"tab " + (tab === "models" ? "on" : "")}><ModelsTab /></section>
        <section className={"tab " + (tab === "keys" ? "on" : "")}><KeyPressTab active={tab === "keys"} /></section>
        <section className={"tab " + (tab === "drone" ? "on" : "")}><DroneTab active={tab === "drone"} /></section>
        <section className={"tab " + (tab === "settings" ? "on" : "")}><SettingsTab active={tab === "settings"} /></section>
      </main>
      <HelperDialog />
      <Toaster />
    </div>
  );
}
