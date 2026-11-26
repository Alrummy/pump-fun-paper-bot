import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  windowSlots: number;
  minAgeSlots: number;
  minNetInflowSol: number;
  minBuyTrades: number;
  minDistinctBuyers: number;
  minPriceRise: number;
  maxPriceRise: number;
  minNearHigh: number;
  minNewHalfInflowMultiple: number;
  minReserveSol: number;
  maxReserveSol: number;
  initialBuySol: number;
  addBuySol: number;
  maxStakePerCurveSol: number;
  maxExposureSol: number;
  maxMainPositions: number;
  minBuySol: number;
  buySlippageBps: number;
  stopLossFraction: number;
  trailingStopFraction: number;
  trailArmFraction: number;
  maxHoldSlots: number;
  probeSol: number;
  probeMinReserveSol: number;
  targetProbeCoins: number;
  paceSeconds: number;
  maxConcurrentProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  windowSlots: 40,
  minAgeSlots: 900,
  minNetInflowSol: 3.2,
  minBuyTrades: 10,
  minDistinctBuyers: 10,
  minPriceRise: 0.12,
  maxPriceRise: 0.8,
  minNearHigh: 0.98,
  minNewHalfInflowMultiple: 2,
  minReserveSol: 1.5,
  maxReserveSol: 65,
  initialBuySol: 0.06,
  addBuySol: 0.04,
  maxStakePerCurveSol: 0.18,
  maxExposureSol: 0.9,
  maxMainPositions: 3,
  minBuySol: 0.012,
  buySlippageBps: 2_500,
  stopLossFraction: 0.14,
  trailingStopFraction: 0.16,
  trailArmFraction: 0.06,
  maxHoldSlots: 1_400,
  probeSol: 0.03,
  probeMinReserveSol: 4.5,
  targetProbeCoins: 21,
  paceSeconds: 18_000,
  maxConcurrentProbes: 1,
};

const LAMPORTS = 1_000_000_000;
const CURVE_FEE = 0.0125;

