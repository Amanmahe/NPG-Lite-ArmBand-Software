"use client";
import { useSubscribe } from "@/lib/app";
import { bridge } from "@/lib/bridge";
import { helperGate } from "@/lib/helper";

/** Shows whether the helper (bridge/bridge.py) is running, with one button to set it up. */
export default function BridgeBar({ why }: { why: string }) {
  useSubscribe(bridge);
  const ok = bridge.connected;
  return (
    <div className={"card helperCard " + (ok ? "ok" : "")}>
      <div className="grow">
        <b>{ok ? "Helper is running" : "Helper is not running"}</b>
        <div className="muted small">{ok ? "Keep the helper window open while you play." : why}</div>
      </div>
      {!ok && <button className="primary" onClick={() => helperGate.show()}>Get the helper</button>}
    </div>
  );
}
