import { useEffect, useState } from "react";
import { Logo } from "./Logo";
import "./landing.css";

const repo = "https://github.com/ikemHood/muxpay";
const methods = [
  { name: "USDC", place: "On Stellar", amount: "14.00 USDC" },
  { name: "XLM", place: "On Stellar", amount: "122.80 XLM" },
  { name: "USDC", place: "From Arc", amount: "14.00 USDC" },
];

function CheckoutPreview() {
  const [method, setMethod] = useState(1);
  const [stage, setStage] = useState<"choose" | "paying" | "paid">("choose");
  useEffect(() => {
    if (stage !== "paying") return;
    const timer = setTimeout(() => setStage("paid"), 1400);
    return () => clearTimeout(timer);
  }, [stage]);
  return <figure className="shop">
    <div className="shop-bar"><i /><i /><i /><span>fernandpine.example</span></div>
    <div className="shop-page">
      <div className="shop-copy"><b>Fern &amp; Pine</b><p>House blend, 250 g</p><strong>$14.00</strong><span className="shop-buy">Buy now</span></div>
      <svg className="bag" viewBox="0 0 220 280" aria-hidden="true">
        <ellipse cx="116" cy="266" rx="92" ry="10" fill="#b8c9bd" />
        <path d="M34 52h152l12 206a10 10 0 0 1-10 10H32a10 10 0 0 1-10-10z" fill="#1f5b46" />
        <path d="M150 52h36l12 206a10 10 0 0 1-10 10h-30z" fill="#174635" />
        <path d="M30 22h160v34H30z" fill="#2a7359" /><path d="M30 44h160v12H30z" fill="#174635" />
        <rect x="52" y="104" width="100" height="112" rx="6" fill="#f7efdc" />
        <path d="M102 124c26 14 26 48 0 64-26-16-26-50 0-64z" fill="#7a4526" /><path d="M102 126c-9 20 9 38 0 60" fill="none" stroke="#f7efdc" strokeWidth="4" />
        <path d="M74 202h56" stroke="#7a4526" strokeWidth="5" strokeLinecap="round" />
      </svg>
    </div>
    <div className="modal" aria-label="Preview of the MuxPay checkout">
      <div className="modal-head"><span>Fern &amp; Pine</span><strong>$14.00</strong></div>
      {stage === "paid" ? <div className="modal-paid" role="status">
        <svg viewBox="0 0 48 48" aria-hidden="true"><circle cx="24" cy="24" r="24" fill="#12805c" /><path d="m14 25 7 7 14-15" fill="none" stroke="#fff" strokeWidth="4.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
        <strong>Paid</strong><p>Fern &amp; Pine gets dollars.</p>
        <button type="button" onClick={() => setStage("choose")}>Try another way</button>
      </div> : <>
        <fieldset disabled={stage === "paying"}><legend>How do you want to pay?</legend>
          {methods.map(({ name, place, amount }, index) => <label key={place + name}>
            <input type="radio" name="preview" checked={method === index} onChange={() => setMethod(index)} />
            <span><b>{name}</b><small>{place}</small></span><span>{amount}</span>
          </label>)}
        </fieldset>
        <button className="modal-pay" type="button" disabled={stage === "paying"} onClick={() => setStage("paying")}>
          {stage === "paying" ? "Confirming…" : `Pay ${methods[method].amount}`}</button>
      </>}
    </div>
  </figure>;
}

export function Landing() {
  useEffect(() => { document.title = "MuxPay: accept crypto, get paid in dollars"; }, []);
  return <div className="landing">
    <div className="hero"><nav>
      <a href="/" aria-label="MuxPay home"><Logo /></a>
      <div className="links"><a href="#how">How it works</a><a href="#price">Price protection</a><a href="#developers">Developers</a><a href={repo}>GitHub</a></div>
      <a className="button dark" href="/dashboard">Open dashboard</a>
    </nav>
    <header>
      <div className="pitch">
        <h1>Accept crypto.<br />Get paid in dollars.</h1>
        <p>Put a payment button on your website in minutes. Your customers pay with XLM or USDC, and you get dollars.</p>
        <div className="cta"><a className="button blue" href="/dashboard">Start selling</a><a className="button line" href="#how">See how it works</a></div>
      </div>
      <CheckoutPreview />
    </header></div>

    <section id="how" className="band">
      <h2>Start selling in minutes</h2>
      <ol className="steps">
        <li><div className="card-art product"><span>House blend, 250 g</span><b>$14.00</b></div>
          <h3>Add a product</h3><p>Name it and set your price in dollars.</p></li>
        <li><div className="card-art"><code>&lt;script src="…/embed.js"<br />&nbsp;&nbsp;data-product="prod_…"<br />&nbsp;&nbsp;data-reference="1042"&gt;<br />&lt;/script&gt;</code></div>
          <h3>Paste one line</h3><p>Add it to your site and the button appears. Pass your order number and we keep it with the payment.</p></li>
        <li><div className="card-art balance"><small>Balance</small><b>$14.00</b><span>Order 1042 paid</span></div>
          <h3>Get paid</h3><p>Every sale shows up in your dashboard, matched to its order. Withdraw the money or refund a customer from there, whenever you want.</p></li>
      </ol>
    </section>

    <section id="price" className="band ink">
      <div><h2>XLM drops 10% overnight. Your dollars don't.</h2>
        <p>When a customer pays in XLM, MuxPay swaps it for dollars within seconds. It checks the rate first and holds off if the price is bad, then tries again.</p></div>
      <div className="quotes">
        <p>A customer pays $14.00 in XLM</p>
        <div className="quote good"><span>Fair rate</span><b>$13.92</b><em>Swapped</em></div>
        <div className="quote bad"><span>Bad rate</span><b>$11.40</b><em>Blocked</em></div>
      </div>
    </section>

    <section className="band chains">
      <div><h2>Sell to customers on other chains</h2>
        <p>Someone with USDC on Arc can buy from you using the wallet they already have. The payment reaches you in about 20 seconds, and you have nothing extra to set up.</p></div>
      <div className="route" role="img" aria-label="USDC goes from the customer on Arc, through Circle, to your vault on Stellar in about 20 seconds">
        <span>Customer<small>Arc</small></span><i /><span>Circle<small>Transfers</small></span><i /><span>You<small>Paid</small></span>
      </div>
    </section>

    <section id="developers" className="band sky">
      <div><h2>Build your own checkout</h2>
        <p>Create a payment with one API call and see when it clears. AI agents can pay you too, within the spending limit their owner sets.</p>
        <a className="button dark" href={`${repo}/blob/main/docs/api.md`}>Read the docs</a></div>
      <pre><code>{`curl ${window.location.origin}/api/invoices \\
  -H "Authorization: Bearer $API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"currency": "USD",
       "amountUsd": "140000000",
       "description": "House blend, 250 g"}'`}</code></pre>
    </section>

    <section className="band closing"><h2>Make your first sale today</h2><a className="button dark" href="/dashboard">Start selling</a></section>

    <footer className="band"><Logo /><span className="live">Live on Stellar testnet, where dollars are a test token</span>
      <a href={repo}>GitHub</a><a href="/dashboard">Dashboard</a></footer>
  </div>;
}
