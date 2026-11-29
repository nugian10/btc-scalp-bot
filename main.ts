// btc-scalp-bot: three-sleeve long-only trend scalper for cbBTC (CBBTC/USDC, 1m bars).
//
// Idea: one asset, no shorts, no leverage, so the only edge is riding the moves that are
// bigger than the ~26 bps a full-size round trip costs (4 bps fee + 2 bps slippage + ~7 bps
// impact each way). The bot therefore splits its capital into three sleeves that trade at
// different speeds, all in exact integer (bigint) arithmetic, deterministic, no clock, no
// network, no randomness:
//
//   - CORE (60% of starting capital): slow trend. Buys when the close is above its 240-bar
//     moving average by more than 0.2%, sells when it falls below the average by more than
//     0.2%. The band is hysteresis: it keeps the core out of sideways chop and in the big
//     multi-hour drifts, which is where the dev window's profit lives.
//   - SLOW sleeve ($125 tranches, up to 4): 10-bar momentum. Adds a tranche when the close
//     is > 0.20% above the close 10 bars ago, sheds one tranche when it is > 0.20% below.
//     Tranches let it scale into a developing move instead of betting everything on one bar.
//   - FAST sleeve ($125 tranches, up to 1): 5-bar momentum with a trend-agreement filter.
//     Adds a tranche when the close is > 0.15% above the close 5 bars ago AND above the
//     close 10 bars ago; sheds one when it is > 0.15% below the close 5 bars ago. This is
//     the sleeve that keeps the bot trading in ordinary hours, so it can clear the 20-trade
//     guardrail on a 4-hour race window.
//
// Why $125 tranches: a sell must be worth at least the $100 minimum notional unless it
// empties the whole position. A $100 tranche is worth under $100 the moment price dips
// after its fee, so its sells get rejected and the position gets stuck. $125 (min notional
// x 5/4, derived from hello) stays sellable unless price falls ~20%.
//
// Fill accounting: every order carries a client id naming its sleeve (core/slow/fast).
// Bucket quantities are rebuilt from the fills each batch reports, so a rejected order
// never corrupts the books, and the total is reconciled against the account position.
// Orders are decided on a bar and fill at the next bar's open; max slippage 300 bps is
// wide enough for 1-minute cbBTC bars while still bounding a bad open.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const CORE_BARS = 240; // bars in the core trend average
const CORE_BAND_BPS = 20; // 0.20% hysteresis band around the average
const SLOW_BARS = 10; // slow sleeve momentum lookback
const SLOW_BPS = 20; // 0.20% entry/exit threshold
const FAST_BARS = 5; // fast sleeve momentum lookback
const FAST_BPS = 15; // 0.15% entry/exit threshold
const MAX_SLIPPAGE_BPS = 300;
const CORE_FRACTION_NUM = 3n; // core size = 3/5 of starting capital
const CORE_FRACTION_DEN = 5n;
const TRANCHE_NUM = 5n; // tranche size = min notional x 5/4
const TRANCHE_DEN = 4n;
const SLOW_MAX_TRANCHES = 4;
const FAST_MAX_TRANCHES = 1;

/** Closes so far, oldest first, as raw price units (price_scale from hello). */
const closes: bigint[] = [];
/** Running sum of the last CORE_BARS closes (for the core average). */
let coreSum = 0n;
/** Quantity (raw units) held per sleeve, rebuilt from fills. */
const held: Record<'core' | 'slow' | 'fast', bigint> = { core: 0n, slow: 0n, fast: 0n };
/** Tranches currently open per sleeve, counted from fills (never from orders sent, so a
 *  rejected buy cannot corrupt the count). */
const tranches: Record<'slow' | 'fast', number> = { slow: 0, fast: 0 };
/** Buy orders sent but not yet answered by a fill, per sleeve (a fill answers one bar later). */
const pending: Record<'slow' | 'fast', number> = { slow: 0, fast: 0 };
/** client_id -> sleeve, for fill reconciliation. */
const orderSleeve = new Map<string, 'core' | 'slow' | 'fast'>();
let orderSeq = 1;

function nextId(sleeve: string): string {
  return `${sleeve}${orderSeq++}`;
}

function trancheUnits(state: BarsState): bigint {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  return (minNotional * TRANCHE_NUM) / TRANCHE_DEN;
}

function coreUnits(state: BarsState): bigint {
  return (BigInt(state.hello.capital.quote_units) * CORE_FRACTION_NUM) / CORE_FRACTION_DEN;
}

