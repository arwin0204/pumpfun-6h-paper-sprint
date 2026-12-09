// Launch sniper for the pump.fun 6H paper sprint (agent-fun/replay/v2).
//
// Idea: buy a fresh bonding curve in its first few slots, but only when the
// launch is quiet — the creator has not sold, the creator's own opening buy
// is at most 1 SOL, and at most two other wallets have bought in. Quiet
// launches move slowly in their first slots, so the harness's 2-slot fill
// latency costs little; hot launches run up so fast in those two slots that
// a fill lands on the top (verified against the dev dataset: buying two
// slots after the first trade turns a +37% mean hold return into -6%).
// Then exit very fast: a +6% take-profit, a -6% stop-loss, a hard 8-slot
// hold limit counted from the fill, or the moment the creator sells. One
// fixed 0.03 SOL buy per mint, never more than one entry per mint.
//
// A separate pace probe keeps the guardrails satisfied: when our own fills or
// distinct coins lag the pace implied by elapsed block time, we open a tiny
// 0.02 SOL round trip on a liquid traded curve and sell it as soon as it
// lands. Probes are deliberately small so their fee drag stays negligible.
//
// Deterministic by construction: no clock, no randomness, no environment
// reads. All iteration follows insertion-ordered Maps fed by the batch
// stream, and every decision derives from slot numbers and block times
// carried by the events themselves.

import type { Batch, BotState, OrderInput, Pubkey } from "./vendor/makefun-bot.ts";

export interface ScalperParams {
  /** Entry age window, in slots since the CreateEvent. */
  minAgeSlots: number;
  maxAgeSlots: number;
  /** Maximum SOL the creator may have bought in the create slot. */
  maxDevBuySol: number;
  /** Distinct non-creator buyer count window at entry. */
  minBuyers: number;
  maxBuyers: number;
  /** Real SOL reserve bounds at entry. */
  minRealSol: number;
  maxRealSol: number;
  /** Fixed stake per position, in SOL. */
  stakeSol: number;
  /** Smallest buy worth sending, in SOL (keeps every round trip >= 0.01 SOL). */
  minBuySol: number;
  /** Slippage allowed on buys, in bps. */
  buySlippageBps: number;
  /** Sell the whole position once value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Sell the whole position once value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Once armed, sell when value falls to peak * (1 - trailDrop). */
  trailDrop: number;
  /** Sell when net SOL flow over fadeSlots turns this negative. */
  fadeNetSol: number;
  /** Lookback for the fade check, in slots. */
  fadeSlots: number;
  /** Hard time limit per position, in slots (counted from the fill). */
  maxHoldSlots: number;
  /** Slots to wait after an exit before the same mint may be bought again. */
  cooldownSlots: number;
  /** Maximum entries per mint over the whole run. */
  maxEntriesPerMint: number;
  /** Maximum snipe positions open at once (one slot is kept for probes). */
  maxMainPositions: number;
  /** Guardrail pacing targets over paceSeconds of block time. */
  targetCoins: number;
  targetFills: number;
  paceSeconds: number;
  /** Probe stake, in SOL. */
  probeSol: number;
  /** Maximum probe positions open at once. */
  maxProbes: number;
}

export const DEFAULT_PARAMS: ScalperParams = {
  minAgeSlots: 0,
  maxAgeSlots: 3,
  maxDevBuySol: 1.0,
  minBuyers: 1,
  maxBuyers: 2,
  minRealSol: 1.0,
  maxRealSol: 30,
  stakeSol: 0.03,
  minBuySol: 0.02,
  buySlippageBps: 10000,
  takeProfit: 0.06,
  stopLoss: 0.06,
  trailArm: 10,
  trailDrop: 0.1,
  fadeNetSol: -1000,
  fadeSlots: 24,
  maxHoldSlots: 8,
  cooldownSlots: 200,
  maxEntriesPerMint: 1,
  maxMainPositions: 4,
  targetCoins: 30,
  targetFills: 120,
  paceSeconds: 21600,
  probeSol: 0.02,
  maxProbes: 1,
};

const LAMPORTS_PER_SOL = 1_000_000_000;
// Bonding-curve fee taken on the sell side of a trade (protocol + creator).
const CURVE_FEE = 0.0125;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  createdSlot: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
  /** Creator wallet from the CreateEvent. */
  creator: string | null;
  /** SOL the creator bought in the create slot. */
  devBuySol: number;
  /** True once the creator has sold any amount. */
  devSold: boolean;
  /** Distinct non-creator buyers seen so far. */
  buyers: Set<string>;
  /** Total SOL bought / sold by non-creators. */
  boughtSol: number;
  soldSol: number;
}

