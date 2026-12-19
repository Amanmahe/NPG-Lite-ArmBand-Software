// Canvases are drawn at their real on-screen size (times the screen's pixel
// ratio), so text and lines are never stretched when CSS resizes them.
"use client";
import { useEffect, useReducer, type RefObject } from "react";

/** Resize the canvas buffer to its displayed size; returns a context in CSS pixels. */
export function fitCanvas(c: HTMLCanvasElement) {
  const dpr = window.devicePixelRatio || 1;
  const W = Math.max(1, c.clientWidth), H = Math.max(1, c.clientHeight);
  const bw = Math.round(W * dpr), bh = Math.round(H * dpr);
  if (c.width !== bw || c.height !== bh) { c.width = bw; c.height = bh; }
  const g = c.getContext("2d")!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { g, W, H };
}

/** Re-render when the canvas changes size (to redraw static charts). */
export function useCanvasResize(ref: RefObject<HTMLCanvasElement | null>) {
  const [n, bump] = useReducer((x: number) => x + 1, 0);
  useEffect(() => {
    const c = ref.current; if (!c) return;
    const ro = new ResizeObserver(() => bump());
    ro.observe(c);
    return () => ro.disconnect();
  }, [ref]);
  return n;
}
