// "Get the helper" flow. Anything that needs the local helper calls
// requireBridge(): if the helper isn't running, the help dialog opens, and the
// action runs by itself as soon as the helper connects.
import { bridge } from "./bridge";
import { asset } from "./paths";
import { download } from "./download";
import { toast } from "./toast";

export type HelperOS = "windows" | "mac" | "linux" | "unsupported";

export function detectOS(): HelperOS {
  if (typeof navigator === "undefined") return "windows";
  const ua = navigator.userAgent;
  if (/Android|iPhone|iPad|iPod|CrOS/i.test(ua)) return "unsupported";
  if (/Windows/i.test(ua)) return "windows";
  if (/Macintosh|Mac OS X/i.test(ua)) return navigator.maxTouchPoints > 1 ? "unsupported" : "mac"; // iPadOS reports as Mac
  if (/Linux|X11/i.test(ua)) return "linux";
  return "windows";
}

export const START_FILE: Record<Exclude<HelperOS, "unsupported">, string> = {
  windows: "START-Windows.bat",
  mac: "START-Mac.command",
  linux: "START-Linux.sh",
};

class HelperGate {
  open = false;
  reason = "";
  private pending?: () => void;
  private listeners = new Set<() => void>();

  constructor() {
    bridge.subscribe(() => {
      if (!this.open || !bridge.connected) return;
      const run = this.pending;
      this.pending = undefined;
      // Let the kid see the "Connected!" state for a moment, then carry on.
      setTimeout(() => { this.close(); try { run?.(); } catch (e) { toast.error((e as Error).message); } }, 1200);
    });
  }

  subscribe(l: () => void) { this.listeners.add(l); return () => { this.listeners.delete(l); }; }
  private emit() { for (const l of this.listeners) l(); }

  show(reason = "", then?: () => void) {
    this.open = true;
    this.reason = reason;
    this.pending = then;
    bridge.want("dialog", true);
    bridge.retryNow();
    this.emit();
  }

  close() {
    this.open = false;
    this.pending = undefined;
    bridge.want("dialog", false);
    this.emit();
  }
}

export const helperGate = new HelperGate();

/** true if the helper is running. Otherwise opens the "get the helper" dialog and runs `then` once it connects. */
export function requireBridge(reason: string, then?: () => void) {
  if (bridge.connected) return true;
  helperGate.show(reason, then);
  return false;
}

// ---------------------------------------------------------------------------
// Download: the zip is built right here in the browser from the files in
// /public/bridge, plus a config.json that tells the helper to trust THIS website.
// ---------------------------------------------------------------------------
const FILES: { src: string; as: string; exec?: boolean; crlf?: boolean }[] = [
  { src: "bridge.py", as: "bridge.py" },
  { src: "requirements.txt", as: "requirements.txt" },
  { src: "start_bridge.bat", as: "START-Windows.bat", crlf: true },
  { src: "start_bridge.command", as: "START-Mac.command", exec: true },
  { src: "start_bridge.sh", as: "START-Linux.sh", exec: true },
];

function readme(origin: string) {
  return `NPG Helper
==========

This little program lets the NPG ArmBand website press keys on your
computer and fly the drone.

HOW TO START IT
  Windows : double-click  START-Windows.bat
  Mac     : double-click  START-Mac.command
  Linux   : right-click   START-Linux.sh  ->  Run as program
            (or open a terminal here and type:  sh START-Linux.sh)

A black window opens. Keep it open while you play!
Then go back to the website: it connects by itself.

The first time, the helper needs the internet for a minute to install
what it needs (Python and two small add-ons).

IF SOMETHING GOES WRONG
  Windows says "Windows protected your PC":  click "More info" -> "Run anyway".
  Mac says it "cannot be opened":  open System Settings -> Privacy & Security,
      scroll down and click "Open Anyway" next to START-Mac.command.
  Keys don't work on a Mac:  System Settings -> Privacy & Security ->
      Accessibility -> switch on "Terminal".
  Chrome asks to "look for and connect to devices on your local network":
      click Allow.

This helper only accepts this website:
  ${origin}
(and pages on this computer). If you use a different website address,
download the helper again from that website.
`;
}

let building = false;

export async function downloadHelper() {
  if (building) return;
  building = true;
  try {
    const JSZip = globalThis.JSZip;
    if (!JSZip) throw new Error("The page didn't finish loading. Reload it and try again.");
    const zip = new JSZip();
    const dir = zip.folder("NPG-Helper");
    for (const f of FILES) {
      let res: Response;
      try { res = await fetch(asset(`bridge/${f.src}`), { cache: "no-cache" }); }
      catch { throw new Error("Couldn't download the helper. Check your internet and try again."); }
      if (!res.ok) throw new Error(`The helper file ${f.src} is missing from this website (error ${res.status}). Tell the person who runs the website.`);
      let text = (await res.text()).replace(/\r\n/g, "\n");
      if (f.crlf) text = text.replace(/\n/g, "\r\n");
      dir.file(f.as, text, { unixPermissions: f.exec ? "755" : "644" });
    }
    dir.file("config.json", JSON.stringify({ allow_origins: [location.origin] }, null, 2) + "\n", { unixPermissions: "644" });
    dir.file("READ-ME-FIRST.txt", readme(location.origin).replace(/\n/g, "\r\n"), { unixPermissions: "644" });
    const blob: Blob = await zip.generateAsync({ type: "blob", platform: "UNIX", compression: "DEFLATE" });
    download("NPG-Helper.zip", blob);
    toast.success("Downloaded NPG-Helper.zip. Now unzip it and start it!");
    return true;
  } catch (e) {
    toast.error((e as Error).message);
    return false;
  } finally {
    building = false;
  }
}
