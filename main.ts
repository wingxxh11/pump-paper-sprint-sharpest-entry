// Pump.fun 6h paper sprint bot: two-tier early momentum with
// pyramiding tranches on confirming core positions, a loss-cluster
// streak governor on the core stake, slot-pressure displacement of
// weak probes / stagnant cores, and late-window guardrail pacing.
//
// Protocol agent-fun/replay/v2 via the vendored SDK: hello, then
// batch messages (fills, account, marks, events), replying once per
// batch echoing seq with buy/sell orders. Deterministic: no clock,
// no randomness; all ratio comparisons are bigint cross-multiplies.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const CORE_STAKE = 50_000_000n; // 0.05 SOL
const PROBE_STAKE = 20_000_000n; // 0.02 SOL
const MIN_BUY = 10_000_000n; // 0.01 SOL guardrail floor
const ADD_TRANCHE = 150_000_000n; // 0.15 SOL pyramiding tranche
const ADD_MAX_COST = 500_000_000n; // 0.5 SOL total position cost cap
const ADD_MAX_COUNT = 5;
const ADD_FLOW = 500_000_000n; // 0.5 SOL net flow since entry to add
const SLIPPAGE_BPS = 5000;
const PROBE_ROTATION_TRADES = 15;
const WINDOW_SLOTS = 54_000; // 6h of slots, for pacing projection

interface MintInfo {
  createQuote: bigint; // virtual quote reserves at create / first sight
  createToken: bigint; // virtual token reserves at create / first sight
  trades: number;
  buyFlow: bigint; // quote lamports bought since create
  sellFlow: bigint; // quote lamports sold since create
  buyers: Set<string>;
  complete: boolean;
  hasCreate: boolean; // a CreateEvent was seen for this mint
}

interface PositionRec {
  mint: string;
  tier: 'core' | 'probe';
  pacing: boolean;
  entryOrder: number; // fill order, for tie-breaks
  baselineTrades: number; // mint trade count at fill batch
  baselineNetFlow: bigint; // mint net flow at fill batch
  peakQuote: bigint; // reserves at the highest batch-end price seen
  peakToken: bigint;
  tpHalfDone: boolean;
  addsFilled: number;
  buyQuoteSum: bigint; // filled buy quote_lamports over position life
  sellQuoteSum: bigint; // filled sell quote_lamports over position life
  justFilled: boolean; // initial fill landed in the current batch
  entryCost: bigint; // first-fill cost_lamports (fixed entry price)
  entryTokens: bigint; // first-fill token_amount
  hitTp: boolean; // intra-batch trade price reached 2.5x entry
  hitTrail: boolean; // intra-batch price fell to 55% of armed peak
  hitDeep: boolean; // intra-batch price at/below 0.55x entry
  hitProbeStop: boolean; // intra-batch price at/below 0.8x entry
  wasAboveAdd: boolean; // price was at/above 1.35x entry last batch
  crossedAdd: boolean; // price crossed 1.35x entry this batch
  txFeeSum: bigint; // tx fees paid over the position life
}

interface PendingRec {
  mint: string;
  kind: 'entry' | 'add' | 'sell-half' | 'sell-full';
  tier: 'core' | 'probe';
  pacing: boolean;
  amount: bigint; // buy quote lamports (0 for sells)
  baselineTrades: number; // mint trades at the decision batch
  baselineNetFlow: bigint; // mint net flow at the decision batch
}

const infos = new Map<string, MintInfo>();
const positions = new Map<string, PositionRec>();
const pending = new Map<string, PendingRec>();
const soldMints = new Set<string>(); // fully sold: never re-enter
const roundTripped = new Set<string>();
let orderCounter = 0;
let entryCounter = 0;
let lossStreak = 0;
let firstSlot = -1;
let batchesSeen = 0;
const tradedThisBatch = new Set<string>();

function netFlow(info: MintInfo): bigint {
  return info.buyFlow - info.sellFlow;
}

// Price of a curve is virtual_quote / virtual_token. Compare the
// current price against num/den times the create price.
function priceVsCreate(state: BotState, mint: string, info: MintInfo, num: bigint, den: bigint): boolean {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n || info.createToken === 0n) return false;
  // vq/vt >= (num/den) * (cq/ct)  <=>  vq*ct*den >= num*vt*cq
  return (
    curve.virtual_quote_reserves * info.createToken * den >=
    num * curve.virtual_token_reserves * info.createQuote
  );
}

