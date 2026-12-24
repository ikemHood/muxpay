import { createRoot } from "react-dom/client";
import "@fontsource-variable/figtree";
import "./styles.css";
import { Landing } from "./Landing";
import { Logo } from "./Logo";
import { Dashboard } from "./dashboard/Dashboard";
import { EmbedPage, PayPage } from "./checkout/pages";
import { Link, usePath } from "./router";

function App() {
  const path = usePath();
  if (path === "/") return <Landing />;
  if (path === "/dashboard" || path.startsWith("/dashboard/")) return <Dashboard path={path} />;
  const pay = /^\/pay\/(\d+)$/.exec(path)?.[1];
  if (pay) return <PayPage key={pay} id={pay} />;
  const product = /^\/embed\/([\w-]+)$/.exec(path)?.[1];
  if (product) return <EmbedPage productId={product} />;
  return <main className="not-found">
    <Link to="/" aria-label="MuxPay home"><Logo /></Link>
    <h1>Page not found</h1>
    <Link className="btn dark" to="/">Go to the home page</Link>
  </main>;
}

createRoot(document.getElementById("root")!).render(<App />);
