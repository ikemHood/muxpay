// Browsers can block storage inside a third-party iframe, where touching it throws.
export const storage = {
  get(key: string) {
    try { return localStorage.getItem(key); } catch { return null; }
  },
  set(key: string, value: string) {
    try { localStorage.setItem(key, value); return true; } catch { return false; }
  },
  remove(key: string) {
    try { localStorage.removeItem(key); } catch { /* nothing to remove */ }
  },
};