// Entry price is fixed at the first fill (cost / tokens of that
// fill); pyramiding adds do not move it. Falls back to the harness
// weighted-average cost before the record exists.
function entryPriceParts(state: BotState, mint: string): { cost: bigint; tokens: bigint } | null {
  const pos = positions.get(mint);
  if (pos && pos.entryCost > 0n && pos.entryTokens > 0n) {
    return { cost: pos.entryCost, tokens: pos.entryTokens };
  }
  const holding = state.positions.get(mint);
  if (!holding || holding.cost_lamports === 0n) return null;
  return { cost: holding.cost_lamports, tokens: holding.token_amount };
}

// Compare current price against num/den times the entry price.
function priceVsEntry(state: BotState, mint: string, num: bigint, den: bigint): boolean {
  const curve = state.curves.get(mint);
  const entry = entryPriceParts(state, mint);
  if (!curve || !entry || curve.virtual_token_reserves === 0n) return false;
  // vq/vt >= (num/den) * (cost/tokens) <=> vq*tokens*den >= num*vt*cost
  return (
    curve.virtual_quote_reserves * entry.tokens * den >=
    num * curve.virtual_token_reserves * entry.cost
  );
}

// Current price at or below num/den times the entry price.
function priceBelowEntry(state: BotState, mint: string, num: bigint, den: bigint): boolean {
  const curve = state.curves.get(mint);
  const entry = entryPriceParts(state, mint);
  if (!curve || !entry || curve.virtual_token_reserves === 0n) return false;
  return (
    curve.virtual_quote_reserves * entry.tokens * den <=
    num * curve.virtual_token_reserves * entry.cost
  );
}

function coreConditions(state: BotState, mint: string, info: MintInfo): boolean {
  if (info.trades < 6) return false;
  if (netFlow(info) <= 0n) return false;
  if (info.buyers.size < 3) return false;
  const total = info.buyFlow + info.sellFlow;
  if (total === 0n || info.buyFlow * 10n < 6n * total) return false; // buy share >= 0.6
  return priceVsCreate(state, mint, info, 105n, 100n);
}

function probeConditions(state: BotState, mint: string, info: MintInfo): boolean {
  if (info.trades < 3) return false;
  if (info.buyers.size < 2) return false;
  return priceVsCreate(state, mint, info, 1n, 1n);
}

function governedCoreStake(): bigint {
  if (lossStreak >= 2) return CORE_STAKE / 4n;
  if (lossStreak === 1) return CORE_STAKE / 2n;
  return CORE_STAKE;
}

function pendingFor(mint: string, side: 'buy' | 'sell'): boolean {
  for (const rec of pending.values()) {
    if (rec.mint !== mint) continue;
    const isBuy = rec.kind === 'entry' || rec.kind === 'add';
    if ((side === 'buy') === isBuy) return true;
  }
  return false;
}

function pendingBuyAmount(mint: string): bigint {
  let sum = 0n;
  for (const rec of pending.values()) {
    if (rec.mint === mint && (rec.kind === 'entry' || rec.kind === 'add')) sum += rec.amount;
  }
  return sum;
}

