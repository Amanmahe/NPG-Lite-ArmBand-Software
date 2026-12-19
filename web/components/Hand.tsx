"use client";
// The 3D hand (public/vendor/handform.js). One view for every gesture: the
// forearm stands still and the wrist and fingers move, like in the photos.
//   <Hand gesture="pinch" live />  moving 3D hand (Live tab)
//   <Hand gesture="pinch" />       still SVG of the same hand (gesture cards)
// The SVG also shows while the 3D hand loads, or if WebGL is missing.
import { useEffect, useRef, useState } from "react";
import { asset } from "@/lib/paths";

interface Hand3D {
  canvas: HTMLCanvasElement;
  gesture(name: string, ms?: number): void;
  setView(v: [number, number, number]): void;
  setZoom(z: number): void;
  getState(): { mode: "3d" | "svg" };
  destroy(): void;
}
type CreateHand = (host: HTMLElement, options?: { onFallback?: () => void }) => Hand3D;

const STILLS = new Set(["rest", "pinch", "extension", "flexion"]);
// Your own gestures with one of these names get a matching 3D pose too.
const POSES = new Set([...STILLS, "open", "fist", "point", "peace", "ok", "rock", "shaka"]);
const MOVE_MS = 220;

let loading: Promise<CreateHand> | null = null;
function loadHand(): Promise<CreateHand> {
  return (loading ??= new Promise<CreateHand>((resolve, reject) => {
    const s = document.createElement("script");
    s.src = asset("vendor/handform.js");
    s.onload = () => resolve((globalThis as unknown as { createHand: CreateHand }).createHand);
    s.onerror = () => { loading = null; s.remove(); reject(new Error("The 3D hand could not be loaded.")); };
    document.head.append(s);
  }));
}

export default function Hand({ gesture, glow, live }: { gesture: string; glow?: boolean; live?: boolean }) {
  const name = gesture.toLowerCase();
  const pose = POSES.has(name) ? name : "rest";
  const host = useRef<HTMLDivElement>(null);
  const hand = useRef<Hand3D | null>(null);
  const poseRef = useRef(pose);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (!live) return;
    let gone = false;
    const drop = () => {
      const h = hand.current;
      hand.current = null;
      if (!h) return;
      h.destroy();
      // Browsers allow only a few WebGL canvases: give this one back now.
      h.canvas.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext();
    };
    loadHand().then((create) => {
      if (gone || !host.current) return;
      const h = create(host.current, { onFallback: () => setReady(false) });
      hand.current = h;
      if (h.getState().mode !== "3d") { drop(); return; }
      h.setView([-82, 0, 0]);
      h.setZoom(0.8);
      h.gesture(poseRef.current);
      setReady(true);
    }).catch((e) => console.debug(e));   // the SVG stays
    return () => { gone = true; drop(); setReady(false); };
  }, [live]);

  useEffect(() => {
    poseRef.current = pose;
    hand.current?.gesture(pose, MOVE_MS);
  }, [pose]);

  return (
    <div className={"hand" + ((glow ?? pose !== "rest") ? " glow" : "")} aria-hidden>
      {!ready && <img src={asset(`img/hand_${STILLS.has(pose) ? pose : "rest"}.svg`)} alt="" />}
      {live && <div ref={host} className="hand3d" style={{ visibility: ready ? "visible" : "hidden" }} />}
    </div>
  );
}
