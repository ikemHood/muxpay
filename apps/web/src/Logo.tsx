/** An "m" whose three legs, the ways to pay, join into one. */
export function Logo() {
  return <span className="logo">
    <svg viewBox="0 0 64 64" aria-hidden="true">
      <rect width="64" height="64" rx="16" fill="#ffc83d" />
      <g fill="none" strokeWidth="8.5" strokeLinecap="round">
        <path stroke="#17140d" d="M15 47V29a8.5 8.5 0 0 1 17 0M32 29a8.5 8.5 0 0 1 17 0v18" />
        <path stroke="#2746f0" d="M32 29v18" />
      </g>
    </svg>
    MuxPay
  </span>;
}
