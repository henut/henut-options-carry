// Henut Options Carry — live paper-trading bot for predicted-options-all-week-01.
// Strategy: defined-risk premium harvesting with tiny sizing for MPPM(gamma=10).
// - Sell far out-of-the-money Deribit BTC/ETH put spreads (sell ~0.88x spot strike,
//   buy ~0.78x spot strike, 25-50 days to expiry) as two single-leg orders on
//   predicted.gg (combos there are US listed options only; long leg first).
//   Max loss per spread is capped by the strike width; qty 0.05 BTC / 0.5 ETH keeps
//   worst-case loss near 0.5% of equity per spread, at most 4 spreads open.
// - One small US listed option fill (SPY, far-dated, deep in the money call, 1 contract)
//   so the window signs on the NYSE trading-day grid the bounty describes.
// - Exit a spread if its mark doubles the credit received (stop) or in the last day.
// Prices: Deribit public ticker; SPY quote from the venue position mark after entry.
// Env: CT_API_KEY, RACE_COMMIT8, BOT_STATE, ONCE=1.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY, COMMIT8 = process.env.RACE_COMMIT8;
const STATE_PATH = process.env.BOT_STATE || './bot-state.json';
const RACE_END = Date.parse('2027-01-04T21:30:00Z');
if (!KEY || !/^[0-9a-f]{8}$/.test(COMMIT8 || '')) throw new Error('CT_API_KEY and RACE_COMMIT8 required');

let state = { n: 0, spreads: [], spyDone: false, lastTick: 0 };
if (existsSync(STATE_PATH)) { try { state = { ...state, ...JSON.parse(readFileSync(STATE_PATH, 'utf8')) }; } catch {} }
const save = () => writeFileSync(STATE_PATH, JSON.stringify(state));
const log = (...a) => console.log(new Date().toISOString(), ...a);