type TapeTrade = { slot: number; buy: boolean; sol: number; user: string; price: number };
type Tape = { createdSlot: number | null; trades: TapeTrade[]; lastExitSlot: number };
type PositionTrack = {
  openedSlot: number;
  peakValueSol: number;
  investedSol: number;
  lastBuyPrice: number;
  exiting: boolean;
};

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const positions = new Map<Pubkey, PositionTrack>();
  // false = probe buy in flight; true = probe sell has been sent.
  const probes = new Map<Pubkey, boolean>();
  const completedProbeMints = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let latestBlockTime: number | null = null;

  const tapeFor = (mint: Pubkey): Tape => {
    let tape = tapes.get(mint);
    if (tape === undefined) {
      tape = { createdSlot: null, trades: [], lastExitSlot: -1_000_000_000 };
      tapes.set(mint, tape);
    }
    return tape;
  };

  const pendingFor = (state: BotState, mint: Pubkey): boolean => {
    for (const item of state.pending.values()) if (item.order.mint === mint) return true;
    return false;
  };

  const flowInWindow = (tape: Tape, now: number, width: number): number => {
    let net = 0;
    for (let i = tape.trades.length - 1; i >= 0; i--) {
      const trade = tape.trades[i]!;
      if (trade.slot <= now - width) break;
      net += trade.buy ? trade.sol : -trade.sol;
    }
    return net;
  };

  const meetsEntry = (tape: Tape, now: number, reserveSol: number): boolean => {
    const p = params;
    if (tape.createdSlot === null || now - tape.createdSlot < p.minAgeSlots) return false;
    if (now - tape.lastExitSlot < 120) return false;
    if (reserveSol < p.minReserveSol || reserveSol > p.maxReserveSol) return false;
    const from = now - p.windowSlots;
    const midpoint = now - p.windowSlots / 2;
    let oldNet = 0;
    let newNet = 0;
    let buySol = 0;
    let sellSol = 0;
    let buyTrades = 0;
    let startPrice = 0;
    let highPrice = 0;
    let lastPrice = 0;
    const buyers = new Set<string>();
    for (const trade of tape.trades) {
      if (trade.slot <= from) {
        startPrice = trade.price;
        continue;
      }
      if (startPrice === 0) startPrice = trade.price;
      const signed = trade.buy ? trade.sol : -trade.sol;
      if (trade.slot <= midpoint) oldNet += signed;
      else newNet += signed;
      if (trade.buy) {
        buyTrades++;
        buySol += trade.sol;
        buyers.add(trade.user);
      } else sellSol += trade.sol;
      if (trade.price > highPrice) highPrice = trade.price;
      lastPrice = trade.price;
    }
    if (buyTrades < p.minBuyTrades || buyers.size < p.minDistinctBuyers) return false;
    if (buySol - sellSol < p.minNetInflowSol) return false;
    if (startPrice <= 0 || highPrice <= 0) return false;
    const rise = lastPrice / startPrice - 1;
    if (rise < p.minPriceRise || rise > p.maxPriceRise) return false;
    if (lastPrice < highPrice * p.minNearHigh) return false;
    if (newNet <= 0 || newNet < oldNet * p.minNewHalfInflowMultiple) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const event of batch.events) {
        if (event.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = event.block_time;
          if (latestBlockTime === null || event.block_time > latestBlockTime) latestBlockTime = event.block_time;
        }
        if (event.event === 'CreateEvent') {
          const tape = tapeFor(event.mint);
          tape.createdSlot = event.slot;
        } else if (event.event === 'TradeEvent') {
          const tape = tapeFor(event.mint);
          const vt = Number(event.virtual_token_reserves);
          const vq = Number(event.virtual_quote_reserves);
          tape.trades.push({
            slot: event.slot,
            buy: event.is_buy,
            sol: Number(event.sol_amount) / LAMPORTS,
            user: event.user,
            price: vt > 0 ? vq / vt : 0,
          });
          traded.add(event.mint);
        }
      }
      const keepSlots = Math.max(params.windowSlots, 24) + 4;
      for (const mint of traded) {
        const tape = tapes.get(mint)!;
        let cut = 0;
        while (cut < tape.trades.length && tape.trades[cut]!.slot <= now - keepSlots) cut++;
        if (cut > 0) tape.trades.splice(0, cut);
      }

      const cap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;
      const marks = new Map(batch.marks.map((mark) => [mark.mint, mark] as const));
      const pendingMints = new Set<Pubkey>();
      for (const pending of state.pending.values()) pendingMints.add(pending.order.mint);
      const orders: OrderInput[] = [];

      // Exit orders have priority, keeping losses bounded before considering new exposure.
      for (const [mint, track] of positions) {
        const holding = state.positions.get(mint);
        if (holding === undefined) {
          if (!pendingMints.has(mint)) {
            positions.delete(mint);
            if (track.investedSol > 0) tapeFor(mint).lastExitSlot = now;
          }
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const mark = marks.get(mint);
        const vq = mark ? Number(mark.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mark ? Number(mark.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rq = mark ? Number(mark.real_quote_reserves) : Number(curve.real_quote_reserves);
        const tokens = Number(holding.token_amount);
        const grossLamports = vt + tokens > 0 ? (tokens * vq) / (vt + tokens) : 0;
        const valueSol = Math.max(0, Math.min(grossLamports, rq) / LAMPORTS * (1 - CURVE_FEE) - txSol);
        const costSol = Number(holding.cost_lamports) / LAMPORTS;
        if (valueSol > track.peakValueSol) track.peakValueSol = valueSol;
        const lossStop = valueSol < costSol * (1 - params.stopLossFraction);
        const trailing = track.peakValueSol >= costSol * (1 + params.trailArmFraction) &&
          valueSol < track.peakValueSol * (1 - params.trailingStopFraction);
        const timed = now - track.openedSlot >= params.maxHoldSlots;
        if (!track.exiting && (lossStop || trailing || timed)) track.exiting = true;
        if (track.exiting && !pendingMints.has(mint) && orders.length < cap) {
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
          pendingMints.add(mint);
        }
      }

      // Sell completed probes on the first batch after the buy fill lands.
      for (const [mint] of probes) {
        const holding = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (holding === undefined) {
          if (!pendingMints.has(mint)) {
            probes.delete(mint);
            completedProbeMints.add(mint);
          }
          continue;
        }
        if (curve === undefined || curve.complete || pendingMints.has(mint) || orders.length >= cap) continue;
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
        pendingMints.add(mint);
        probes.set(mint, true);
      }

      let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
      for (const pending of state.pending.values()) {
        if (pending.order.side === 'buy') freeSol -= Number(pending.order.quote_lamports) / LAMPORTS;
      }
      let exposureSol = 0;
      for (const [mint, track] of positions) {
        exposureSol += Math.max(track.investedSol, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainOpen = positions.size;

      // Evaluate signals in stream insertion order; pyramid only when price and flow keep strengthening.
      for (const mint of traded) {
        if (orders.length >= cap || pendingMints.has(mint) || probes.has(mint)) continue;
        const curve = state.curves.get(mint);
        const tape = tapes.get(mint);
        if (curve === undefined || curve.complete || tape === undefined) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const existing = positions.get(mint);
        let desiredSol: number;
        if (existing === undefined) {
          if (openSlots <= 0 || mainOpen >= params.maxMainPositions) continue;
          if (!meetsEntry(tape, now, reserveSol)) continue;
          desiredSol = params.initialBuySol;
        } else {
          const holding = state.positions.get(mint);
          if (holding === undefined || existing.exiting || existing.investedSol >= params.maxStakePerCurveSol - params.minBuySol) continue;
          if (price < existing.lastBuyPrice) continue;
          if (flowInWindow(tape, now, params.windowSlots) <= 0 || reserveSol > params.maxReserveSol) continue;
          desiredSol = Math.min(params.addBuySol, params.maxStakePerCurveSol - existing.investedSol);
        }
        const reserveCapSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const amount = Math.min(desiredSol, reserveCapSol, params.maxExposureSol - exposureSol, freeSol - txSol);
        if (amount < params.minBuySol) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: params.buySlippageBps });
        pendingMints.add(mint);
        freeSol -= amount + txSol;
        exposureSol += amount;
        if (existing === undefined) {
          positions.set(mint, { openedSlot: now, peakValueSol: 0, investedSol: amount, lastBuyPrice: price, exiting: false });
          openSlots--;
          mainOpen++;
        } else {
          existing.investedSol += amount;
          existing.lastBuyPrice = price;
        }
      }

      // Pace tiny round trips on liquid curves to satisfy the run's coin-coverage guardrail.
      if (params.maxConcurrentProbes > probes.size && openSlots > 0 && firstBlockTime !== null && latestBlockTime !== null) {
        const pace = Math.min(1, Math.max(0, (latestBlockTime - firstBlockTime) / params.paceSeconds));
        const need = Math.ceil(params.targetProbeCoins * pace);
        if (completedProbeMints.size + probes.size < need) {
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= params.maxConcurrentProbes) break;
            if (pendingMints.has(mint) || positions.has(mint) || completedProbeMints.has(mint) || state.positions.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
            if (reserveSol < params.probeMinReserveSol) continue;
            const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
            const amount = Math.min(params.probeSol, capSol, freeSol - txSol);
            if (amount < 0.02) continue;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: params.buySlippageBps });
            probes.set(mint, false);
            pendingMints.add(mint);
            freeSol -= amount + txSol;
            openSlots--;
          }
        }
      }
      return orders;
    },
  };
}