/** Rebuild sleeve holdings from this batch's fills, then reconcile to the account. */
function applyFills(state: BarsState, batch: Batch): void {
  for (const fill of batch.fills) {
    const sleeve = orderSleeve.get(fill.client_id);
    if (sleeve === undefined) continue;
    if (fill.status === 'filled') {
      const qty = BigInt(fill.qty);
      if (fill.side === 'buy') {
        held[sleeve] += qty;
        if (sleeve === 'slow' || sleeve === 'fast') {
          tranches[sleeve] += 1;
          pending[sleeve] -= 1;
        }
      } else {
        held[sleeve] -= qty;
        if (sleeve === 'slow' || sleeve === 'fast') tranches[sleeve] -= 1;
      }
    } else if (fill.side === 'buy' && (sleeve === 'slow' || sleeve === 'fast')) {
      pending[sleeve] -= 1; // rejected buy: the tranche never opened
    }
  }
  const total = state.positions.get(SYMBOL)?.qty ?? 0n;
  const tracked = held.core + held.slow + held.fast;
  const drift = total - tracked;
  if (drift !== 0n) {
    // Rounding dust lands in the slow sleeve (or core if the slow sleeve is empty).
    if (held.slow > 0n || held.core === 0n) held.slow += drift;
    else held.core += drift;
    if (held.slow < 0n) held.slow = 0n;
    if (held.core < 0n) held.core = 0n;
  }
}

await runBars({
  onBatch(state, batch) {
    const close = state.close(SYMBOL);
    if (close !== null) {
      closes.push(close);
      coreSum += close;
      if (closes.length > CORE_BARS) coreSum -= closes[closes.length - CORE_BARS - 1];
    }
    applyFills(state, batch);
    if (state.warmingUp || close === null) return [];
    const n = closes.length;
    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const tranche = trancheUnits(state);
    const totalQty = state.positions.get(SYMBOL)?.qty ?? 0n;
    // Cash left for this reply: buys in one reply share it (a sell's proceeds never fund
    // a buy of the same reply), so track it locally instead of re-reading state.cash.
    let cashLeft = state.cash;

    const tryBuy = (sleeve: 'core' | 'slow' | 'fast', notional: bigint): boolean => {
      const spend = notional < cashLeft ? notional : cashLeft;
      if (spend < minNotional) return false;
      cashLeft -= spend;
      const id = nextId(sleeve);
      orderSleeve.set(id, sleeve);
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      if (sleeve === 'slow' || sleeve === 'fast') pending[sleeve] += 1;
      return true;
    };
    // Sell one tranche of a sleeve. Skips (holds) when the tranche is worth less than the
    // minimum notional and is not the whole position, so the order cannot be rejected.
    const trySellTranche = (sleeve: 'slow' | 'fast'): boolean => {
      const count = tranches[sleeve];
      if (count <= 0 || held[sleeve] <= 0n) return false;
      const qty = held[sleeve] / BigInt(count);
      if (qty <= 0n) return false;
      const value = state.value(SYMBOL, qty);
      if (value < minNotional && qty < totalQty) return false;
      const id = nextId(sleeve);
      orderSleeve.set(id, sleeve);
      orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      return true;
    };

    // CORE: above the 240-bar average + band -> in; below it - band -> out.
    if (n >= CORE_BARS) {
      const above = close * BigInt(CORE_BARS * 10000) > coreSum * BigInt(10000 + CORE_BAND_BPS);
      const below = close * BigInt(CORE_BARS * 10000) < coreSum * BigInt(10000 - CORE_BAND_BPS);
      if (held.core === 0n && above) {
        tryBuy('core', coreUnits(state));
      } else if (held.core > 0n && below) {
        const qty = held.core;
        const value = state.value(SYMBOL, qty);
        if (value >= minNotional || qty >= totalQty) {
          const id = nextId('core');
          orderSleeve.set(id, 'core');
          orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        }
      }
    }

    // SLOW sleeve: 10-bar momentum, one tranche per bar at most.
    if (n > SLOW_BARS) {
      const then = closes[n - 1 - SLOW_BARS];
      const up = close * 10000n > then * BigInt(10000 + SLOW_BPS);
      const down = close * 10000n < then * BigInt(10000 - SLOW_BPS);
      if (up && tranches.slow + pending.slow < SLOW_MAX_TRANCHES && cashLeft >= tranche) {
        tryBuy('slow', tranche);
      } else if (down && tranches.slow > 0) {
        trySellTranche('slow');
      }
    }

    // FAST sleeve: 5-bar momentum, only with the 10-bar trend agreeing.
    if (n > SLOW_BARS) {
      const then5 = closes[n - 1 - FAST_BARS];
      const then10 = closes[n - 1 - SLOW_BARS];
      const up = close * 10000n > then5 * BigInt(10000 + FAST_BPS) && close > then10;
      const down = close * 10000n < then5 * BigInt(10000 - FAST_BPS);
      if (up && tranches.fast + pending.fast < FAST_MAX_TRANCHES && cashLeft >= tranche) {
        tryBuy('fast', tranche);
      } else if (down && tranches.fast > 0) {
        trySellTranche('fast');
      }
    }

    return orders;
  },
});