async function api(path, init = {}) {
  for (let i = 0; i < 4; i++) {
    try {
      const res = await fetch(API + path, { ...init, signal: AbortSignal.timeout(30000),
        headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${KEY}` } });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
      return JSON.parse(text);
    } catch (e) { if (i === 3) throw e; await new Promise(r => setTimeout(r, 2000 * (i + 1))); }
  }
}
async function pub(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20000), headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}`);
  return res.json();
}
function nextId() { state.n += 1; save(); return `mf1.${COMMIT8}.${state.n}`; }

// Deribit instrument BTC-29JAN27-44000-P maps to predicted.gg BTC_USDC-29JAN27-44000-P.
async function pickSpread(currency, qty) {
  const idx = await pub(`https://www.deribit.com/api/v2/public/get_index_price?index_name=${currency.toLowerCase()}_usd`);
  const spot = Number(idx.result?.index_price);
  const doc = await pub(`https://www.deribit.com/api/v2/public/get_instruments?currency=${currency}&kind=option&expired=false`);
  const now = Date.now();
  const puts = (doc.result || []).filter(i => i.option_type === 'put'
    && i.expiration_timestamp > now + 25 * 86400e3 && i.expiration_timestamp < now + 50 * 86400e3);
  const expiries = [...new Set(puts.map(i => i.expiration_timestamp))].sort((a, b) => a - b);
  for (const exp of expiries) {
    const chain = puts.filter(i => i.expiration_timestamp === exp).sort((a, b) => a.strike - b.strike);
    const shortLeg = chain.reduce((best, i) => Math.abs(i.strike - spot * 0.88) < Math.abs(best.strike - spot * 0.88) ? i : best, chain[0]);
    const longLeg = chain.reduce((best, i) => Math.abs(i.strike - spot * 0.78) < Math.abs(best.strike - spot * 0.78) ? i : best, chain[0]);
    if (!shortLeg || !longLeg || longLeg.strike >= shortLeg.strike) continue;
    const toSymbol = (name) => name.replace(`${currency}-`, `${currency}_USDC-`);
    return { spot, qty, short: toSymbol(shortLeg.instrument_name), long: toSymbol(longLeg.instrument_name),
             shortStrike: shortLeg.strike, longStrike: longLeg.strike, expiry: exp };
  }
  return null;
}
async function deribitMid(symbol) {
  const name = symbol.replace('_USDC-', '-');
  const doc = await pub(`https://www.deribit.com/api/v2/public/ticker?instrument_name=${encodeURIComponent(name)}`);
  const r = doc.result || {};
  const bid = Number(r.best_bid_price), ask = Number(r.best_ask_price), mark = Number(r.mark_price);
  if (bid > 0 && ask > 0) return (bid + ask) / 2;
  return mark > 0 ? mark : null;
}
async function leg(symbol, side, qty) {
  const body = { client_order_id: nextId(), symbol, asset_class: 'option', side,
    type: 'market', qty: String(qty), time_in_force: 'gtc' };
  const r = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  log('leg', body.client_order_id, side, symbol, 'qty', qty, 'filled', r.order?.filled_qty ?? '?', r.order?.status ?? '');
  return r;
}
// Two single-leg orders (predicted.gg combos are US listed only). Buy the long
// (protective) leg first so the position is never naked short between legs.
async function combo(legs, qty) {
  const ordered = [...legs].sort((a, b) => (a.side === 'buy' ? 0 : 1) - (b.side === 'buy' ? 0 : 1));
  let last = null;
  for (const l of ordered) last = await leg(l.symbol, l.side, qty);
  return last;
}
async function tick() {
  const [account, posList] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity ?? account.cash ?? 0);
  const positions = new Map((posList.items ?? []).filter(p => Number(p.qty) !== 0).map(p => [p.symbol, p]));
  const lastDay = Date.now() > RACE_END - 86400e3;

  // Stop / flatten spreads.
  for (const sp of [...state.spreads]) {
    const shortMid = await deribitMid(sp.short).catch(() => null);
    const longMid = await deribitMid(sp.long).catch(() => null);
    if (shortMid == null || longMid == null) continue;
    const mark = shortMid - longMid; // what closing costs now, per coin
    if (lastDay || (sp.credit > 0 && mark > sp.credit * 2)) {
      try {
        await combo([{ symbol: sp.short, side: 'buy' }, { symbol: sp.long, side: 'sell' }], sp.qty);
        state.spreads = state.spreads.filter(s => s !== sp); save();
      } catch (e) { log('spread exit failed', sp.short, e.message); }
    }
  }
  // Open spreads: 2 BTC + 2 ETH across expiries, staggered one per tick.
  if (!lastDay && state.spreads.length < 4) {
    const plan = [['BTC', 0.05], ['ETH', 0.5], ['BTC', 0.05], ['ETH', 0.5]][state.spreads.length];
    const sp = await pickSpread(plan[0], plan[1]).catch(e => { log('pick failed', e.message); return null; });
    if (sp && !state.spreads.some(s => s.short === sp.short)) {
      const shortMid = await deribitMid(sp.short).catch(() => null);
      const longMid = await deribitMid(sp.long).catch(() => null);
      const credit = (shortMid ?? 0) - (longMid ?? 0);
      if (credit > 0) {
        try {
          const r = await combo([{ symbol: sp.short, side: 'sell' }, { symbol: sp.long, side: 'buy' }], sp.qty);
          if (['accepted', 'filled', 'partially_filled'].includes(r.order?.status)) { state.spreads.push({ ...sp, credit, at: Date.now() }); save(); }
        } catch (e) { log('spread entry failed', sp.short, e.message); }
      }
    }
  }
  // One US listed option fill so the window signs on the NYSE grid: far-dated SPY call, 1 contract.
  if (!state.spyDone && !lastDay) {
    try {
      const page = await api('/v1/instruments?asset_class=option&underlying=SPY&limit=500');
      const calls = (page.items || []).filter(i => i.option_type === 'call' && i.tradable && !i.close_only
        && Date.parse(i.expiration) > Date.now() + 60 * 86400e3).sort((a, b) => Number(a.strike) - Number(b.strike));
      const pick = calls[0];
      if (pick) {
        const body = { client_order_id: nextId(), symbol: pick.symbol, asset_class: 'option', side: 'buy',
          type: 'market', qty: '1', time_in_force: 'gtc' };
        const r = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
        log('spy order', body.client_order_id, pick.symbol, 'filled', r.order?.filled_qty ?? '?', r.order?.status ?? '');
        if (['accepted', 'filled', 'partially_filled'].includes(r.order?.status)) { state.spyDone = true; save(); }
      }
    } catch (e) { log('spy entry failed (market may be closed)', e.message); }
  }
  state.lastTick = Date.now(); save();
  log('tick equity', equity.toFixed(2), 'spreads', state.spreads.length, 'positions', [...positions.keys()].join(' ') || 'flat');
}
if (process.env.ONCE === '1') { await tick(); }
else { for (;;) { try { await tick(); } catch (e) { log('tick failed', e.message); } await new Promise(r => setTimeout(r, 600000)); } }
