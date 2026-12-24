import { useEffect, useState } from "react";
import type { Invoice, Health, Merchant, Product } from "@muxpay/sdk/types";
import { api, ApiError, errorMessage } from "../api";
import { shortAddress } from "../format";
import { Logo } from "../Logo";
import { Link, navigate } from "../router";
import { Spinner, usePoll } from "../ui";
import { Balance } from "./Balance";
import { Developers } from "./Developers";
import { Home } from "./Home";
import { Onboarding, SignIn } from "./Onboarding";
import { Payments } from "./Payments";
import { Products } from "./Products";
import "./dashboard.css";

const pages = [
  { path: "/dashboard", name: "Home", icon: "M4 11 12 4l8 7v9h-5v-6H9v6H4z" },
  { path: "/dashboard/products", name: "Products", icon: "M4 8l8-4 8 4v8l-8 4-8-4zm0 0 8 4 8-4m-8 4v8" },
  { path: "/dashboard/payments", name: "Payments", icon: "M3 6h18v12H3zm0 4h18M7 15h4" },
  { path: "/dashboard/balance", name: "Balance", icon: "M4 7h15a1 1 0 0 1 1 1v11H4V5h13m-1 9h1" },
  { path: "/dashboard/developers", name: "Developers", icon: "m8 7-5 5 5 5m8-10 5 5-5 5" },
];

export interface Data {
  merchant: Merchant;
  health?: Health;
  invoices?: Invoice[];
  products?: Product[];
  error: string;
  reloadProducts: () => void;
}

export function Dashboard({ path }: { path: string }) {
  // null means signed out, undefined means still checking.
  const [merchant, setMerchant] = useState<Merchant | null>();
  const [error, setError] = useState("");
  // Stays on until the last step, which comes after the vault is ready.
  const [settingUp, setSettingUp] = useState(false);

  async function load() {
    try {
      setMerchant(await api<Merchant>("me"));
      setError("");
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) setMerchant(null);
      else setError(errorMessage(error));
    }
  }

  useEffect(() => { document.title = "Dashboard | MuxPay"; void load(); }, []);

  if (merchant === undefined) return <main className="gate">
    {error ? <div className="gate-card"><p className="notice" role="alert">{error}</p>
      <button className="btn dark" type="button" onClick={() => void load()}>Try again</button></div>
      : <Spinner label="Loading your dashboard…" />}
  </main>;
  if (merchant === null) return <SignIn onSignIn={setMerchant} />;

  async function signOut() {
    try {
      await api("auth/logout", {});
    } finally {
      setSettingUp(false);
      setMerchant(null);
      navigate("/dashboard");
    }
  }

  const incomplete = !merchant.name || merchant.vaultStatus !== "ready";
  if (incomplete && !settingUp) setSettingUp(true);
  if (incomplete || settingUp) {
    return <Onboarding merchant={merchant} onChange={setMerchant} onDone={() => setSettingUp(false)} onSignOut={signOut} />;
  }
  return <Shell path={path} merchant={merchant} onSignOut={signOut} onSignedOut={() => setMerchant(null)} />;
}

function Shell({ path, merchant, onSignOut, onSignedOut }: {
  path: string; merchant: Merchant; onSignOut: () => void; onSignedOut: () => void;
}) {
  // An expired session sends the merchant back to sign in.
  const guarded = <T,>(path: string) => () => api<T>(path).catch((error) => {
    if (error instanceof ApiError && error.status === 401) onSignedOut();
    throw error;
  });
  const invoices = usePoll(guarded<Invoice[]>("invoices"), 4000);
  const products = usePoll(guarded<Product[]>("products"), 15_000);
  const health = usePoll(() => api<Health>("health"), 30_000);
  const data: Data = {
    merchant, health: health.data, invoices: invoices.data, products: products.data?.filter((product) => !product.archived),
    error: invoices.error || products.error, reloadProducts: products.reload,
  };

  const page = path === "/dashboard" ? <Home {...data} />
    : path === "/dashboard/products" ? <Products {...data} />
    : path === "/dashboard/payments" ? <Payments {...data} />
    : path === "/dashboard/balance" ? <Balance {...data} />
    : path === "/dashboard/developers" ? <Developers {...data} />
    : <div className="stack"><h1>Page not found</h1><Link to="/dashboard">Back to home</Link></div>;

  return <div className="dash">
    <aside className="side">
      <Link to="/" aria-label="MuxPay home"><Logo /></Link>
      <nav aria-label="Dashboard">
        {pages.map(({ path: to, name, icon }) => <Link key={to} to={to} aria-current={path === to ? "page" : undefined}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d={icon} /></svg>{name}
        </Link>)}
      </nav>
      <div className="account">
        <strong>{merchant.name}</strong>
        <small title={merchant.address}>{shortAddress(merchant.address)}</small>
        <span className="testnet">Testnet</span>
        <button className="text-button" type="button" onClick={onSignOut}>Sign out</button>
      </div>
    </aside>
    <main className="content">
      {data.error && <p className="notice" role="alert">{data.error}</p>}
      {page}
    </main>
  </div>;
}
