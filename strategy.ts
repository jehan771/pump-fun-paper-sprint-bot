// Ladder Follower for the pump.fun bonding-curve replay.
//
// What the dev window actually shows (measured, not assumed):
// - A curve completes at exactly 85 SOL of real reserves; 27 of 35 completers do it in their
//   create slot, as a scripted ladder of 7 buys (0.1, 5, 6, 8, 13, 18, 35 SOL). Those are
//   untradable: by the time any bot sees the batch the coin is complete.
// - The tradable edge is the slow ladder: coins whose big buys (>= 3 SOL each) keep coming.
//   2+ big buys -> 42% reach 40 SOL of real reserves, 3+ -> 56%, cumulative big SOL >= 20 ->
//   80%. The price is a monotone function of real reserves, so following the ladder up to
//   40-60 SOL captures a 3-6x move from a 10-SOL entry.
// - After a coin's real reserves peak, its price NEVER recovers (0.59x after 100 slots, 0% up).
//   So exits are tight trailing stops from the peak value, armed from the first fill, plus a
//   ladder-dead exit when no big buy has landed for a while. There is no "hold through the dip".
// - Buys are capped at 1% of real reserves per batch, so a position is built by pyramiding:
//   small first buy, an add on every further big buy, up to the stake cap.
//
// Every decision is a pure function of the batch stream (slots, reserves, trades). No clock, no
// randomness, no I/O, iteration only over insertion-ordered maps, so the two graded executions
// produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** A buy of at least this many SOL counts as a "big" (ladder) buy. */
  bigSolMin: number;
  /** Entry needs this many big buys... */
  entryBigCount: number;
  /** ...totalling at least this many SOL... */
  entryBigSol: number;
  /** ...or this much cumulative big-buy SOL on its own (1e9 = off: a single huge buy alone
   *  is not an entry; it needs a second confirming buy). */
  entryBigSolSingle: number;
  /** The triggering big buys must fall within this many slots of each other. */
  bigWindow: number;
  /** Real SOL reserve bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Skip a coin whose creator has sold. */
  skipDevSold: boolean;
  /** Exit at once when the creator sells while held. */
  exitOnDevSell: boolean;
  /** First buy of a position (SOL). */
  initialSol: number;
  /** Each pyramid add on a further big buy (SOL). */
  addSol: number;
  /** An add without a new big buy needs real reserves this much above the last add (SOL). */
  addRqStep: number;
  /** ...and net SOL inflow over the last 20 slots at least this. */
  addNetSol: number;
  /** No adds once real reserves pass this (SOL). */
  addMaxRqSol: number;
  /** Most SOL into one coin in total. */
  maxStakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys and sells (bps). */
  buySlipBps: number;
  sellSlipBps: number;
  /** Partial take-profit: sell tp1PartBps of the position at value >= cost * tp1Mult
   *  (1e9 = off: the trail is the only exit; banking early cost more than it saved). */
  tp1Mult: number;
  tp1PartBps: number;
  /** Trailing stop, armed from the first fill: exit when value < peak * (1 - trail). */
  trail: number;
  /** Hard stop: exit when value < cost * (1 - stopLoss). */
  stopLoss: number;
  /** At or above this many real SOL the position rides: wider trail, no ladder-dead exit. */
  rideRqSol: number;
  /** Trailing stop in ride mode. */
  rideTrail: number;
  /** Ladder-dead exit: no big buy for this many slots and value below peak * (1 - deadTrail). */
  deadSlots: number;
  deadTrail: number;
  /** Exit after this many slots held (not in ride mode). */
  maxHold: number;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most rider positions open at once (the rest of the cap is for probes). */
  maxMain: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /**
   * Guardrail pacing: the run must end with round trips of >= 0.01 SOL on >= 20 coins. When the
   * bot's own coins/fills lag targetCoins/targetFills scaled by the share of paceSecs elapsed
   * (block time since the first batch), it opens tiny probe round trips (buy probeSol, sell it as
   * soon as the buy lands) until it is back on pace.
   */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  bigSolMin: 5,
  entryBigCount: 2,
  entryBigSol: 15,
  entryBigSolSingle: 1_000_000_000,
  bigWindow: 300,
  minRqSol: 2,
  maxRqSol: 30,
  skipDevSold: true,
  exitOnDevSell: true,
  initialSol: 0.2,
  addSol: 0.8,
  addRqStep: 1,
  addNetSol: 0.5,
  addMaxRqSol: 60,
  maxStakeSol: 5,
  minBuySol: 0.01,
  buySlipBps: 10_000,
  sellSlipBps: 10_000,
  tp1Mult: 1_000_000_000,
  tp1PartBps: 5000,
  trail: 0.3,
  stopLoss: 0.4,
  rideRqSol: 40,
  rideTrail: 0.4,
  deadSlots: 400,
  deadTrail: 0.03,
  maxHold: 3600,
  staleSlots: 900,
  cooldown: 300,
  maxEntries: 2,
  maxMain: 5,
  maxExposureSol: 5,
  targetCoins: 25,
  targetFills: 80,
  paceSecs: 10_800,
  probeSol: 0.02,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
