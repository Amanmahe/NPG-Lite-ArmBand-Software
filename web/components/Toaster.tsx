"use client";
import { useSubscribe } from "@/lib/app";
import { toasts } from "@/lib/toast";

export default function Toaster() {
  useSubscribe(toasts);
  return (
    <div className="toasts" aria-live="polite">
      {toasts.list.map((t) => (
        <div key={t.id} className={"toast " + t.kind} role={t.kind === "error" ? "alert" : "status"}>
          <div className="toastBody">
            {t.msg}{t.count > 1 && <span className="toastCount">×{t.count}</span>}
            {t.action && <button className="toastAction" onClick={() => { t.action!.run(); toasts.dismiss(t.id); }}>{t.action.label}</button>}
          </div>
          <button className="toastClose" aria-label="Close" onClick={() => toasts.dismiss(t.id)}>Close</button>
        </div>
      ))}
    </div>
  );
}
