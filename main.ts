// Pump.fun 6h paper sprint bot: two-tier early momentum with a
// loss-cluster streak governor.
//
// Design notes (from prior sprint evidence, re-derived here):
// - Winners in this tape are slow-burn: a coin that eventually runs
//   often sits flat or underwater for many trades first. Any exit
//   keyed on elapsed time or on a shallow dip taxes exactly those
//   winners, so exits here are keyed on peak retracement and on
//   deep, sustained flow death only.
// - Entry quality separates by flow persistence: a coin whose
//   cumulative net SOL flow is still positive after its first
//   handful of trades, with several distinct buyers, behaves very
//   differently from one carried by a single wallet. Strong
//   signatures get a full stake; weak-but-alive signatures get a
//   quarter stake (enough to clear the 0.01 SOL round-trip
//   guardrail, small enough that fees cannot dominate).
// - The per-reply size cap (1% of real reserve) binds every early
//   buy to a few hundredths of a SOL, so a single buy cannot size
//   into a winner. The cap is per reply, not per position: as the
//   reserve grows, later replies may buy again. Core positions
//   therefore pyramid: while price holds >= 1.3x entry and flow
//   since entry stays positive, add another tranche (up to three
//   adds, 0.9 SOL total cost). The prize is paid in the right
//   tail, and pyramiding is how a capped entry reaches it.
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
// Initial core stake is deliberately small: most core entries are
// not carriers, and their drag must stay tiny. Size comes from
// pyramiding tranches on confirmed winners, not from the first buy.
const CORE_STAKE = (SOL * 10n) / 100n; // 0.10 SOL
const ADD_STAKE = (SOL * 15n) / 100n; // 0.15 SOL per tranche
const PROBE_STAKE = (SOL * 2n) / 100n; // 0.02 SOL scout stake
const MIN_BUY = SOL / 100n; // 0.01 SOL guardrail floor

// Entry signature thresholds.
const CORE_MIN_TRADES = 6;
const CORE_MIN_BUYERS = 3;
const CORE_MIN_BUY_SHARE = 0.6;
const CORE_MIN_PRICE_RATIO = 1.05;
const PROBE_MIN_TRADES = 3;
const PROBE_MIN_BUYERS = 2;
const PROBE_MAX_SEQ_AGE = 1400; // batches a scout may sit without running
const DECIDE_BY_TRADES = 80; // stop considering a coin after this many trades

// Exit thresholds.
const TP1_RATIO = 2.5; // sell half
const TRAIL_ARM_RATIO = 2.0; // trail arms once peak >= 2x entry
const TRAIL_KEEP = 0.55; // sell all at 55% of peak once armed
const DEATH_PRICE_RATIO = 0.5; // flow-death needs price under half of entry
const DEATH_MIN_TRADES = 15; // ... and at least this many trades since entry

const BUY_SLIPPAGE_BPS = 5000;
const SELL_SLIPPAGE_BPS = 5000;

// Pyramiding: add tranches to a core position that is confirming.
// The add bar is deliberately high (1.45x plus real flow since
// entry): a coin that merely spiked to 1.3x and faded must not
// collect tranches on the way down.
const ADD_MIN_RATIO = 1.35; // price vs entry
const ADD_MIN_FLOW = (SOL * 50n) / 100n; // net SOL flow since entry
const ADD_MAX_COUNT = 5;
const ADD_MAX_COST = (SOL * 50n) / 100n; // 0.5 SOL total cost cap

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

interface Held {
  tier: 'core' | 'probe';
  entryPrice: number;
  peakPrice: number;
  tradesAtEntry: number;
  soldHalf: boolean;
  cost: bigint;
  adds: number;
  flowAtEntry: bigint;
  seqAtEntry: number;
}

const watch = new Map<string, CoinWatch>();
const held = new Map<string, Held>();
const pendingTier = new Map<string, 'core' | 'probe'>();

// Streak governor state: consecutive losing core exits.
let coreLossStreak = 0;

// Distinct coins with a filled buy: the guardrail needs 20 coins
// with a round trip of at least 0.01 SOL, so scout pacing watches
// this count and loosens late if the pace is short.
const tradedCoins = new Set<string>();

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  // Scale to avoid bigint->float overflow on huge reserves.
  return Number(vq / 1000n) / Number(vt / 1000n + 1n);
}