/** Protocol + creator curve fee (95 + 30 bps) charged on every trade. */
const CURVE_FEE = 0.0125;
const BPS = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  firstSeen: number;
  creator: string | null;
  devSold: boolean;
  trades: Trade[];
  entries: number;
  lastExit: number;
  lastTradeSlot: number;
  /** Ladder state. */
  bigCount: number;
  bigSol: number;
  firstBigSlot: number;
  lastBigSlot: number;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (curve fees included, tx fees excluded). */
  invested: number;
  /** Tx fees paid on this position's orders (SOL). */
  txPaid: number;
  exiting: boolean;
  filled: boolean;
  /** Big-buy count when the last buy was decided. */
  lastAddBigCount: number;
  /** Real SOL reserve and price when the last buy was decided. */
  lastAddRq: number;
  lastAddPrice: number;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
  tookTp1: boolean;
  tp1Pending: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const tapeOf = (mint: Pubkey, now: number): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        created: null, firstSeen: now, creator: null, devSold: false, trades: [], entries: 0,
        lastExit: -1e12, lastTradeSlot: now, bigCount: 0, bigSol: 0, firstBigSlot: -1, lastBigSlot: -1,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Entry signal: the ladder is confirmed (enough big buys, close together, enough SOL). */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (p.skipDevSold && t.devSold) return false;
    if (t.bigCount < p.entryBigCount && t.bigSol < p.entryBigSolSingle) return false;
    if (t.bigCount >= p.entryBigCount && t.bigSol < p.entryBigSol) return false;
    if (t.firstBigSlot < 0) return false;
    if (now - t.firstBigSlot > p.bigWindow && t.lastBigSlot < 0) return false;
    // The confirming big buys must be recent: the last one within the window.
    if (t.lastBigSlot >= 0 && now - t.lastBigSlot > p.bigWindow) return false;
    return true;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      /** Mints that saw a new big buy in this batch. */
      const bigBuyNow = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
        const h = held.get(f.mint);
        if (h !== undefined && f.status !== 'rejected') h.txPaid += Number(f.tx_fee_lamports) / LAMPORTS;
        if (h !== undefined && f.status === 'filled' && f.side === 'sell' && h.tp1Pending) {
          h.tp1Pending = false;
          h.peakValue = 0;
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint, e.slot);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint, e.slot);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves) });
          t.lastTradeSlot = e.slot;
          if (!e.is_buy && t.creator !== null && e.user === t.creator) t.devSold = true;
          if (e.is_buy && sol >= p.bigSolMin) {
            t.bigCount++;
            t.bigSol += sol;
            if (t.firstBigSlot < 0) t.firstBigSlot = e.slot;
            t.lastBigSlot = e.slot;
            bigBuyNow.add(e.mint);
          }
          traded.add(e.mint);
        } else {
          tapeOf(e.mint, e.slot);
        }
      }
      // Trades are only needed for the stale check and the ladder; keep the last few hundred slots.
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - 1000) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      const hasPendingSell = (mint: Pubkey): boolean => {
        for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') return true;
        return false;
      };

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Value of a position in SOL after curve fees and one tx fee, at the latest reserves.
      const positionValue = (mint: Pubkey): { value: number; rqSol: number } | null => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) return null;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        return { value, rqSol };
      };

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint, now);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const pv = positionValue(mint);
        if (pv === null) continue;
        const { value, rqSol } = pv;
        const cost = Number(pos.cost_lamports) / LAMPORTS + h.txPaid;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const riding = rqSol >= p.rideRqSol;
        const t = tapeOf(mint, now);
        let exit = h.exiting;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && p.exitOnDevSell && t.devSold) exit = true;
        if (!exit && riding) {
          if (value < h.peakValue * (1 - p.rideTrail)) exit = true;
        } else {
          if (!exit && h.peakValue > 0 && value < h.peakValue * (1 - p.trail)) exit = true;
          if (!exit && now - t.lastBigSlot >= p.deadSlots && value < h.peakValue * (1 - p.deadTrail)) exit = true;
          if (!exit && now - h.opened > p.maxHold) exit = true;
          if (!exit && now - t.lastTradeSlot >= p.staleSlots) exit = true;
        }
        if (!exit && !h.tookTp1 && value >= cost * p.tp1Mult) {
          // Partial take-profit: sell half, keep the runner.
          const part = (BigInt(pos.token_amount) * BigInt(p.tp1PartBps)) / BigInt(BPS);
          if (part > 0n && part < BigInt(pos.token_amount) && !hasPendingSell(mint) && orders.length < cap) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: p.sellSlipBps });
            h.tookTp1 = true;
            h.tp1Pending = true;
            h.invested *= 1 - p.tp1PartBps / BPS;
            h.peakValue = 0;
          }
          continue;
        }
        if (!exit) continue;
        h.exiting = true;
        if (hasPendingSell(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlipBps });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlipBps });
        probes.set(mint, true);
      }

      // Then entries and pyramid adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);

      // Candidates: traded mints, best ladder first (most big-buy SOL, then mint for ties).
      const candidates = [...traded].filter((mint) => {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) return false;
        if (pendingByMint.has(mint) || probes.has(mint)) return false;
        return true;
      });
      candidates.sort((a, b) => {
        const ta = tapes.get(a)!;
        const tb = tapes.get(b)!;
        if (tb.bigSol !== ta.bigSol) return tb.bigSol - ta.bigSol;
        return a < b ? -1 : a > b ? 1 : 0;
      });

      for (const mint of candidates) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint)!;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          // Enter only on a batch where the ladder just moved: a stale tape (small trades
          // long after the last big buy) is a coin past its peak, not a fresh entry.
          if (!bigBuyNow.has(mint)) continue;
          if (!entrySignal(t, now, rqSol)) continue;
          want = Math.min(p.initialSol, p.maxStakeSol);
        } else {
          // Pyramid into the climb: a new big buy landed since the last add, or reserves
          // climbed with fresh inflow while the price stepped up from the last add.
          if (h.exiting || !h.filled || h.invested >= p.maxStakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (rqSol > p.addMaxRqSol) continue;
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          const onBigBuy = bigBuyNow.has(mint) && t.bigCount > h.lastAddBigCount;
          const onClimb = rqSol >= h.lastAddRq + p.addRqStep && price >= h.lastAddPrice && flow(t, now, 20) >= p.addNetSol;
          if (!onBigBuy && !onClimb) continue;
          want = Math.min(p.addSol, p.maxStakeSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, peakValue: 0, invested: amount, txPaid: 0, exiting: false, filled: false, lastAddBigCount: t.bigCount, lastAddRq: rqSol, lastAddPrice: Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves), lastValue: 0, tookTp1: false, tp1Pending: false });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddBigCount = t.bigCount;
          h.lastAddRq = rqSol;
          h.lastAddPrice = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        }
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      // Prefer coins never traded before: a probe's job is the 20-coin guardrail, and
      // re-probing a coin already counted buys nothing.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * BPS) / state.hello.caps.max_order_bps_of_real_reserve;
          const tryProbe = (allowRepeat: boolean): boolean => {
            for (const mint of traded) {
              if (orders.length >= cap || probes.size >= p.maxProbes) return true;
              if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
              if (!allowRepeat && myCoins.has(mint)) continue;
              const curve = state.curves.get(mint);
              if (curve === undefined || curve.complete) continue;
              if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
              if (free < p.probeSol + 2 * tx) return true;
              orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
              probes.set(mint, false);
              free -= p.probeSol + tx;
              return true;
            }
            return false;
          };
          if (!tryProbe(false) && needFills) tryProbe(true);
        }
      }
      return orders;
    },
  };
}
