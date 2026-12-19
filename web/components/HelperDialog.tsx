"use client";
import { useEffect, useState } from "react";
import { useSubscribe } from "@/lib/app";
import { bridge } from "@/lib/bridge";
import { detectOS, downloadHelper, helperGate, START_FILE, type HelperOS } from "@/lib/helper";

const OS_NAME: Record<Exclude<HelperOS, "unsupported">, string> = { windows: "Windows", mac: "Mac", linux: "Linux" };

const UNZIP: Record<Exclude<HelperOS, "unsupported">, string> = {
  windows: "Open your Downloads folder. Right-click NPG-Helper.zip → Extract All → Extract.",
  mac: "Open your Downloads folder and double-click NPG-Helper.zip. A folder called NPG-Helper appears.",
  linux: "Open your Downloads folder. Right-click NPG-Helper.zip → Extract Here.",
};
const START: Record<Exclude<HelperOS, "unsupported">, string> = {
  windows: "Open the NPG-Helper folder and double-click",
  mac: "Open the NPG-Helper folder and double-click",
  linux: "Open the NPG-Helper folder, right-click → Run as program on",
};
const TROUBLE: Record<Exclude<HelperOS, "unsupported">, string[]> = {
  windows: [
    "“Windows protected your PC”? Click More info → Run anyway.",
    "The first start installs Python, which needs the internet and can take a few minutes. Keep the black window open.",
  ],
  mac: [
    "Mac says it “cannot be opened”? Open System Settings → Privacy & Security, scroll down and click Open Anyway.",
    "If a box asks to install “command line developer tools”, click Install, wait, then double-click START-Mac.command again.",
    "For real key presses: System Settings → Privacy & Security → Accessibility → switch on Terminal.",
  ],
  linux: [
    "No “Run as program”? Open a terminal in the NPG-Helper folder and type: sh START-Linux.sh",
    "Needs Python 3 (sudo apt install python3 python3-venv).",
  ],
};

/** Big, friendly "get the helper" dialog. Opens via requireBridge(). */
export default function HelperDialog() {
  useSubscribe(helperGate);
  useSubscribe(bridge);
  const [os, setOs] = useState<HelperOS>("windows");
  const [downloaded, setDownloaded] = useState(false);
  useEffect(() => { setOs(detectOS()); }, []);
  useEffect(() => {
    if (!helperGate.open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") helperGate.close(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [helperGate.open]);

  if (!helperGate.open) return null;
  const ok = bridge.connected;

  return (
    <div className="modalBack" onClick={() => helperGate.close()}>
      <div className="modal" role="dialog" aria-modal aria-labelledby="helperTitle" onClick={(e) => e.stopPropagation()}>
        <button className="modalClose" aria-label="Close" onClick={() => helperGate.close()}>×</button>
        {ok ? (
          <div className="helperDone">
            <h2 id="helperTitle">Helper connected!</h2>
            <p>You&apos;re all set.</p>
          </div>
        ) : os === "unsupported" ? (
          <>
            <h2 id="helperTitle">You need a computer for this</h2>
            <p className="lead">Flying the drone and pressing keys needs the <b>NPG Helper</b>, a small program that runs on a <b>Windows, Mac or Linux</b> computer. Phones, tablets and Chromebooks can&apos;t run it.</p>
            <p className="muted">Everything else on this website still works here.</p>
          </>
        ) : (
          <>
            <h2 id="helperTitle">Let&apos;s get the helper</h2>
            <p className="lead">{helperGate.reason || "To fly the drone or press keys, the website needs a little helper program on your computer."} You only set it up once.</p>
            <ol className="steps">
              <li className={downloaded ? "done" : "now"}>
                <span className="stepNum">1</span>
                <div className="stepBody">
                  <b>Download the helper</b>
                  <button className="primary big" onClick={async () => { if (await downloadHelper()) setDownloaded(true); }}>Download for {OS_NAME[os]}</button>
                </div>
              </li>
              <li className={downloaded ? "now" : ""}>
                <span className="stepNum">2</span>
                <div className="stepBody"><b>Unzip it</b><span>{UNZIP[os]}</span></div>
              </li>
              <li className={downloaded ? "now" : ""}>
                <span className="stepNum">3</span>
                <div className="stepBody">
                  <b>Start it</b>
                  <span>{START[os]} <code>{START_FILE[os]}</code>. A window opens. <b>Keep it open</b> while you play.</span>
                </div>
              </li>
            </ol>
            <div className={"searching " + (bridge.refused ? "bad" : "")}>
              {bridge.refused
                ? <>A helper is running, but it was downloaded from a different website. Close it, download it again from this page, and start the new one.</>
                : <><span className="spinner" /> Looking for the helper… this box closes by itself when it&apos;s found.</>}
            </div>
            <details className="trouble">
              <summary>Something not working?</summary>
              <ul>
                {TROUBLE[os].map((t) => <li key={t}>{t}</li>)}
                <li>Chrome asks to “look for and connect to devices on your local network”? Click <b>Allow</b>.</li>
                <li>Already set it up before? Just open the NPG-Helper folder and start it again.</li>
                <li>Other computer? Pick it here: {(["windows", "mac", "linux"] as const).map((o) => (
                  <button key={o} className={"linkBtn " + (o === os ? "on" : "")} onClick={() => setOs(o)}>{OS_NAME[o]}</button>
                ))}</li>
              </ul>
            </details>
          </>
        )}
      </div>
    </div>
  );
}
