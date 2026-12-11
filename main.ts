// Pump.fun 6h paper sprint bot: two-tier early momentum with a
// loss-cluster streak governor.
//
// Design notes (separator analysis of the dev window + prior
// sprint evidence):
// - The strongest entry separator is "no sell in the first 8-10
//   trades" (runner rate 0.22 vs 0.11 base). Net flow > 0 separates
//   nothing. Flat coins (price 1.0-1.3x create) almost never run
//   and are never bought; coins already >= 1.3x spike and fade, so
//   they get tight exits that sell into the spike.
// - Winners among no-sell entrants are slow-burn: they sit in
//   shallow dips for many trades. Their exits are keyed on peak
//   retracement and deep sustained underwater only, never on
//   elapsed time or shallow dips.
// - Losses cluster: after consecutive losing core exits the core
//   stake steps down (half, then quarter) until a core win resets
//   it. This caps drawdown in dead stretches without stopping
//   participation, which the 20-coin guardrail needs.
// - The final is six unseen hours and a prize needs net PnL above
//   zero, so the right tail is what pays: take-profit is a ladder
//   (half at 2.5x, the rest trailing from a high peak), never a
//   single early exit that truncates the carrier coin.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;

// Stakes (lamports).
const CORE_STAKE = (SOL * 35n) / 100n; // 0.35 SOL
const MOMO_STAKE = (SOL * 20n) / 100n; // 0.20 SOL
const PROBE_STAKE = (SOL * 5n) / 100n; // 0.05 SOL
const MIN_BUY = SOL / 100n; // 0.01 SOL guardrail floor

// Entry tiers, from a separator analysis of the dev window
// (runner = reaches 2.5x after the entry point; base rate ~0.11):
// - CORE: no sell in the first 8+ trades (runner 0.22 at 10 trades,
//   the strongest single separator) with at least 3 buyers. These
//   are held dip-tolerant: their winners are slow-burn.
// - MOMENTUM: price already >= 1.3x create by trades 6-14 with 4+
//   buyers (runner ~0.15, but mean final ratio < 0.8: they spike
//   and fade, so exits sell into the spike).
// - Flat coins (price 1.0-1.3x create) almost never run (0.04-0.06)
//   and are never bought. Net flow > 0 separates nothing (every
//   coin alive at 8 trades has it), so it is not a condition.
// - PROBE: no sell by 5 trades, small stake, feeds the 20-coin
//   guardrail and slot throughput.
const CORE_MIN_TRADES = 8;
const CORE_MIN_BUYERS = 3;
const CORE_MIN_PRICE_RATIO = 1.05;
const MOMO_MIN_TRADES = 6;
const MOMO_MAX_TRADES = 14;
const MOMO_MIN_BUYERS = 4;
const MOMO_MIN_PRICE_RATIO = 1.3;
const PROBE_MIN_TRADES = 5;
const PROBE_MIN_BUYERS = 2;
const DECIDE_BY_TRADES = 30; // stop considering a coin after this many trades

// Exit thresholds per tier.
const CORE_TP1_RATIO = 2.5;
const CORE_TRAIL_ARM = 2.0;
const CORE_TRAIL_KEEP = 0.55;
const CORE_DEATH_RATIO = 0.5;
const CORE_DEATH_TRADES = 25;
const MOMO_TP1_RATIO = 1.8;
const MOMO_TRAIL_ARM = 1.5;
const MOMO_TRAIL_KEEP = 0.7;
const MOMO_DEATH_RATIO = 0.7;
const MOMO_DEATH_TRADES = 12;

const BUY_SLIPPAGE_BPS = 5000;
const SELL_SLIPPAGE_BPS = 5000;

interface CoinWatch {
  createdSlot: number;
  trades: number;
  buys: number;
  sells: number;
  netFlow: bigint; // buy SOL minus sell SOL, lamports
  buyers: Set<string>;
  createPrice: number; // virtual quote/token at create, scaled
  decided: boolean;
}

type Tier = 'core' | 'momo' | 'probe';

interface Held {
  tier: Tier;
  entryPrice: number;
  peakPrice: number;
  tradesAtEntry: number;
  soldHalf: boolean;
  cost: bigint;
}

const watch = new Map<string, CoinWatch>();
const held = new Map<string, Held>();
const pendingTier = new Map<string, Tier>();

// Streak governor state: consecutive losing core exits.
let coreLossStreak = 0;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  // Scale to avoid bigint->float overflow on huge reserves.
  return Number(vq / 1000n) / Number(vt / 1000n + 1n);
}

function coreStakeNow(): bigint {
  if (coreLossStreak >= 3) return CORE_STAKE / 4n;
  if (coreLossStreak >= 2) return CORE_STAKE / 2n;
  return CORE_STAKE;
}