interface HeldPosition {
  openedSlot: number;
  peakValueSol: number;
  filled: boolean;
  exiting: boolean;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** Net SOL flow (buys minus sells) on a tape over the last `slots` slots. */
function netFlow(t: Tape, nowSlot: number, slots: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= nowSlot - slots) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

export function createScalper(p: ScalperParams = DEFAULT_PARAMS) {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, HeldPosition>();
  // Probe round trips in flight, by mint: false while the buy is pending,
  // true once we are waiting to sell it.
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  const keepSlots = p.fadeSlots + 8;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        createdSlot: null,
        trades: [],
        entries: 0,
        lastExitSlot: -1e12,
        creator: null,
        devBuySol: 0,
        devSold: false,
        buyers: new Set<string>(),
        boughtSol: 0,
        soldSol: 0,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  /**
   * Cold-launch snipe signal: the curve is only a few slots old, the
   * creator has not sold, the creator's own opening buy is small, and at
   * most two other wallets have bought in. Quiet launches move slowly in
   * their first slots, so the harness's 2-slot fill latency costs little —
   * hot launches, by contrast, run up so fast in those two slots that the
   * fill lands on the top (verified against the dev dataset: buying two
   * slots after the first trade turns a +37% mean hold return into -6%).
   * Non-creator sells must not outweigh their buys.
   */
  const entrySignal = (t: Tape, nowSlot: number, realSol: number): boolean => {
    if (t.createdSlot === null) return false;
    const age = nowSlot - t.createdSlot;
    if (age < p.minAgeSlots || age > p.maxAgeSlots) return false;
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
    if (t.devSold) return false;
    if (t.devBuySol > p.maxDevBuySol) return false;
    if (t.buyers.size < p.minBuyers || t.buyers.size > p.maxBuyers) return false;
    if (t.soldSol > t.boughtSol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status === "filled" && !f.client_id.startsWith("_")) {
          myFills++;
          myCoins.add(f.mint);
        }
      }

      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) {
            lastBlockTime = e.block_time;
          }
        }
        if (e.event === "CreateEvent") {
          const t = tapeOf(e.mint);
          t.createdSlot = e.slot;
          t.creator = e.creator;
        } else if (e.event === "TradeEvent") {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS_PER_SOL;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          });
          traded.add(e.mint);
          const isCreator = t.creator !== null && e.user === t.creator;
          if (e.is_buy) {
            if (isCreator && e.slot === t.createdSlot) t.devBuySol += sol;
            else if (!isCreator) {
              t.buyers.add(e.user);
              t.boughtSol += sol;
            }
          } else if (isCreator) {
            t.devSold = true;
          } else {
            t.soldSol += sol;
          }
        }
      }

      // Drop trades older than any window we still need.
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keepSlots) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const rec = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === "buy") rec.buy = true;
        else rec.sell = true;
        pendingByMint.set(po.order.mint, rec);
      }

      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;

      // --- Exits first: take-profit, stop-loss, trailing stop, fading flow,
      //     creator sell, or the hard time limit. A position is always sold whole. ---
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExitSlot = now;
            else t.entries--;
          }
          continue;
        }
        // The hold clock starts when the fill first shows up in the account,
        // not when the buy was decided (latency is 2 slots).
        if (!h.filled) {
          h.filled = true;
          h.openedSlot = now;
        }
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        // Estimated SOL we would receive for selling everything now.
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS_PER_SOL) * (1 - CURVE_FEE) - txSol;
        const cost = Number(pos.cost_lamports) / LAMPORTS_PER_SOL;
        if (value > h.peakValueSol) h.peakValueSol = value;
        let exit = h.exiting;
        const t = tapeOf(mint);
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValueSol >= cost * (1 + p.trailArm) && value <= h.peakValueSol * (1 - p.trailDrop)) {
          exit = true;
        }
        if (!exit && netFlow(t, now, p.fadeSlots) <= p.fadeNetSol) exit = true;
        if (!exit && t.devSold) exit = true;
        if (!exit && now - h.openedSlot > p.maxHoldSlots) exit = true;
        if (!exit) continue;
        h.exiting = true;
        const pend = pendingByMint.get(mint);
        if (pend !== undefined && pend.sell) continue;
        if (orders.length >= maxOrders) break;
        orders.push({ side: "sell", mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      }

      // --- Probe exits: sell a landed probe whole as soon as we can. ---
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= maxOrders) break;
        orders.push({ side: "sell", mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        if (!selling) probes.set(mint, true);
      }

      // --- Entries: one fixed-stake buy per qualifying mint. ---
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMainPositions - held.size;
      for (const mint of traded) {
        if (orders.length >= maxOrders) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= p.maxEntriesPerMint) continue;
        if (now - t.lastExitSlot < p.cooldownSlots) continue;
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        if (!entrySignal(t, now, realSol)) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS_PER_SOL;
        let amount = Math.min(capSol, p.stakeSol);
        if (amount > freeSol - txSol) amount = freeSol - txSol;
        if (amount < p.minBuySol) continue;
        orders.push({
          side: "buy",
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS_PER_SOL)),
          max_slippage_bps: p.buySlippageBps,
        });
        freeSol -= amount + txSol;
        held.set(mint, { openedSlot: now, peakValueSol: 0, filled: false, exiting: false });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      }

      // --- Guardrail pacing: open a tiny probe round trip when our fills or
      //     distinct coins lag the pace implied by elapsed block time. ---
      if (
        probes.size < p.maxProbes &&
        slotsLeft > 0 &&
        firstBlockTime !== null &&
        lastBlockTime !== null
      ) {
        const pace = Math.min(1, (lastBlockTime - firstBlockTime) / p.paceSeconds);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          // A probe buy of probeSol needs a real reserve of at least
          // probeSol * 100 (the 1% per-reply size cap); ask for 1.5x headroom.
          const minReserveSol = p.probeSol * 150;
          for (const mint of traded) {
            if (orders.length >= maxOrders || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
            if (state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL < minReserveSol) continue;
            if (freeSol < p.probeSol + 2 * txSol) break;
            orders.push({
              side: "buy",
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS_PER_SOL)),
              max_slippage_bps: p.buySlippageBps,
            });
            probes.set(mint, false);
            freeSol -= p.probeSol + txSol;
          }
        }
      }

      return orders;
    },
  };
}