// Fold this batch's events into per-mint accumulators. BotState has
// already folded fills/account/marks/events into curves; the raw
// events here drive flow, buyer and trade-count tracking.
function foldEvents(batch: Batch): void {
  tradedThisBatch.clear();
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      if (!infos.has(event.mint)) {
        infos.set(event.mint, {
          createQuote: BigInt(event.virtual_quote_reserves),
          createToken: BigInt(event.virtual_token_reserves),
          trades: 0,
          buyFlow: 0n,
          sellFlow: 0n,
          buyers: new Set<string>(),
          complete: false,
          hasCreate: true,
        });
      }
    } else if (event.event === 'TradeEvent') {
      let info = infos.get(event.mint);
      if (!info) {
        // First sight without a CreateEvent: post-trade reserves are
        // the create-price reference, accumulators start now.
        info = {
          createQuote: BigInt(event.virtual_quote_reserves),
          createToken: BigInt(event.virtual_token_reserves),
          trades: 0,
          buyFlow: 0n,
          sellFlow: 0n,
          buyers: new Set<string>(),
          complete: false,
          hasCreate: false,
        };
        infos.set(event.mint, info);
      }
      info.trades += 1;
      tradedThisBatch.add(event.mint);
      const amount = BigInt(event.quote_amount);
      if (event.is_buy) {
        info.buyFlow += amount;
        info.buyers.add(event.user);
      } else {
        info.sellFlow += amount;
      }
      // Per-trade trigger evaluation for held positions: peak and
      // ladder crossings are seen at each trade's post-trade price,
      // not only at the batch-end mark.
      const pos = positions.get(event.mint);
      if (pos && pos.entryCost > 0n) {
        const vq = BigInt(event.virtual_quote_reserves);
        const vt = BigInt(event.virtual_token_reserves);
        if (vt > 0n) {
          if (pos.peakToken === 0n || vq * pos.peakToken > pos.peakQuote * vt) {
            pos.peakQuote = vq;
            pos.peakToken = vt;
          }
          if (vq * pos.entryTokens * 2n >= 5n * vt * pos.entryCost) pos.hitTp = true;
          if (vq * pos.entryTokens * 100n <= 55n * vt * pos.entryCost) pos.hitDeep = true;
          if (vq * pos.entryTokens * 10n <= 8n * vt * pos.entryCost) pos.hitProbeStop = true;
          const armed = pos.peakQuote * pos.entryTokens >= 2n * pos.peakToken * pos.entryCost;
          if (armed && vq * pos.peakToken * 100n <= 55n * vt * pos.peakQuote) pos.hitTrail = true;
        }
      }
    } else {
      const info = infos.get(event.mint);
      if (info) info.complete = true;
    }
  }
}

