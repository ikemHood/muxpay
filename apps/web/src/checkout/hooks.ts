import { useEffect, useState } from "react";
import QRCode from "qrcode";
import type { Health } from "@muxpay/sdk/types";
import { api } from "../api";
import { storage } from "../storage";

export const framed = window.self !== window.top;

/** Keeps asking until the server answers. */
export function useHealth() {
  const [health, setHealth] = useState<Health>();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let active = true;
    const load = () => api<Health>("health").then(
      (value) => { if (active) setHealth(value); },
      () => { if (active) timer = setTimeout(load, 3000); },
    );
    void load();
    return () => { active = false; clearTimeout(timer); };
  }, []);
  return health;
}

export function useNow() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** Inside another site's iframe, wallets may be out of reach. Assume so until one answers. */
export function useWalletReach() {
  const [reach, setReach] = useState({ stellar: !framed, arc: !framed });
  useEffect(() => {
    if (!framed) return;
    void import("../wallet").then((wallet) => wallet.isWalletReachable())
      .then((stellar) => setReach((last) => ({ ...last, stellar })));
    // A transfer from Arc is only started where its hash can be saved.
    if (storage.set("muxpay:storage", "1")) {
      void import("../evm").then(({ findWallets }) => findWallets())
        .then((wallets) => setReach((last) => ({ ...last, arc: wallets.length > 0 })));
    }
  }, []);
  return reach;
}

export function useQrCode(address?: string) {
  const [qr, setQr] = useState("");
  useEffect(() => {
    if (!address) return;
    let active = true;
    QRCode.toDataURL(address, { width: 320, margin: 1 }).then(
      (value) => { if (active) setQr(value); },
      () => { if (active) setQr(""); },
    );
    return () => { active = false; };
  }, [address]);
  return qr;
}
