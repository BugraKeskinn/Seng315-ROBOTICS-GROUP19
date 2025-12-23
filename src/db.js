import pg from "pg";
const { Pool } = pg;

export const pool = new Pool({ connectionString: process.env.DATABASE_URL });

export async function waitForDb({ retries = 30, delayMs = 1000 } = {}) {
  let lastErr = null;
  for (let i = 0; i < retries; i++) {
    try {
      await pool.query("SELECT 1");
      return;
    } catch (e) {
      lastErr = e;
      await new Promise(r => setTimeout(r, delayMs));
    }
  }
  throw lastErr ?? new Error("DB not ready");
}

export async function getMeta(key) {
  const r = await pool.query("SELECT v FROM bb_meta WHERE k=$1", [key]);
  if (r.rowCount === 0) return null;
  return r.rows[0].v;
}

export async function setMeta(key, value) {
  await pool.query(
    "INSERT INTO bb_meta(k, v) VALUES ($1, $2::jsonb) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v",
    [key, JSON.stringify(value)]
  );
}

export async function bumpVersion() {
  const v = await getMeta("version");
  const next = (typeof v === "number" ? v : Number(v ?? 0)) + 1;
  await setMeta("version", next);
  return next;
}