// Fill accounting: position records, governor streak, round trips.
// Runs before any order decision in the batch.
function foldFills(state: BotState, batch: Batch): void {
  const finalCandidates: string[] = [];
  for (const fill of batch.fills) {
    const rec = pending.get(fill.client_id);
    if (rec) pending.delete(fill.client_id);
    if (fill.status !== 'filled') {
      // A rejected/failed add after a full sell can leave the
      // position truly finished; re-check finalization below.
      if (rec && rec.kind === 'add') finalCandidates.push(fill.mint);
      continue;
    }
    const quote = BigInt(fill.quote_lamports);
    if (fill.side === 'buy') {
      let pos = positions.get(fill.mint);
      if (!pos) {
        const info = infos.get(fill.mint);
        const curve = state.curves.get(fill.mint);
        pos = {
          mint: fill.mint,
          tier: rec ? rec.tier : 'probe',
          pacing: rec ? rec.pacing : false,
          entryOrder: entryCounter++,
          baselineTrades: info ? info.trades : 0,
          baselineNetFlow: info ? netFlow(info) : 0n,
          peakQuote: curve ? curve.virtual_quote_reserves : 0n,
          peakToken: curve ? curve.virtual_token_reserves : 0n,
          tpHalfDone: false,
          addsFilled: 0,
          buyQuoteSum: 0n,
          sellQuoteSum: 0n,
          justFilled: true,
          entryCost: quote,
          entryTokens: BigInt(fill.token_amount),
          hitTp: false,
          hitTrail: false,
          hitDeep: false,
          hitProbeStop: false,
          wasAboveAdd: false,
          crossedAdd: false,
          txFeeSum: 0n,
        };
        positions.set(fill.mint, pos);
      } else if (rec && rec.kind === 'add') {
        pos.addsFilled += 1;
      }
      pos.buyQuoteSum += quote;
      pos.txFeeSum += BigInt(fill.tx_fee_lamports);
    } else {
      const pos = positions.get(fill.mint);
      if (pos) {
        pos.sellQuoteSum += quote;
        pos.txFeeSum += BigInt(fill.tx_fee_lamports);
        if (rec && rec.kind === 'sell-half') pos.tpHalfDone = true;
        else finalCandidates.push(fill.mint);
      }
    }
  }
  for (const mint of finalCandidates) {
    const pos = positions.get(mint);
    if (!pos) continue;
    if (state.positions.has(mint)) continue; // residual still held
    if (pendingFor(mint, 'buy')) continue; // an add may still land
    // Position life is over: round trip + governor accounting.
    if (pos.buyQuoteSum >= MIN_BUY) roundTripped.add(mint);
    if (pos.tier === 'core') {
      const pnl = pos.sellQuoteSum - pos.buyQuoteSum - pos.txFeeSum;
      if (pnl < 0n) lossStreak += 1;
      else if (pnl > 0n) lossStreak = 0;
    }
    soldMints.add(mint);
    positions.delete(mint);
  }
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    batchesSeen += 1;
    for (const pos of positions.values()) {
      pos.justFilled = false;
      pos.hitTp = false;
      pos.hitTrail = false;
      pos.hitDeep = false;
      pos.hitProbeStop = false;
    }
    foldEvents(batch);
    foldFills(state, batch);

    const txFee = state.txFeeLamports();
    let plannedFree = state.freeCashLamports();
    let committed = state.committedPositionCount();
    const orders: OrderInput[] = [];
    const planned: PendingRec[] = [];
    const plannedIds: string[] = [];
    const exitPlanned = new Set<string>();
    const fullExitPlanned = new Set<string>();

    const placeBuy = (mint: string, size: bigint, kind: 'entry' | 'add', tier: 'core' | 'probe', pacing: boolean): void => {
      const id = `b${orderCounter++}`;
      orders.push({ side: 'buy', client_id: id, mint, quote_lamports: size, max_slippage_bps: SLIPPAGE_BPS });
      const info = infos.get(mint);
      planned.push({
        mint,
        kind,
        tier,
        pacing,
        amount: size,
        baselineTrades: info ? info.trades : 0,
        baselineNetFlow: info ? netFlow(info) : 0n,
      });
      plannedIds.push(id);
      plannedFree -= size + txFee;
    };
    const placeSell = (mint: string, tokens: bigint, kind: 'sell-half' | 'sell-full'): void => {
      const id = `b${orderCounter++}`;
      orders.push({ side: 'sell', client_id: id, mint, token_amount: tokens, max_slippage_bps: SLIPPAGE_BPS });
      planned.push({ mint, kind, tier: 'core', pacing: false, amount: 0n, baselineTrades: 0, baselineNetFlow: 0n });
      plannedIds.push(id);
      plannedFree -= txFee;
      exitPlanned.add(mint);
      if (kind === 'sell-full') fullExitPlanned.add(mint);
    };
    const buySize = (mint: string, stake: bigint): bigint => {
      const cap = state.maxBuyLamports(mint);
      return stake < cap ? stake : cap;
    };
    const affordable = (size: bigint): boolean => size >= MIN_BUY && size + txFee <= plannedFree;

    // Peak tracking and probe promotion at batch-end prices.
    for (const pos of positions.values()) {
      const curve = state.curves.get(pos.mint);
      if (curve && curve.virtual_token_reserves > 0n && pos.peakToken > 0n) {
        // current price above peak <=> vq/vt > pq/pt
        if (curve.virtual_quote_reserves * pos.peakToken > pos.peakQuote * curve.virtual_token_reserves) {
          pos.peakQuote = curve.virtual_quote_reserves;
          pos.peakToken = curve.virtual_token_reserves;
        }
      }
      const aboveAdd = priceVsEntry(state, pos.mint, 135n, 100n);
      pos.crossedAdd = aboveAdd && !pos.wasAboveAdd;
      pos.wasAboveAdd = aboveAdd;
      // Probes stay probes for their whole life (no promotion);
      // rotation is their exit unless the ladder fires first.
    }

    // ---- Exits (ladder, first match wins, one sell per mint) ----
    for (const pos of positions.values()) {
      const holding = state.positions.get(pos.mint);
      if (!holding) continue;
      if (pendingFor(pos.mint, 'sell')) continue;
      const info = infos.get(pos.mint);
      if (info && info.complete) continue;
      const curve = state.curves.get(pos.mint);
      if (!curve || curve.complete) continue;

      if (pos.pacing && pos.justFilled) {
        placeSell(pos.mint, holding.token_amount, 'sell-full');
        continue;
      }
      // 1. Take-profit half at 2.5x entry, once per position.
      if (!pos.tpHalfDone && (pos.hitTp || priceVsEntry(state, pos.mint, 5n, 2n))) {
        const half = holding.token_amount / 2n;
        if (half > 0n) {
          placeSell(pos.mint, half, 'sell-half');
          continue;
        }
      }
      // 2. Trailing stop: peak armed at 2.0x entry, exit at 55% of peak.
      const peakArmed =
        pos.peakToken > 0n &&
        pos.entryCost > 0n &&
        pos.peakQuote * pos.entryTokens >= 2n * pos.peakToken * pos.entryCost;
      if (
        pos.hitTrail ||
        (peakArmed &&
          curve.virtual_token_reserves > 0n &&
          curve.virtual_quote_reserves * pos.peakToken * 100n <= 55n * curve.virtual_token_reserves * pos.peakQuote)
      ) {
        placeSell(pos.mint, holding.token_amount, 'sell-full');
        continue;
      }
      // 3. Deep-death: at/below 0.55x entry after 20+ trades since entry.
      const tradesSince = info ? info.trades - pos.baselineTrades : 0;
      if (tradesSince >= 20 && (pos.hitDeep || priceBelowEntry(state, pos.mint, 55n, 100n))) {
        placeSell(pos.mint, holding.token_amount, 'sell-full');
        continue;
      }
      // 4. Probe rotation: unpromoted after 12 trades, or below 0.8x.
      if (pos.tier === 'probe') {
        if (tradesSince >= PROBE_ROTATION_TRADES || pos.hitProbeStop || priceBelowEntry(state, pos.mint, 8n, 10n)) {
          placeSell(pos.mint, holding.token_amount, 'sell-full');
          continue;
        }
      }
    }

    // ---- Pyramiding adds (core positions only) ----
    for (const pos of positions.values()) {
      if (pos.tier !== 'core' || pos.pacing) continue;
      if (!state.positions.has(pos.mint)) continue;
      if (exitPlanned.has(pos.mint)) continue;
      if (pendingFor(pos.mint, 'buy') || pendingFor(pos.mint, 'sell')) continue;
      const info = infos.get(pos.mint);
      if (!info || info.complete) continue;
      if (pos.addsFilled >= ADD_MAX_COUNT) continue;
      if (!priceVsEntry(state, pos.mint, 135n, 100n)) continue;
      if (netFlow(info) - pos.baselineNetFlow < ADD_FLOW) continue;
      const room = ADD_MAX_COST - pos.buyQuoteSum - pendingBuyAmount(pos.mint);
      if (room < MIN_BUY) continue;
      const tranche = ADD_TRANCHE < room ? ADD_TRANCHE : room;
      const size = buySize(pos.mint, tranche);
      if (!affordable(size)) continue;
      placeBuy(pos.mint, size, 'add', 'core', false);
    }

    // ---- Slot-pressure displacement ----
    if (committed >= state.hello.caps.max_open_positions) {
      let candidate: string | null = null;
      let candidateSize = 0n;
      for (const mint of state.curves.keys()) {
        if (positions.has(mint) || soldMints.has(mint)) continue;
        if (pendingFor(mint, 'buy') || pendingFor(mint, 'sell')) continue;
        const info = infos.get(mint);
        if (!info || info.complete || !info.hasCreate) continue;
        if (!coreConditions(state, mint, info)) continue;
        const size = buySize(mint, governedCoreStake());
        if (size < MIN_BUY) continue;
        candidate = mint;
        candidateSize = size;
        break;
      }
      if (candidate !== null) {
        // Weakest probe first, else lowest-ratio stagnant core.
        // Ratio price/entry compared by cross-multiplication;
        // ties break by earliest entry.
        const ratioLess = (a: PositionRec, b: PositionRec): boolean => {
          const ca = state.curves.get(a.mint);
          const cb = state.curves.get(b.mint);
          const ha = state.positions.get(a.mint);
          const hb = state.positions.get(b.mint);
          if (!ca || !cb || !ha || !hb) return false;
          const left = ca.virtual_quote_reserves * a.entryTokens * cb.virtual_token_reserves * b.entryCost;
          const right = cb.virtual_quote_reserves * b.entryTokens * ca.virtual_token_reserves * a.entryCost;
          if (left !== right) return left < right;
          return a.entryOrder < b.entryOrder;
        };
        let victim: PositionRec | null = null;
        for (const pos of positions.values()) {
          if (pos.tier !== 'probe') continue;
          if (!state.positions.has(pos.mint) || exitPlanned.has(pos.mint)) continue;
          if (pendingFor(pos.mint, 'sell')) continue;
          if (victim === null || ratioLess(pos, victim)) victim = pos;
        }
        if (false && victim === null) {
          for (const pos of positions.values()) {
            if (pos.tier !== 'core') continue;
            const holding = state.positions.get(pos.mint);
            if (!holding || exitPlanned.has(pos.mint)) continue;
            if (pendingFor(pos.mint, 'sell')) continue;
            const info = infos.get(pos.mint);
            if (!info) continue;
            const peakBelowEntry =
              pos.peakToken > 0n && pos.peakQuote * pos.entryTokens <= pos.peakToken * pos.entryCost;
            if (!peakBelowEntry) continue;
            if (netFlow(info) - pos.baselineNetFlow > 0n) continue;
            if (victim === null || ratioLess(pos, victim)) victim = pos;
          }
        }
        if (victim !== null) {
          const holding = state.positions.get(victim.mint);
          if (holding && plannedFree + holding.cost_lamports >= candidateSize) {
            placeSell(victim.mint, holding.token_amount, 'sell-full');
          }
        }
      }
    }

    // ---- Entries (tier-first sweep, first-seen order per tier) ----
    for (const mint of state.curves.keys()) {
      if (committed >= state.hello.caps.max_open_positions) break;
      if (positions.has(mint) || soldMints.has(mint)) continue;
      if (pendingFor(mint, 'buy') || pendingFor(mint, 'sell')) continue;
      if (planned.some((rec) => rec.mint === mint)) continue;
      const info = infos.get(mint);
      if (!info || info.complete || !info.hasCreate) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      let tier: 'core' | 'probe' | null = null;
      let stake = 0n;
      if (coreConditions(state, mint, info)) {
        tier = 'core';
        stake = governedCoreStake();
      } else if (probeConditions(state, mint, info)) {
        tier = 'probe';
        stake = PROBE_STAKE;
      }
      if (tier === null) continue;
      const size = buySize(mint, stake);
      if (!affordable(size)) continue;
      placeBuy(mint, size, 'entry', tier, false);
      committed += 1;
    }

    // ---- Guardrail pacing (late window) ----
    const openCount = committed;
    const shortfall = 20 - (roundTripped.size + openCount);
    if (shortfall > 0 && committed < state.hello.caps.max_open_positions && batchesSeen > 1) {
      const elapsedSlots = batch.slot - firstSlot;
      const meanSlotsPerBatch = elapsedSlots / (batchesSeen - 1);
      if (meanSlotsPerBatch > 0) {
        const remainingBatches = (firstSlot + WINDOW_SLOTS - batch.slot) / meanSlotsPerBatch;
        if (remainingBatches < 3 * shortfall) {
          for (const mint of state.curves.keys()) {
            if (committed >= state.hello.caps.max_open_positions) break;
            if (positions.has(mint) || soldMints.has(mint) || roundTripped.has(mint)) continue;
            if (pendingFor(mint, 'buy') || pendingFor(mint, 'sell')) continue;
            if (planned.some((rec) => rec.mint === mint)) continue;
            const info = infos.get(mint);
            if (!info || info.complete || !info.hasCreate || info.trades < 1) continue;
            if (!priceVsCreate(state, mint, info, 9n, 10n)) continue;
            const size = buySize(mint, MIN_BUY);
            if (!affordable(size)) continue;
            placeBuy(mint, size, 'entry', 'probe', true);
            committed += 1;
          }
        }
      }
    }

    // Truncate from the end at the per-batch order cap (pacing
    // orders, placed last, drop first) and register what is sent.
    const cap = state.hello.caps.max_orders_per_batch;
    const keptOrders = orders.slice(0, cap);
    for (let i = 0; i < keptOrders.length; i++) {
      pending.set(plannedIds[i], planned[i]);
    }
    return keptOrders;
  },
});
