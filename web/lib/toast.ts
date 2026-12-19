// Small toast store: every message the user should see (errors, warnings,
// "it worked!") goes through here and shows up as a toast in the corner.
export type ToastKind = "error" | "warn" | "success" | "info";
export interface ToastAction { label: string; run: () => void }
export interface Toast { id: number; kind: ToastKind; msg: string; count: number; action?: ToastAction }

const TTL: Record<ToastKind, number> = { error: 8000, warn: 6000, success: 3500, info: 4500 };
const MAX = 5;

class ToastStore {
  list: Toast[] = [];
  private nextId = 1;
  private timers = new Map<number, ReturnType<typeof setTimeout>>();
  private listeners = new Set<() => void>();

  subscribe(l: () => void) { this.listeners.add(l); return () => { this.listeners.delete(l); }; }
  private emit() { for (const l of this.listeners) l(); }

  show(kind: ToastKind, msg: string, action?: ToastAction) {
    msg = msg.trim();
    if (!msg) return;
    // The same message again: bump it instead of stacking copies.
    const same = this.list.find((t) => t.msg === msg && t.kind === kind);
    if (same) {
      same.count++;
      this.arm(same.id, kind);
      this.emit();
      return same.id;
    }
    const t: Toast = { id: this.nextId++, kind, msg, count: 1, action };
    this.list = [...this.list, t].slice(-MAX);
    this.arm(t.id, kind);
    this.emit();
    return t.id;
  }

  private arm(id: number, kind: ToastKind) {
    clearTimeout(this.timers.get(id));
    this.timers.set(id, setTimeout(() => this.dismiss(id), TTL[kind]));
  }

  dismiss(id: number) {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    this.list = this.list.filter((t) => t.id !== id);
    this.emit();
  }
}

export const toasts = new ToastStore();

export const toast = {
  error: (msg: string, action?: ToastAction) => toasts.show("error", msg, action),
  warn: (msg: string, action?: ToastAction) => toasts.show("warn", msg, action),
  success: (msg: string, action?: ToastAction) => toasts.show("success", msg, action),
  info: (msg: string, action?: ToastAction) => toasts.show("info", msg, action),
};

/** Turn any thrown thing into a short message a kid can understand. */
export function friendlyError(e: unknown): string {
  const err = e as { name?: string; message?: string } | null;
  const name = err?.name ?? "";
  const msg = err?.message ?? String(e);
  if (name === "NotFoundError" && /cancel/i.test(msg)) return "No armband was picked. Press Connect band and choose your band from the list.";
  if (name === "NotAllowedError" && /bluetooth/i.test(msg)) return "Bluetooth was blocked. Allow Bluetooth for this website and try again.";
  if (name === "NetworkError" || /GATT/i.test(msg)) return "Couldn't talk to the armband. Switch it off and on, keep it close, then try again.";
  if (/Failed to fetch|NetworkError when attempting/i.test(msg)) return "Couldn't download a file. Check your internet and reload the page.";
  if (/bluetooth adapter not available/i.test(msg)) return "Bluetooth is off on this computer. Switch it on and try again.";
  return msg;
}
