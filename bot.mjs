// huizhi-perps-bot: conservative trend/momentum paper bot for predicted.gg.
// Paper only. No real money. Node >= 22, zero dependencies.
//
// Strategy: hourly EMA(12/48) crossover on BTC/ETH perpetuals with a
// volatility filter. Long/short perps, 1x notional (no leverage), position cap per symbol, hard stop-loss, and a
// daily-loss circuit breaker. Every order carries a client_order_id tag
// containing the entry commit marker so fills are attributable.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const API = process.env.PREDICTED_API || 'https://predicted.gg';
const KEY_FILE = process.env.PREDICTED_KEY_FILE || join(homedir(), '.makefun', 'predicted-perps-key');
const COMMIT_TAG = process.env.COMMIT_TAG || 'dev';
const DRY_RUN = process.env.DRY_RUN === '1';
const STATE_FILE = process.env.STATE_FILE || join(homedir(), '.makefun', 'predicted-perps-state.json');

const SYMBOLS = [
  { symbol: 'BTC-PERP.HYPERLIQUID', hl: 'BTC' },
  { symbol: 'ETH-PERP.HYPERLIQUID', hl: 'ETH' },
];
const MAX_POSITION_PCT = 0.10;   // per symbol, of equity
const STOP_LOSS_PCT = 0.03;      // exit if down 3% from entry
const DAILY_SOFT_HALT_PCT = 0.005; // -0.5pct UTC day: stop new entries, exits continue
const DAILY_HARD_HALT_PCT = 0.01;  // -1pct UTC day: flatten, halt to next UTC day
const DAILY_LOSS_HALT_PCT = DAILY_HARD_HALT_PCT;
const VOL_TARGET = 0.005; // hourly vol target for position sizing
const MAX_TOTAL_EXPOSURE_PCT = 0.15; // combined correlated exposure cap
const CONFIRM_TICKS = 2; // consecutive ticks before opening/flipping
const STOP_COOLDOWN_MS = 8*3600e3; // no re-entry 8h after stop-loss
const FAST = 12, SLOW = 48;      // EMA hours
// Position rotation (approved 2027-01-01): every ROTATION_INTERVAL_MS, if the
// signal still agrees with an existing position, close ROTATION_PCT of equity
// and immediately reopen the same size/direction. Net exposure unchanged;
// keeps order flow regular. Never during breaker/cooldown; capped count.
const ROTATION_PCT = 0.01;                    // ~1% of equity per leg
const ROTATION_INTERVAL_MS = 6*3600e3;        // every 6 hours
const ROTATION_MAX_COUNT = 6;                 // hard cap on rotations
const ROTATION_END_MS = Date.parse('2027-01-02T23:00:00Z'); // before race deadline

function apiKey() {
  if (process.env.PREDICTED_API_KEY) return process.env.PREDICTED_API_KEY;
  return readFileSync(KEY_FILE, 'utf8').trim();
}