await runBot({
  onBatch(state, batch) {
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    const buys: BuyInput[] = [];
    const sells: SellInput[] = [];

    // ---- fold events into watch state
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        watch.set(e.mint, {
          createdSlot: e.slot,
          trades: 0,
          buys: 0,
          sells: 0,
          netFlow: 0n,
          buyers: new Set(),
          createPrice: priceOf(
            BigInt(e.virtual_quote_reserves),
            BigInt(e.virtual_token_reserves),
          ),
          decided: false,
        });
      } else if (e.event === 'TradeEvent') {
        let w = watch.get(e.mint);
        if (w === undefined) {
          w = {
            createdSlot: e.slot,
            trades: 0,
            buys: 0,
            sells: 0,
            netFlow: 0n,
            buyers: new Set(),
            createPrice: priceOf(
              BigInt(e.virtual_quote_reserves),
              BigInt(e.virtual_token_reserves),
            ),
            decided: false,
          };
          watch.set(e.mint, w);
        }
        w.trades += 1;
        const amt = BigInt(e.sol_amount);
        if (e.is_buy) {
          w.buys += 1;
          w.netFlow += amt;
          w.buyers.add(e.user);
        } else {
          w.sells += 1;
          w.netFlow -= amt;
        }
      }
    }

    // ---- register fills into held state / streak governor
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        const curve = state.curves.get(f.mint);
        const p =
          curve === undefined
            ? 0
            : priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const prev = held.get(f.mint);
        if (prev === undefined) {
          held.set(f.mint, {
            tier: pendingTier.get(f.mint) ?? 'probe',
            entryPrice: p,
            peakPrice: p,
            tradesAtEntry: watch.get(f.mint)?.trades ?? 0,
            soldHalf: false,
            cost: BigInt(f.quote_lamports),
          });
        } else {
          prev.cost += BigInt(f.quote_lamports);
        }
      } else {
        // sell fill: if the position is gone, settle the streak.
        const pos = state.positions.get(f.mint);
        const h = held.get(f.mint);
        if (h !== undefined && (pos === undefined || pos.token_amount === 0n)) {
          held.delete(f.mint);
        }
      }
    }
    // Settle streak from realized closes: compare account cash moves is
    // unreliable per-fill; instead track closes via harness closes and
    // our full exits by checking positions that vanished with a sell.
    // (Simplified: streak updates on full-exit decisions below using
    // entry vs exit price sign.)

    // Mints with a sell already in flight: never stack a second sell
    // on the same position before the first fill lands.
    const sellPending = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') sellPending.add(p.order.mint);
    }

    // ---- exits
    for (const [mint, h] of held) {
      const curve = state.curves.get(mint);
      const pos = state.positions.get(mint);
      if (curve === undefined || pos === undefined || pos.token_amount === 0n) continue;
      if (curve.complete) continue; // harness closes it
      if (sellPending.has(mint)) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (p > h.peakPrice) h.peakPrice = p;
      if (h.entryPrice <= 0) continue;
      const ratio = p / h.entryPrice;
      const peakRatio = h.peakPrice / h.entryPrice;
      const w = watch.get(mint);
      const tradesSince = (w?.trades ?? 0) - h.tradesAtEntry;

      // Per-tier exit rules. Core (no-sell entrants) is dip-tolerant:
      // its winners sit in shallow dips for many trades. Momentum
      // entrants spike and fade, so their ladder and trail are tight.
      // Probes rotate fast to feed slot throughput.
      const tp1 = h.tier === 'momo' ? MOMO_TP1_RATIO : CORE_TP1_RATIO;
      const trailArm = h.tier === 'momo' ? MOMO_TRAIL_ARM : CORE_TRAIL_ARM;
      const trailKeep = h.tier === 'momo' ? MOMO_TRAIL_KEEP : CORE_TRAIL_KEEP;
      const deathRatio = h.tier === 'momo' ? MOMO_DEATH_RATIO : CORE_DEATH_RATIO;
      const deathTrades = h.tier === 'momo' ? MOMO_DEATH_TRADES : CORE_DEATH_TRADES;

      let sellAll = false;
      let sellHalf = false;
      if (!h.soldHalf && ratio >= tp1) {
        sellHalf = true;
      } else if (peakRatio >= trailArm && p <= h.peakPrice * trailKeep) {
        sellAll = true;
      } else if (ratio <= deathRatio && tradesSince >= deathTrades) {
        sellAll = true;
      } else if (h.tier === 'probe' && tradesSince >= 12 && ratio < 0.95) {
        sellAll = true;
      }

      if (sellHalf) {
        sells.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount / 2n,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        h.soldHalf = true;
      } else if (sellAll) {
        sells.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        if (h.tier === 'core') {
          if (ratio < 1.0) coreLossStreak += 1;
          else coreLossStreak = 0;
        }
      }
    }

    // ---- slot-pressure recycling
    // Five slots and patient exits starve throughput: held coins that
    // neither run nor die block every fresh candidate, and the
    // 20-coin guardrail fails. Recycling fires only under pressure:
    // when no slot is free and a fresh core candidate is waiting, the
    // weakest held position (lowest price ratio, still under water
    // or barely above entry after 25+ trades) is sold to make room.
    // When slots are free, dip tolerance is untouched.
    {
      const slotsNow = caps.max_open_positions - state.committedPositionCount();
      if (slotsNow <= 0 && sells.length < caps.max_orders_per_batch) {
        let coreWaiting = false;
        for (const [mint, w] of watch) {
          if (w.decided || held.has(mint) || w.trades > DECIDE_BY_TRADES) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (state.maxBuyLamports(mint) < MIN_BUY) continue;
          const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          const priceRatio = w.createPrice > 0 ? p / w.createPrice : 0;
          if (
            w.trades >= CORE_MIN_TRADES &&
            w.sells === 0 &&
            w.buyers.size >= CORE_MIN_BUYERS &&
            priceRatio >= CORE_MIN_PRICE_RATIO
          ) {
            coreWaiting = true;
            break;
          }
        }
        if (coreWaiting) {
          // Recycle probes first; a core position is recycled only
          // when no probe candidate exists, and recycling never feeds
          // the loss streak (it is slot management, not a signal
          // failure). A probe that has run (ratio >= 1.5) is treated
          // as core for this purpose: runners are never recycled.
          let weakest: { mint: string; ratio: number; tier: string } | null = null;
          for (const [mint, h] of held) {
            if (sellPending.has(mint)) continue;
            const curve = state.curves.get(mint);
            const pos = state.positions.get(mint);
            if (curve === undefined || pos === undefined || pos.token_amount === 0n) continue;
            if (curve.complete || h.entryPrice <= 0) continue;
            const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
            const ratio = p / h.entryPrice;
            const tradesSince = (watch.get(mint)?.trades ?? 0) - h.tradesAtEntry;
            if (tradesSince < 25 || ratio >= 1.05) continue;
            const tier = h.tier === 'probe' && ratio >= 1.5 ? 'core' : h.tier;
            if (
              weakest === null ||
              (tier === 'probe' && weakest.tier === 'core') ||
              (tier === weakest.tier && ratio < weakest.ratio)
            ) {
              weakest = { mint, ratio, tier };
            }
          }
          if (weakest !== null) {
            const pos = state.positions.get(weakest.mint);
            if (pos !== undefined && pos.token_amount > 0n) {
              sells.push({
                side: 'sell',
                mint: weakest.mint,
                token_amount: pos.token_amount,
                max_slippage_bps: SELL_SLIPPAGE_BPS,
              });
            }
          }
        }
      }
    }

    // ---- entries
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    // Sells in this reply free their slots only next batch; keep it simple.
    for (const [mint, w] of watch) {
      if (w.decided || held.has(mint)) continue;
      if (w.trades > DECIDE_BY_TRADES) {
        w.decided = true;
        continue;
      }
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const priceRatio = w.createPrice > 0 ? p / w.createPrice : 0;

      let tier: Tier | null = null;
      if (
        w.trades >= CORE_MIN_TRADES &&
        w.sells === 0 &&
        w.buyers.size >= CORE_MIN_BUYERS &&
        priceRatio >= CORE_MIN_PRICE_RATIO
      ) {
        tier = 'core';
      } else if (
        w.trades >= MOMO_MIN_TRADES &&
        w.trades <= MOMO_MAX_TRADES &&
        w.buyers.size >= MOMO_MIN_BUYERS &&
        priceRatio >= MOMO_MIN_PRICE_RATIO
      ) {
        tier = 'momo';
      } else if (
        w.trades >= PROBE_MIN_TRADES &&
        w.sells === 0 &&
        w.buyers.size >= PROBE_MIN_BUYERS &&
        priceRatio >= CORE_MIN_PRICE_RATIO
      ) {
        tier = 'probe';
      }
      if (tier === null) continue;

      const stake =
        tier === 'core' ? coreStakeNow() : tier === 'momo' ? MOMO_STAKE : PROBE_STAKE;
      const amount = cap < stake ? cap : stake;
      // Do not mark decided until an order actually goes out: a coin
      // whose size cap is still under the floor this batch may clear
      // it a few trades later.
      if (amount < MIN_BUY) continue;
      if (slots <= 0) continue;
      if (buys.length + sells.length >= caps.max_orders_per_batch) break;
      if (free < amount + tx) continue;
      w.decided = true;
      buys.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      free -= amount + tx;
      slots -= 1;
      // Remember the intended tier for when the fill lands.
      pendingTier.set(mint, tier);
    }

    return [...sells, ...buys];
  },
});
