import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { Invoice, InvoiceStatus } from "@muxpay/sdk/types";
import { errorMessage } from "./api";

const statusLabels: Record<InvoiceStatus, string> = {
  pending: "Awaiting payment", partial: "Partly paid", paid: "Paid", overpaid: "Overpaid",
  refunded: "Refunded", expired: "Expired",
};

export function Status({ status, late }: { status: InvoiceStatus; late?: Invoice["latePayment"] }) {
  if (late && status === "expired") {
    return <span className={`badge ${late === "refunded" ? "refunded" : "partial"}`}>{late === "refunded" ? "Late, refunded" : "Paid late"}</span>;
  }
  return <span className={`badge ${status}`}>{statusLabels[status]}</span>;
}

export function Copy({ value, label, className = "btn ghost", onCopy }: {
  value: string; label: string; className?: string; onCopy?: () => void;
}) {
  const [feedback, setFeedback] = useState("");
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(""), 2500);
    return () => clearTimeout(timer);
  }, [feedback]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback("Copied");
      onCopy?.();
    } catch {
      setFeedback("Select and copy manually");
    }
  }
  return <button className={className} type="button" onClick={copy}><span aria-live="polite">{feedback || label}</span></button>;
}

export function Spinner({ label }: { label: string }) {
  return <p className="loading" role="status"><span className="spinner" aria-hidden="true" />{label}</p>;
}

export function Dialog({ title, onClose, children, side }: {
  title: string; onClose: () => void; children: ReactNode; side?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    const opener = document.activeElement as HTMLElement | null;
    dialog.showModal();
    return () => { dialog.close(); opener?.focus(); };
  }, []);
  return <dialog ref={ref} className={side ? "dialog drawer" : "dialog"} aria-label={title}
    onCancel={(event) => { event.preventDefault(); onClose(); }}
    onClick={(event) => { if (event.target === ref.current) onClose(); }}>
    <div className="dialog-body">
      <div className="row between"><h2>{title}</h2>
        <button type="button" className="icon-button" aria-label="Close" onClick={onClose}>×</button></div>
      {children}
    </div>
  </dialog>;
}

/** Loads now and again every `ms`, without overlapping requests. */
export function usePoll<T>(load: () => Promise<T>, ms: number, key = "") {
  const [state, setState] = useState<{ data?: T; error: string; key: string }>({ error: "", key });
  const [round, setRound] = useState(0);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const data = await load();
        if (active) setState({ data, error: "", key });
      } catch (error) {
        if (active) setState((last) => ({ data: last.key === key ? last.data : undefined, error: errorMessage(error), key }));
      } finally {
        if (active && ms) timer = setTimeout(refresh, ms);
      }
    }
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [key, round]);
  const fresh = state.key === key;
  return { data: fresh ? state.data : undefined, error: fresh ? state.error : "", reload: () => setRound((value) => value + 1) };
}
