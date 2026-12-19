// Every error the app didn't handle is shown as a toast, and only as a toast.
// The listeners themselves are an inline script in app/layout.tsx (they must
// be added before Next.js adds its own); this file shows what they catch.
// Details still go to the browser console at "Verbose" level for debugging.
"use client";
import { toast, friendlyError } from "./toast";

declare global {
  interface Window { __appErrors?: unknown[]; __appErrorHandler?: (err: unknown) => void }
}

const IGNORE = /ResizeObserver loop|^Script error\.?$|AbortError|The user aborted a request/i;

function show(err: unknown) {
  const m = typeof err === "string" ? err : friendlyError(err);
  if (!m || IGNORE.test(m)) return;
  console.debug("[error]", err);
  toast.error("Something went wrong: " + m);
}

let installed = false;
export function installErrorToasts() {
  if (installed || typeof window === "undefined") return;
  installed = true;
  if (!window.__appErrors) {
    // Inline script missing (should not happen): catch here, as early as we can.
    window.__appErrors = [];
    const take = (e: Event, err: unknown) => { e.preventDefault(); e.stopImmediatePropagation(); show(err); };
    window.addEventListener("error", (e) => { if (e instanceof ErrorEvent) take(e, e.error ?? e.message); }, { capture: true });
    window.addEventListener("unhandledrejection", (e) => take(e, e.reason), { capture: true });
  }
  window.__appErrorHandler = show;
  for (const err of window.__appErrors.splice(0)) show(err);
  // In development, Next.js also turns every console.error into an overlay.
  // Keep those messages, but at debug level, so the overlay never opens.
  if (process.env.NODE_ENV !== "production") {
    console.error = (...args: unknown[]) => console.debug("[console.error]", ...args);
  }
}

installErrorToasts();
