export function nowMs() { return Date.now(); }
export function uid8() { return Math.random().toString(16).slice(2, 10); }
export function manhattan(a, b) { return Math.abs(a.x - b.x) + Math.abs(a.y - b.y); }

export function clampInt(n, min, max) {
  const x = Number(n);
  if (!Number.isInteger(x)) return null;
  if (x < min || x > max) return null;
  return x;
}