function coreStakeNow(): bigint {
  // Losses cluster in dead stretches: step down after the first
  // losing core exit, not the second. The governor's job is to
  // keep carrier-less windows cheap; winners re-size through
  // pyramiding tranches regardless of the initial stake.
  if (coreLossStreak >= 2) return CORE_STAKE / 4n;
  if (coreLossStreak >= 1) return CORE_STAKE / 2n;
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
        tradedCoins.add(f.mint);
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
            adds: 0,
            flowAtEntry: watch.get(f.mint)?.netFlow ?? 0n,
            seqAtEntry: state.seq,
          });
        } else {
          prev.cost += BigInt(f.quote_lamports);
          prev.adds += 1;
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
    const buyPending = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') buyPending.add(p.order.mint);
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

      let sellAll = false;
      let sellHalf = false;
      if (!h.soldHalf && ratio >= TP1_RATIO) {
        sellHalf = true;
      } else if (peakRatio >= TRAIL_ARM_RATIO && p <= h.peakPrice * TRAIL_KEEP) {
        sellAll = true;
      } else if (ratio <= 0.55 && tradesSince >= 20) {
        // Deep sustained underwater is death. Slow-burn winners dip
        // shallowly; a coin under 0.55x for 20 trades is not one.
        sellAll = true;
      } else if (
        h.tier === 'probe' &&
        ratio < 1.2 &&
        (tradesSince >= 8 || state.seq - h.seqAtEntry >= PROBE_MAX_SEQ_AGE)
      ) {
        // Scouts rotate fast: slot throughput feeds the 20-coin
        // guardrail, and a scout's job is scouting, not holding. A
        // scout at >= 1.2x has found something real and rides the
        // core exit ladder instead.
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

    // ---- pyramiding adds on confirming core positions
    let free = state.freeCashLamports();
    for (const [mint, h] of held) {
      if (h.tier !== 'core' || h.soldHalf) continue;
      if (h.adds >= ADD_MAX_COUNT || h.cost >= ADD_MAX_COST) continue;
      if (buyPending.has(mint) || sellPending.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || h.entryPrice <= 0) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (p / h.entryPrice < ADD_MIN_RATIO) continue;
      const w = watch.get(mint);
      if (w === undefined || w.netFlow - h.flowAtEntry < ADD_MIN_FLOW) continue;
      const cap = state.maxBuyLamports(mint);
      const room = ADD_MAX_COST - h.cost;
      const stake = ADD_STAKE;
      let amount = cap < stake ? cap : stake;
      if (amount > room) amount = room;
      if (amount < MIN_BUY) continue;
      if (buys.length + sells.length >= caps.max_orders_per_batch) break;
      if (free < amount + tx) continue;
      buys.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      free -= amount + tx;
    }

    // ---- entries (two passes: core candidates claim slots before
    // scouts, so a scout never takes the last slot ahead of a core
    // candidate later in the iteration order)
    let slots = caps.max_open_positions - state.committedPositionCount();
    for (const pass of ['core', 'probe'] as const) {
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
      const buyShare = w.trades > 0 ? w.buys / w.trades : 0;

      let tier: 'core' | 'probe' | null = null;
      if (
        w.trades >= CORE_MIN_TRADES &&
        w.netFlow > 0n &&
        w.buyers.size >= CORE_MIN_BUYERS &&
        buyShare >= CORE_MIN_BUY_SHARE &&
        priceRatio >= CORE_MIN_PRICE_RATIO
      ) {
        tier = 'core';
      } else if (
        w.trades >= PROBE_MIN_TRADES &&
        w.netFlow > 0n &&
        w.buyers.size >= PROBE_MIN_BUYERS &&
        priceRatio >= 1.0
      ) {
        tier = 'probe';
      } else if (
        // Guardrail pacing: late in the window with the coin count
        // still short, scouts accept thinner signatures. A missed
        // guardrail ranks below every compliant entry, so the last
        // coins are worth more than their expected drag.
        tradedCoins.size < 22 &&
        state.seq >= 20000 &&
        w.trades >= 2 &&
        w.buyers.size >= 1 &&
        priceRatio >= 0.98
      ) {
        tier = 'probe';
      }
      if (tier === null || tier !== pass) continue;

      const stake = tier === 'core' ? coreStakeNow() : PROBE_STAKE;
      const amount = cap < stake ? cap : stake;
      // Mark decided only once an order goes out: a coin under the
      // size-cap floor this batch may clear it a few trades later.
      if (amount < MIN_BUY) continue;
      if (slots <= 0) {
        // Slot pressure: a waiting core candidate may displace the
        // weakest probe (never a runner). A scout candidate may do
        // the same only while guardrail pacing is active (coin
        // count short late in the window).
        const pacing = tradedCoins.size < 22 && state.seq >= 20000;
        if (tier !== 'core' && !pacing) continue;
        let weakest: { mint: string; ratio: number } | null = null;
        for (const [hm, h] of held) {
          if (h.tier !== 'probe' || sellPending.has(hm)) continue;
          const hc = state.curves.get(hm);
          const hp = state.positions.get(hm);
          if (hc === undefined || hp === undefined || hp.token_amount === 0n) continue;
          if (hc.complete || h.entryPrice <= 0) continue;
          const hp2 = priceOf(hc.virtual_quote_reserves, hc.virtual_token_reserves);
          const r = hp2 / h.entryPrice;
          if (r >= 1.05) continue;
          if (weakest === null || r < weakest.ratio) weakest = { mint: hm, ratio: r };
        }
        if (weakest === null) {
          // No probe to displace: a stagnant core position may be
          // displaced instead — 40+ trades since entry, still under
          // 1.1x, and no net flow since entry. A slow-burn winner
          // recovers its flow within the first dozen trades, so a
          // position with no flow after 40 trades is not one.
          for (const [hm, h] of held) {
            if (h.tier !== 'core' || sellPending.has(hm)) continue;
            const hc = state.curves.get(hm);
            const hp = state.positions.get(hm);
            if (hc === undefined || hp === undefined || hp.token_amount === 0n) continue;
            if (hc.complete || h.entryPrice <= 0) continue;
            const hp2 = priceOf(hc.virtual_quote_reserves, hc.virtual_token_reserves);
            const r = hp2 / h.entryPrice;
            const hw = watch.get(hm);
            const ts = (hw?.trades ?? 0) - h.tradesAtEntry;
            const flowSince = (hw?.netFlow ?? 0n) - h.flowAtEntry;
            if (ts < 40 || r >= 1.1 || flowSince > 0n) continue;
            if (weakest === null || r < weakest.ratio) weakest = { mint: hm, ratio: r };
          }
        }
        if (weakest === null) continue;
        const wp = state.positions.get(weakest.mint);
        if (wp === undefined || wp.token_amount === 0n) continue;
        if (buys.length + sells.length >= caps.max_orders_per_batch) break;
        sells.push({
          side: 'sell',
          mint: weakest.mint,
          token_amount: wp.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        sellPending.add(weakest.mint);
        continue; // core entry lands next batch once the slot frees
      }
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
    }

    return [...sells, ...buys];
  },
});
