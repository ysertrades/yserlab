import { env } from "./env.js";
import { log } from "./store.js";

/**
 * HyperProp sync, while the app is closed: every 15 minutes the bot asks the app's `hyperprop` edge function to bring in newly closed trades
 * for everyone who picked accounts with auto-sync on. The function reads HyperProp with each person's Read only key and writes their
 * journal; the bot only rings the bell (with its service key) and logs failures.
 */
export async function syncHyperprop() {
  if (!env.supabaseUrl || !env.supabaseKey) return;
  const res = await fetch(`${env.supabaseUrl}/functions/v1/hyperprop`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.supabaseKey}`, apikey: env.supabaseKey },
    body: JSON.stringify({ action: "cron" }), signal: AbortSignal.timeout(120_000),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok || out.ok === false) { await log("hyperprop", { error: out.error ?? `HTTP ${res.status}` }, false); return; }
  const added = (out.report ?? []).reduce((n, r) => n + (r.added ?? 0), 0), failed = (out.report ?? []).filter(r => r.error);
  if (added || failed.length) await log("hyperprop", { note: `${added} trade${added === 1 ? "" : "s"} journaled`, ...(failed.length ? { error: failed[0].error } : {}) }, !failed.length);
}
