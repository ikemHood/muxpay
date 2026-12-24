/* MuxPay checkout button. <script src="https://HOST/embed.js" data-product="prod_..." data-reference="order-1042"></script> */
(() => {
  const script = document.currentScript;

  window.MuxPay ||= (() => {
    const origin = new URL(script.src).origin;
    const checkouts = new Map();

    function build(key, product, reference) {
      const host = document.createElement("div");
      const root = host.attachShadow({ mode: "open" });
      root.innerHTML = `<style>
        dialog { width: min(420px, calc(100vw - 24px)); height: min(720px, calc(100vh - 24px)); height: min(720px, calc(100dvh - 24px));
          max-width: none; max-height: none; padding: 0; border: 0; border-radius: 20px; overflow: hidden; background: #fff; box-shadow: 0 30px 80px #0006; }
        dialog::backdrop { background: #17140da6; }
        iframe { position: relative; display: block; width: 100%; height: 100%; border: 0; }
        p { position: absolute; inset: 45% 0 auto; margin: 0; text-align: center; font: 15px system-ui, sans-serif; color: #5d606b; }
        button { position: absolute; z-index: 1; top: 12px; right: 12px; width: 40px; height: 40px; border: 0; border-radius: 12px;
          background: #f1f2ee; color: #17140d; font: 26px/1 system-ui, sans-serif; cursor: pointer; }
        button:focus-visible { outline: 3px solid #2746f0; outline-offset: 2px; }
        @media (max-width: 480px) { dialog { width: 100vw; height: 100vh; height: 100dvh; border-radius: 0; } }
      </style>
      <dialog aria-label="MuxPay checkout">
        <button type="button" aria-label="Close checkout" autofocus>&times;</button>
        <p role="status">Loading checkout&hellip;</p>
        <iframe title="MuxPay checkout" allow="clipboard-write"></iframe>
      </dialog>`;
      const checkout = { key, host, dialog: root.querySelector("dialog"), frame: root.querySelector("iframe"), status: root.querySelector("p") };
      checkout.frame.src = `${origin}/embed/${encodeURIComponent(product)}${reference ? `?reference=${encodeURIComponent(reference)}` : ""}`;
      root.querySelector("button").addEventListener("click", () => close(checkout));
      checkout.dialog.addEventListener("close", () => closed(checkout));
      document.body.append(host);
      return checkout;
    }

    function open({ product, reference }) {
      if (!product) return;
      const key = JSON.stringify([product, reference]);
      let checkout = checkouts.get(key);
      if (!checkout) checkouts.set(key, checkout = build(key, product, reference));
      if (checkout.dialog.open) return;
      checkout.opener = document.activeElement;
      checkout.overflow = document.documentElement.style.overflow;
      document.documentElement.style.overflow = "hidden";
      checkout.dialog.showModal();
    }

    function close(checkout) {
      checkout.dialog.close();
    }

    function closed(checkout) {
      document.documentElement.style.overflow = checkout.overflow;
      checkout.opener?.focus?.();
      // An unfinished checkout is only hidden, so a payment in progress is not lost.
      if (checkout.paid) {
        checkout.host.remove();
        checkouts.delete(checkout.key);
      }
    }

    window.addEventListener("message", (event) => {
      if (event.origin !== origin || event.data?.source !== "muxpay") return;
      const checkout = [...checkouts.values()].find((item) => item.frame.contentWindow === event.source);
      if (!checkout) return;
      const { type, invoiceId } = event.data;
      if (type === "ready") checkout.status.hidden = true;
      else if (type === "close") close(checkout);
      else if (type === "paid" && !checkout.paid) {
        checkout.paid = true;
        // For the page's interface only. Confirm the order on your server before fulfilling it.
        window.dispatchEvent(new CustomEvent("muxpay:paid", { detail: { invoiceId, reference: JSON.parse(checkout.key)[1] ?? undefined } }));
      }
    });

    return { open };
  })();

  const product = script?.dataset.product;
  if (!product) return;
  const host = document.createElement("span");
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `<style>
    button { display: inline-flex; align-items: center; gap: 10px; min-height: 48px; padding: 0 22px; border: 0; border-radius: 12px;
      background: #2746f0; color: #fff; font: 650 16px/1 system-ui, sans-serif; cursor: pointer; }
    button:hover { background: #1b34c4; }
    button:focus-visible { outline: 3px solid #2746f0; outline-offset: 3px; }
  </style><button type="button" part="button" aria-haspopup="dialog"></button>`;
  const button = root.querySelector("button");
  button.textContent = script.dataset.label || "Pay with crypto";
  button.addEventListener("click", () => window.MuxPay.open({ product, reference: script.dataset.reference }));
  // A script in <head> has nowhere visible to put a button.
  if (script.parentNode === document.head) document.addEventListener("DOMContentLoaded", () => document.body.append(host));
  else script.after(host);
})();
