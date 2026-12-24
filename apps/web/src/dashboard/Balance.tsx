import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { toUnits } from "@muxpay/sdk/amount";
import { XLM } from "@muxpay/sdk/network";
import type { GuardStatus, SweepResult, TreasuryBalance, TreasuryBalances } from "@muxpay/sdk/types";
import { api, errorMessage } from "../api";
import { decimalAmount, shortAddress, tokenName, txExplorer, usd } from "../format";
import { Dialog, Spinner, usePoll } from "../ui";
import type { Data } from "./Dashboard";

export function Balance({ merchant, health }: Data) {
  const balances = usePoll(() => api<TreasuryBalances>("balances"), 8000);
  const data = balances.data;
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SweepResult>();
  const [error, setError] = useState("");
  const [withdrawing, setWithdrawing] = useState<TreasuryBalance>();

  async function convert(token: string, route: "demo" | "soroswap-usdc") {
    setBusy(true);
    setError("");
    setResult(undefined);
    try {
      const outcome = await api<SweepResult>("sweep", { token, route, amount: route === "soroswap-usdc" ? "100000000" : undefined });
      setResult(outcome);
      if (outcome.txHash) balances.reload();
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  const name = (balance: TreasuryBalance) => tokenName(balance.token, data?.settlement) === "Other token"
    ? balance.label : tokenName(balance.token, data?.settlement);
  const total = data?.balances.reduce((sum, { valueUsd }) => sum + BigInt(valueUsd ?? "0"), 0n) ?? 0n;
  const incomplete = data?.balances.some(({ valueUsd, amount }) => valueUsd === null && amount !== "0");
  const assets = [...new Set(["XLM", "USDC", ...(data?.balances.flatMap(({ asset }) => asset ? [asset] : []) ?? [])])];

  return <div className="stack page">
    <h1>Balance</h1>
    {health && !health.treasuryEnabled ? <div className="card empty"><h2>Balances are not available</h2>
      <p>This server has no treasury configured.</p></div>
      : !data ? balances.error ? <p className="notice" role="alert">{balances.error}</p> : <Spinner label="Reading your vault…" /> : <>
        <section className="card total">
          <p>In your vault</p>
          <strong>{usd(total)}</strong>
          <span>{incomplete ? "Some holdings have no price right now and are not counted." : "MuxPay can convert your payments to dollars. Only your wallet can send money out."}</span>
        </section>
        {health?.autoConvert && <p className="muted">XLM paid on dollar orders converts to dollars automatically when the price is fair.</p>}
        <ul className="holdings card">
          {data.balances.map((balance) => <li key={balance.token}>
            <span><b>{name(balance)}</b><small>{balance.valueUsd === null ? "No price available" : `Worth ${usd(balance.valueUsd)}`}</small></span>
            <span className="amount">{decimalAmount(balance.amount, balance.decimals)}</span>
            <span className="row">
              {balance.asset === "XLM" && <button className="btn ghost" type="button"
                disabled={busy || balance.amount === "0"} onClick={() => void convert(balance.token, "demo")}>Convert to dollars</button>}
              <button className="btn ghost" type="button" disabled={balance.amount === "0" || !merchant.vault}
                onClick={() => setWithdrawing(balance)}>Withdraw</button>
            </span>
          </li>)}
        </ul>
        {balances.error && <p className="notice" role="status">{balances.error}</p>}
        {busy && <Spinner label="Checking the price…" />}
        {result && <p className="notice" role="status">
          {result.txHash ? <>Converted to dollars. <a href={txExplorer + result.txHash} target="_blank" rel="noreferrer">View conversion</a></>
            : result.decision?.ok ? "The price is fair, but nothing was converted."
            : result.reason === "RouterRejected" ? "The pool could not quote a price. Nothing was converted."
            : "Not converted: the price wasn't fair. Your balance is unchanged."}
        </p>}
        {error && <p className="notice" role="alert">{error}</p>}
        <details className="card">
          <summary>Price protection details</summary>
          <div className="stack">
            <p className="muted">Before every conversion, the pool's price is compared with independent price sources. Dollars here are mUSDC, a testnet stand-in: the Circle USDC pool quotes well outside the market price.</p>
            {data.balances.some(({ token }) => token === XLM) && <button className="btn ghost" type="button" disabled={busy}
              onClick={() => void convert(XLM, "soroswap-usdc")}>Check 10 XLM against the Circle USDC pool</button>}
            {result?.decision && <dl className="facts">
              <div><dt>Fair amount</dt><dd>{decimalAmount(result.decision.fairOut, result.settlement.decimals)}</dd></div>
              <div><dt>Minimum accepted</dt><dd>{decimalAmount(result.decision.minOut, result.settlement.decimals)}</dd></div>
              <div><dt>Pool offers</dt><dd>{decimalAmount(result.decision.poolOut, result.settlement.decimals)}</dd></div>
              <div><dt>Difference</dt><dd>{decimalAmount(String(result.decision.poolDeviationBps), 2)}%</dd></div>
            </dl>}
            <Oracles assets={assets} />
          </div>
        </details>
      </>}
    {withdrawing && health && merchant.vault && <Withdraw balance={withdrawing} name={name(withdrawing)} vault={merchant.vault}
      owner={merchant.address} rpcUrl={health.rpcUrl} onClose={() => { setWithdrawing(undefined); balances.reload(); }} />}
  </div>;
}

function Oracles({ assets }: { assets: string[] }) {
  const [asset, setAsset] = useState("XLM");
  const [guard, setGuard] = useState<GuardStatus>();
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setGuard(undefined);
    setError("");
    api<GuardStatus>(`guard/${asset}`).then(
      (report) => { if (active) setGuard(report); },
      (error) => { if (active) setError(errorMessage(error)); },
    );
    return () => { active = false; };
  }, [asset]);

  return <>
    <label className="field">Price sources for
      <select value={asset} onChange={(event) => setAsset(event.target.value)}>{assets.map((item) => <option key={item}>{item}</option>)}</select>
    </label>
    {!guard ? <p className="muted" role="status">{error || "Loading prices…"}</p> : <>
      <p>{guard.price ? `Agreed price: $${decimalAmount(guard.price.price, 14)}` : guard.error}</p>
      <div className="scroll">
        <table>
          <thead><tr><th scope="col">Source</th><th scope="col">Price (USD)</th><th scope="col">Age</th><th scope="col">Used</th></tr></thead>
          <tbody>{guard.readings.map((reading) => <tr key={reading.source}>
            <th scope="row">{reading.source}</th>
            <td>{reading.price === null ? "Unavailable" : `$${decimalAmount(reading.price, 14)}`}</td>
            <td>{reading.ageSecs === null ? "—" : `${reading.ageSecs} s`}</td>
            <td>{reading.used ? "Yes" : "No"}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </>}
  </>;
}

function Withdraw({ balance, name, vault, owner, rpcUrl, onClose }: {
  balance: TreasuryBalance; name: string; vault: string; owner: string; rpcUrl: string; onClose: () => void;
}) {
  const available = decimalAmount(balance.amount, balance.decimals).replaceAll(",", "");
  const [amount, setAmount] = useState(available);
  const [units, setUnits] = useState("");
  const [busy, setBusy] = useState(false);
  const [hash, setHash] = useState("");
  const [step, setStep] = useState<"trustline" | "withdrawal">();
  const [error, setError] = useState("");

  function review(event: FormEvent) {
    event.preventDefault();
    setError("");
    try {
      const value = toUnits(amount, balance.decimals);
      if (BigInt(value) > BigInt(balance.amount)) throw new Error(`You have ${available} available.`);
      setUnits(value);
    } catch (error) {
      setError(errorMessage(error));
    }
  }

  async function send() {
    setBusy(true);
    setError("");
    try {
      const { withdrawFromVault } = await import("../wallet");
      setHash(await withdrawFromVault({ vault, token: balance.token, amount: units, owner }, rpcUrl, setStep));
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
      setStep(undefined);
    }
  }

  return <Dialog title={`Withdraw ${name}`} onClose={() => { if (!busy) onClose(); }}>
    {hash ? <>
      <p role="status">Sent to your wallet. <a href={txExplorer + hash} target="_blank" rel="noreferrer">View on explorer</a></p>
      <button className="btn dark" type="button" onClick={onClose}>Done</button>
    </> : units ? <>
      <dl className="facts">
        <div><dt>Amount</dt><dd>{decimalAmount(units, balance.decimals)} {name}</dd></div>
        <div><dt>To your wallet</dt><dd title={owner}>{shortAddress(owner)}</dd></div>
      </dl>
      {step === "trustline" && <p className="notice" role="status">First time withdrawing {name}: approve it in your wallet, then approve the withdrawal.</p>}
      <p className="hint">You approve this in your wallet. Your wallet pays the network fee in testnet XLM.</p>
      <div className="row">
        <button className="btn primary" type="button" disabled={busy} onClick={() => void send()}>{busy ? "Waiting for your wallet…" : "Confirm in wallet"}</button>
        <button className="btn ghost" type="button" disabled={busy} onClick={() => setUnits("")}>Back</button>
      </div>
    </> : <form className="stack" onSubmit={review}>
      <label className="field">Amount
        <input value={amount} onChange={(event) => setAmount(event.target.value)} inputMode="decimal" required />
        <small>{available} available</small>
      </label>
      <button className="btn primary big" type="submit">Review</button>
    </form>}
    {error && <p className="notice" role="alert">{error}</p>}
  </Dialog>;
}
