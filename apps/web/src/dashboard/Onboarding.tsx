import { useEffect, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import type { AuthChallenge, Merchant } from "@muxpay/sdk/types";
import { api, errorMessage } from "../api";
import { Logo } from "../Logo";
import { Link } from "../router";
import { Spinner } from "../ui";
import { ProductForm } from "./Products";

function Gate({ children }: { children: ReactNode }) {
  return <main className="gate">
    <Link to="/" aria-label="MuxPay home"><Logo /></Link>
    <div className="gate-card">{children}</div>
    <p className="gate-foot">Testnet</p>
  </main>;
}

export function SignIn({ onSignIn }: { onSignIn: (merchant: Merchant) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function signIn() {
    setBusy(true);
    setError("");
    try {
      const wallet = await import("../wallet");
      const proof = await wallet.signIn((address) => api<AuthChallenge>(`auth/challenge?address=${encodeURIComponent(address)}`));
      onSignIn(await api<Merchant>("auth/verify", proof));
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  return <Gate>
    <h1>Start accepting payments</h1>
    <p className="muted">Your Stellar wallet is your login. No email, no password.</p>
    <button className="btn primary big" type="button" disabled={busy} onClick={signIn}>
      {busy ? "Waiting for your wallet…" : "Sign in with your Stellar wallet"}
    </button>
    <p className="hint">Signing in is free and moves no money.</p>
    {error && <p className="notice" role="alert">{error}</p>}
  </Gate>;
}

export function Onboarding({ merchant, onChange, onDone, onSignOut }: {
  merchant: Merchant; onChange: (merchant: Merchant) => void; onDone: () => void; onSignOut: () => void;
}) {
  const [name, setName] = useState(merchant.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { vaultStatus } = merchant;
  const step = !merchant.name ? 1 : vaultStatus === "ready" ? 3 : 2;

  useEffect(() => {
    if (vaultStatus !== "creating") return;
    let active = true;
    const timer = setInterval(() => {
      api<Merchant>("me").then((next) => { if (active) onChange(next); }, () => undefined);
    }, 2000);
    return () => { active = false; clearInterval(timer); };
  }, [vaultStatus]);

  async function save(event?: FormEvent) {
    event?.preventDefault();
    setBusy(true);
    setError("");
    try {
      onChange(await api<Merchant>("me", { name: name.trim() }));
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  return <Gate>
    <ol className="steps-bar" aria-label={`Step ${step} of 3`}>
      {["Business", "Vault", "Product"].map((label, index) =>
        <li key={label} className={index < step ? "done" : ""} aria-current={index + 1 === step ? "step" : undefined}>{label}</li>)}
    </ol>
    {step === 1 ? <form className="stack" onSubmit={save}>
      <h1>What's your business called?</h1>
      <p className="muted">Customers see this name when they pay.</p>
      <label className="field">Business name
        <input value={name} onChange={(event) => setName(event.target.value)} maxLength={80} required autoFocus autoComplete="organization" />
      </label>
      <button className="btn primary big" type="submit" disabled={busy || !name.trim()}>Continue</button>
    </form> : step === 2 ? <div className="stack">
      <h1>{vaultStatus === "creating" ? "Creating your vault" : "Set up your vault"}</h1>
      <p className="muted">Your vault is where customer payments are held. It belongs to your wallet. MuxPay can convert your payments to dollars. Only your wallet can send money out.</p>
      {vaultStatus === "creating" ? <Spinner label="Setting it up…" /> : <>
        {vaultStatus === "failed" && <p className="notice" role="alert">We couldn't create your vault. Try again.</p>}
        <button className="btn primary big" type="button" disabled={busy} onClick={() => void save()}>
          {vaultStatus === "failed" ? "Try again" : "Create my vault"}
        </button>
      </>}
    </div> : <div className="stack">
      <h1>Add your first product</h1>
      <p className="muted">Your vault is ready. MuxPay can convert your payments to dollars. Only your wallet can send money out.</p>
      <ProductForm onCreated={onDone} />
      <button className="text-button" type="button" onClick={onDone}>Skip for now</button>
    </div>}
    {error && <p className="notice" role="alert">{error}</p>}
    <button className="text-button quiet" type="button" onClick={onSignOut}>Sign out</button>
  </Gate>;
}