async function api(path, opts = {}) {
  const r = await fetch(API + path, {
    ...opts,
    headers: { authorization: 'Bearer ' + apiKey(), 'content-type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { body = { raw: text }; }
  if (!r.ok) throw new Error(`${opts.method || 'GET'} ${path} -> ${r.status} ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}

// Public hourly candles from Hyperliquid (no key needed).
async function candles(coin, hours = SLOW * 3) {
  const end = Date.now();
  const r = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'candleSnapshot', req: { coin, interval: '1h', startTime: end - hours * 3600e3, endTime: end } }),
  });
  if (!r.ok) throw new Error('hyperliquid candles ' + r.status);
  const rows = await r.json();
  return rows.map(c => ({ t: c.t, close: Number(c.c) })).filter(c => c.close > 0);
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

export function signal(closes) {
  if (closes.length < SLOW) return { action: 'hold', reason: 'insufficient history' };
  const fast = ema(closes.slice(-FAST * 3), FAST);
  const slow = ema(closes, SLOW);
  const last = closes[closes.length - 1];
  const rets = closes.slice(-25).map((c, i, a) => i ? Math.log(c / a[i - 1]) : 0).slice(1);
  const vol = Math.sqrt(rets.reduce((s, x) => s + x * x, 0) / rets.length);
  const trend = (fast - slow) / slow;
  if (vol > 0.02) return { action: 'flat', reason: `vol ${(vol * 100).toFixed(2)}%/h too high`, fast, slow, last, vol };
  if (trend > 0.001) return { action: 'long', reason: `EMA trend +${(trend * 100).toFixed(2)}%`, fast, slow, last, vol };
  if (trend < -0.001) return { action: 'short', reason: `EMA trend ${(trend * 100).toFixed(2)}%`, fast, slow, last, vol };
  return { action: 'hold', reason: 'trend inside deadband', fast, slow, last, vol };
}

function loadState() {
  if (existsSync(STATE_FILE)) { try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { /* fresh */ } }
  return { day: null, dayStartEquity: null, entries: {}, confirm: {}, cooldownUntil: {}, rotation: { lastAt: 0, count: 0, lastSymbol: null } };
}
function saveState(s) { writeFileSync(STATE_FILE, JSON.stringify(s, null, 1), { mode: 0o600 }); }

let orderSeq = 0;
function clientOrderId() {
  // make.fun tagged-fill marker: mf1.<commit8>.<n> exactly; n is a
  // millisecond timestamp plus a per-process sequence, unique across ticks.
  const commit8 = String(COMMIT_TAG).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'dev';
  return `mf1.${commit8}.${Date.now()}${String(orderSeq++).padStart(3, '0')}`;
}

async function placeOrder(symbol, side, notional, effect) {
  const body = {
    client_order_id: clientOrderId(),
    symbol, asset_class: 'crypto', side, type: 'market', time_in_force: 'day',
    notional: notional.toFixed(2), position_effect: effect,
  };
  if (DRY_RUN) { console.log('[dry-run] would place', JSON.stringify(body)); return { dry: true, body }; }
  const res = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  console.log('[order]', body.client_order_id, side, symbol, '$' + body.notional,
    '->', res.order?.status, res.order?.id || '');
  return res;
}

export async function tick() {
  const account = await api('/v1/account');
  const domEq = account.domains?.find(d => d.domain === 'crypto_perp');
  if (account.cash == null || !domEq || !Number.isFinite(Number(account.cash)+Number(domEq.net_market_value))) { console.log('[halt] equity unavailable; standing down (no default)'); return {halted:true, reason:'no-equity'}; }
  const equity = Number(account.cash) + Number(domEq.net_market_value);
  const positions = await api('/v1/positions');
  const posBySymbol = {};
  for (const p of positions.positions || positions.items || []) posBySymbol[p.symbol] = p;

  const state = loadState();
  const now = new Date(); const today = now.toISOString().slice(0, 10); // UTC day, aligned with MPPM daily slices
  // Baseline = last tick equity before UTC rollover (closest to UTC midnight),
  // not first-tick equity after the gap; fresh start mid-day falls back to now.
  if (state.day !== today) { state.dayStartEquity = (state.day && Number.isFinite(state.lastEquity)) ? state.lastEquity : equity; state.day = today; state.dayStartAt = now.toISOString(); }
  state.lastEquity = equity; state.lastTickAt = now.toISOString();
  const nextUtcMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  const dayPnlPct = state.dayStartEquity ? (equity - state.dayStartEquity) / state.dayStartEquity : 0;
  console.log(`[tick] equity $${equity.toFixed(2)} dayPnl ${(dayPnlPct * 100).toFixed(2)}% dry=${DRY_RUN}`);

  const hardHalt = dayPnlPct < -DAILY_HARD_HALT_PCT;
  const softHalt = dayPnlPct < -DAILY_SOFT_HALT_PCT;
  if (softHalt) console.log(`[breaker] ${hardHalt?'hard -1%: flatten':'soft -0.5%: no new entries'}; exit management continues`);
  state.confirm ||= {}; state.cooldownUntil ||= {}; state.rotation ||= { lastAt: 0, count: 0, lastSymbol: null };
  let exposurePct = 0;
  for (const q of Object.values(posBySymbol)) exposurePct += Math.abs(Number(q.qty||q.quantity||0))*Number(q.mark_price||q.avg_entry_price||0)/equity;

  for (const { symbol, hl } of SYMBOLS) {
    const closes = (await candles(hl)).map(c => c.close);
    const sig = signal(closes);
    const p = posBySymbol[symbol];
    const qty = Number(p?.qty || p?.quantity || 0);
    const entry = state.entries[symbol];
    console.log(`[${symbol}] price ${sig.last?.toFixed(2)} signal=${sig.action} (${sig.reason}) posQty=${qty}`);

    // Stop-loss first (both directions).
    if (qty !== 0 && entry && ((qty > 0 && sig.last < entry.price * (1 - STOP_LOSS_PCT)) ||
        (qty < 0 && sig.last > entry.price * (1 + STOP_LOSS_PCT)))) {
      console.log(`[${symbol}] stop-loss: entry ${entry.price} now ${sig.last}`);
      await placeOrder(symbol, qty > 0 ? 'sell' : 'buy', Math.abs(qty) * sig.last, 'close');
      exposurePct = Math.max(0, exposurePct - Math.abs(qty) * sig.last / equity);
      delete state.entries[symbol]; state.cooldownUntil[symbol]=Date.now()+STOP_COOLDOWN_MS; state.confirm[symbol]=null;
      continue;
    }
    let want = sig.action === 'long' ? 1 : sig.action === 'short' ? -1 : sig.action === 'flat' ? 0 : null;
    const have = qty > 0 ? 1 : qty < 0 ? -1 : 0;
    if (hardHalt) want = 0;
    // flip/open needs CONFIRM_TICKS consecutive same-direction ticks; exits immediate
    const confirmed = want!==null && want!==0 && (state.confirm[symbol]?.want===want ? ++state.confirm[symbol].n : (state.confirm[symbol]={want,n:1},1)) >= CONFIRM_TICKS;
    if (want===0 || want===null) state.confirm[symbol]=null;
    if (want !== null && want !== have && (want===0 || confirmed)) {
      if (have !== 0) { await placeOrder(symbol, have > 0 ? 'sell' : 'buy', Math.abs(qty) * sig.last, 'close'); exposurePct = Math.max(0, exposurePct - Math.abs(qty) * sig.last / equity); delete state.entries[symbol]; if (hardHalt) { state.cooldownUntil[symbol] = nextUtcMidnight; state.confirm[symbol] = null; } }
      if (want !== 0 && !softHalt && Date.now()>(state.cooldownUntil[symbol]||0)) {
        const volScale = Math.min(1, VOL_TARGET/Math.max(sig.vol||VOL_TARGET,1e-6));
        const notional = equity * Math.min(MAX_POSITION_PCT*volScale, Math.max(0, MAX_TOTAL_EXPOSURE_PCT-exposurePct));
        if (notional >= equity*0.01) {
          await placeOrder(symbol, want > 0 ? 'buy' : 'sell', notional, 'open'); exposurePct += notional/equity;
          state.entries[symbol] = { price: sig.last, at: new Date().toISOString() };
        } else console.log(`[${symbol}] exposure cap/vol sizing: skip open`);
      }
    }
    // Rotation: only when signal agrees with held direction (want===have),
    // no breaker, no cooldown, position at least 2x rotation size so the
    // partial close cannot flip it, interval elapsed, count under cap.
    const posNotional = Math.abs(qty) * (sig.last || 0);
    if (!softHalt && have !== 0 && want === have && entry &&
        Date.now() > (state.cooldownUntil[symbol] || 0) &&
        Date.now() - (state.rotation.lastAt || 0) >= ROTATION_INTERVAL_MS &&
        (state.rotation.count || 0) < ROTATION_MAX_COUNT &&
        Date.now() < ROTATION_END_MS &&
        posNotional >= equity * ROTATION_PCT * 2) {
      const leg = equity * ROTATION_PCT;
      console.log(`[${symbol}] rotation ${(state.rotation.count||0)+1}/${ROTATION_MAX_COUNT}: close $${leg.toFixed(2)} then reopen same direction`);
      await placeOrder(symbol, have > 0 ? 'sell' : 'buy', leg, 'close');
      await placeOrder(symbol, have > 0 ? 'buy' : 'sell', leg, 'open');
      // entry price/stop-loss reference unchanged (conservative)
      state.rotation = { lastAt: Date.now(), count: (state.rotation.count || 0) + 1, lastSymbol: symbol };
    }
  }
  saveState(state);
  return { halted: false };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const loop = process.argv.includes('--loop');
  const run = () => tick().catch(e => console.error('[error]', e.message));
  await run();
  if (loop) setInterval(run, 3600e3); // hourly
}
