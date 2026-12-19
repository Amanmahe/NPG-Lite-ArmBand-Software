"use client";
import { useEffect, useRef } from "react";
import type { Player } from "@/lib/engine";
import { fitCanvas } from "@/lib/canvas";

const COLORS = ["#f0b07a", "#8bb8e8", "#9bd0a8"];

const LEFT = 72;   // room for the channel names

/** Last 2 s of the 3 filtered EMG channels, auto-scaled per channel. */
export default function Scope({ player, active, height = 140 }: { player: Player; active: boolean; height?: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (!active) return;
    let raf = 0, frame = 0;
    const draw = () => {
      raf = requestAnimationFrame(draw);
      if (frame++ % 2) return;
      const c = ref.current; if (!c) return;
      if (!c.clientWidth) return;   // hidden tab
      const { g, W, H } = fitCanvas(c);
      g.clearRect(0, 0, W, H);
      if (!player.source) {
        g.fillStyle = "#74769a"; g.font = '13px "DM Sans Variable", sans-serif'; g.textAlign = "center"; g.fillText("no signal", W / 2, H / 2 + 4);
        return;
      }
      const n = 1000, buf = player.scope;
      for (let ch = 0; ch < 3; ch++) {
        let mx = 1;
        for (let i = 0; i < n; i++) mx = Math.max(mx, Math.abs(buf[i * 3 + ch]));
        const lane = H / 3, mid = lane * ch + lane / 2;
        g.strokeStyle = COLORS[ch]; g.lineWidth = 1.4; g.lineJoin = "round"; g.beginPath();
        for (let x = 0; x < W - LEFT; x++) {
          const i = (player.scopeHead + Math.floor((x * n) / (W - LEFT))) % n;
          const y = mid - (buf[i * 3 + ch] / mx) * lane * 0.45;
          if (x) g.lineTo(LEFT + x, y); else g.moveTo(LEFT + x, y);
        }
        g.stroke();
        g.fillStyle = "#a09fba"; g.font = '11px "DM Sans Variable", sans-serif'; g.textAlign = "left";
        g.fillText(`ch${ch + 1} ±${Math.round(mx)}`, 12, mid + 4);
      }
    };
    draw();
    return () => cancelAnimationFrame(raf);
  }, [player, active]);
  return <canvas ref={ref} className="scope" style={{ height }} />;
}
