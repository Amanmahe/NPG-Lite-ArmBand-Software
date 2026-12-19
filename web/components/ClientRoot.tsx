"use client";
import "@/lib/errors";   // uncaught errors -> toasts only, installed before anything else runs
import dynamic from "next/dynamic";

// Everything uses browser-only APIs (Web Bluetooth, WebAssembly, IndexedDB,
// WebSocket to the bridge), so the app renders on the client only.
const AppShell = dynamic(() => import("./AppShell"), {
  ssr: false,
  loading: () => <div style={{ padding: 40, color: "var(--muted)" }}>Loading…</div>,
});

export default function ClientRoot() {
  return <AppShell />;
}
