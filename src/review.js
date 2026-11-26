import { DateTime } from "luxon";
import { ZONE } from "./calendar/feed.js";
import { entries, settings, once, log } from "./store.js";
import { deliver, textPost } from "./post.js";
import { complete } from "./brain/router.js";
import { periodRows } from "./cards.js";

/**
 * The weekly review: the week's journal (HyperProp trades arrive there by themselves) read back as numbers and patterns, posted once a
 * week. The numbers are worked out here; the AI only writes the short read of them, and never tells you what to trade.
 */
const nowNY = () => DateTime.now().setZone(ZONE);
const money = n => `${n < 0 ? "−" : n > 0 ? "+" : ""}$${Math.abs(Math.round(n)).toLocaleString("en-US")}`;
const pct = n => `${Math.round(n * 100)}%`;
const sum = list => list.reduce((s, e) => s + (e.pnl ?? 0), 0);

export function weekStats(rows) {
  const list = rows.filter(e => e.pnl != null).sort((a, b) => String(a.traded_at ?? a.trade_date).localeCompare(String(b.traded_at ?? b.trade_date)));
  const wins = list.filter(e => e.pnl > 0), losses = list.filter(e => e.pnl < 0);
  const grossWin = sum(wins), grossLoss = -sum(losses);
  const group = key => {
    const m = new Map();
    for (const e of list) { const k = key(e) || "—"; const g = m.get(k) ?? { n: 0, pnl: 0, wins: 0 }; g.n++; g.pnl += e.pnl; if (e.pnl > 0) g.wins++; m.set(k, g); }
    return [...m.entries()].map(([k, g]) => ({ k, ...g })).sort((a, b) => b.pnl - a.pnl);
  };
  let streak = 0, worstStreak = 0;
  for (const e of list) { streak = e.pnl < 0 ? streak + 1 : 0; worstStreak = Math.max(worstStreak, streak); }
  const days = group(e => e.trade_date);
  const rs = list.map(e => e.r_multiple).filter(r => r != null);
  return {
    n: list.length, pnl: sum(list), wins: wins.length, losses: losses.length, winRate: list.length ? wins.length / list.length : 0,
    avgWin: wins.length ? grossWin / wins.length : 0, avgLoss: losses.length ? grossLoss / losses.length : 0,
    profitFactor: grossLoss ? grossWin / grossLoss : null,
    best: list.reduce((b, e) => !b || e.pnl > b.pnl ? e : b, null), worst: list.reduce((w, e) => !w || e.pnl < w.pnl ? e : w, null),
    sessions: group(e => e.session), instruments: group(e => e.instrument), sides: group(e => e.direction),
    days, maxPerDay: Math.max(0, ...days.map(d => d.n)), worstStreak,
    r: rs.length ? rs.reduce((s, r) => s + Number(r), 0) : null,
  };
}

const line = g => `${g.k} ${money(g.pnl)} (${g.n} · ${pct(g.wins / g.n)} wins)`;

function statsText(s, label) {
  const out = [
    `## 📒 Weekly review · ${label}`,
    `**${money(s.pnl)}** net · ${s.n} trade${s.n === 1 ? "" : "s"} · ${pct(s.winRate)} win rate${s.profitFactor != null ? ` · PF ${s.profitFactor.toFixed(2)}` : ""}${s.r != null ? ` · ${s.r > 0 ? "+" : ""}${s.r.toFixed(2)}R` : ""}`,
    `Avg win ${money(s.avgWin)} · avg loss ${money(-s.avgLoss)}${s.avgLoss ? ` · ratio ${(s.avgWin / s.avgLoss).toFixed(2)}` : ""}`,
  ];
  if (s.sessions.length) out.push(`**Sessions** ${s.sessions.map(line).join(" · ")}`);
  if (s.instruments.length) out.push(`**Instruments** ${s.instruments.map(line).join(" · ")}`);
  if (s.sides.length) out.push(`**Sides** ${s.sides.map(line).join(" · ")}`);
  if (s.days.length) out.push(`**Days** ${[...s.days].sort((a, b) => a.k.localeCompare(b.k)).map(d => `${DateTime.fromISO(d.k).toFormat("ccc")} ${money(d.pnl)} (${d.n})`).join(" · ")}`);
  if (s.best && s.worst) out.push(`Best ${s.best.instrument ?? ""} ${s.best.direction ?? ""} ${money(s.best.pnl)} · worst ${s.worst.instrument ?? ""} ${s.worst.direction ?? ""} ${money(s.worst.pnl)} · most trades in a day ${s.maxPerDay} · longest losing run ${s.worstStreak}`);
  return out.join("\n");
}

async function aiRead(s, rows) {
  const trades = rows.slice(0, 60).map(e => ({ day: e.trade_date, time: e.traded_at, instrument: e.instrument, side: e.direction, session: e.session, size: e.size, pnl: e.pnl, r: e.r_multiple, title: e.title }));
  const { text } = await complete({
    task: "general", max: 450, temperature: 0.3, deadlineMs: 30_000,
    system: "You review a trader's own journal for the week. Write 3 to 5 short bullet points (each under 25 words) about patterns in THEIR data: when and where they did well or badly, overtrading, size changes after losses, a losing run, a session or instrument that cost them. Plain words, no hype, no emojis. Only describe what the numbers show. Never tell them what to buy, sell or trade next, never predict the market, and never give financial advice. End with one line starting 'Watch next week:' naming one habit from the data to watch (a behaviour, not a trade).",
    messages: [{ role: "user", content: JSON.stringify({ stats: { ...s, best: undefined, worst: undefined }, trades }) }],
  });
  return String(text ?? "").trim().slice(0, 1400);
}

/** Posts the review of the week `day` falls in (Monday to Sunday). Returns how many channels it reached. */
export async function postReview(client, { force = false, last = false } = {}) {
  const { config, owner } = await settings();
  const spec = config.cards.review;
  let day = nowNY();
  if (last) day = day.minus({ weeks: 1 });
  const rows = periodRows(await entries(owner), "weekly", day);
  if (!rows.length) { if (force) await log("cards.review", { note: "no trades this week: nothing posted" }); return 0; }
  const s = weekStats(rows);
  const label = `week of ${day.startOf("week").toFormat("d LLL")}`;
  let read = "";
  if (spec.ai !== false) { try { read = await aiRead(s, rows); } catch (e) { await log("cards.review", { note: `AI read skipped: ${e.message}` }, false); } }
  const text = `${statsText(s, label)}${read ? `\n\n${read}` : ""}\n-# From your journal · not financial advice`;
  return deliver(client, spec.channels, () => textPost({ text: text.slice(0, 3900), accent: s.pnl > 0 ? "up" : s.pnl < 0 ? "down" : "flat" }), "cards.review");
}

/** Called every few seconds with the cards: posts the review once, on its day and time. */
export async function checkReview(client) {
  const { config } = await settings();
  const r = config.cards.review, now = nowNY();
  if (!r?.on || now.weekday % 7 !== Number(r.day) % 7) return;
  const [h, m] = String(r.time).split(":").map(Number);
  const d = now.diff(now.set({ hour: h, minute: m, second: 0, millisecond: 0 }), "minutes").minutes;
  if (d >= 0 && d < 10 && await once(`review:${now.toISODate()}`)) await postReview(client);
}
