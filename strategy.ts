// Momentum-confirmed launch sniper for agent-fun/replay/v2 (pump.fun bonding curves).
//
// The hello message fixes the caps (5 open positions, one reply's buys on a mint capped at 1% of
// its real SOL reserve, 16 orders per batch); every batch carries one slot of chain events and the
// fills of orders decided 2 slots earlier. This strategy watches each coin from its CreateEvent,
// reads the opening tape (creator's own buy, distinct other buyers, sell pressure, real SOL in
// the curve) and buys only launches that already show outside demand without a dump in progress.
// Exits are mechanical: take-profit, stop-loss, a trailing stop once in profit, a time stop, an
// instant exit if the creator sells, and a stale exit when trading dies. Pure function of the
// batches: no clock, no randomness, no I/O, so the two grading runs produce identical orders.

import { type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// Entry window and filters.
const MAX_AGE_SLOTS = 5; // decide only while the coin is this young
const MIN_REAL_SOL = 10n * SOL; // 1% cap then allows a >= 0.01 SOL buy (round-trip guardrail)
const MAX_REAL_SOL = 60n * SOL; // later than that the easy multiple is gone
const MAX_DEV_BUY = 3n * SOL / 2n; // a huge creator buy usually means a planned dump
const MIN_BUYERS = 2; // at least one outside wallet already in
const MAX_BUYERS = 8; // a crowd in the first slots is a bundled launch
const MAX_SELL_RATIO_BPS = 1_500; // sold volume at most 25% of bought volume
const MAX_RUNUP_BPS = 10_000; // price at most +150% over the create price
const STAKE = 3n * SOL / 10n; // aim 0.3 SOL per coin, still capped by the 1% rule
const MIN_BUY = SOL / 100n; // 0.01 SOL
const BUY_SLIPPAGE_BPS = 3_000;

// Exit rules, in bps of position cost (value estimated after curve fees).
const TP_BPS = 1_800; // +18%
const SL_BPS = -800; // -8%
const TRAIL_ARM_BPS = 1_200; // trailing arms at +12%
const TRAIL_FALL_BPS = 800; // and exits 8% under the peak value
const MAX_HOLD_SLOTS = 25;
const STALE_SLOTS = 20;

interface Tape {
  createdSlot: number;
  creator: Pubkey;
  devBuy: bigint;
  devSold: boolean;
  buyers: Set<Pubkey>;
  buyVol: bigint;
  sellVol: bigint;
  createPriceNum: bigint; // virtual quote reserves at create
  createPriceDen: bigint; // virtual token reserves at create
  lastTradeSlot: number;
  decided: boolean;
}

interface Held {
  decidedSlot: number;
  peakValue: bigint;
}

export class SniperStrategy {
  readonly #tapes = new Map<Pubkey, Tape>();
  readonly #held = new Map<Pubkey, Held>();
  readonly #bought = new Set<Pubkey>();

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    this.#ingest(batch);
    const orders: OrderInput[] = [];
    this.#exits(state, batch, orders);
    this.#entries(state, batch, orders);
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  }

  #ingest(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        this.#tapes.set(e.mint, {
          createdSlot: e.slot,
          creator: e.creator,
          devBuy: 0n,
          devSold: false,
          buyers: new Set(),
          buyVol: 0n,
          sellVol: 0n,
          createPriceNum: BigInt(e.virtual_quote_reserves),
          createPriceDen: BigInt(e.virtual_token_reserves),
          lastTradeSlot: e.slot,
          decided: false,
        });
      } else if (e.event === 'TradeEvent') {
        const tape = this.#tapes.get(e.mint);
        if (tape === undefined) continue;
        const sol = BigInt(e.sol_amount);
        tape.lastTradeSlot = e.slot;
        if (e.is_buy) {
          tape.buyVol += sol;
          if (e.user === tape.creator) tape.devBuy += sol;
          else tape.buyers.add(e.user);
        } else {
          tape.sellVol += sol;
          if (e.user === tape.creator) tape.devSold = true;
        }
      }
    }
    // Forget tapes that can never be entered or exited again, keeping the map small.
    for (const [mint, tape] of this.#tapes) {
      if (batch.slot - tape.createdSlot > 400 && !this.#held.has(mint)) this.#tapes.delete(mint);
    }
  }

  /** Estimated SOL a full sell returns now: curve math on virtual reserves, less ~1.25% fees. */
  #value(state: BotState, mint: Pubkey, tokens: bigint): bigint {
    const curve = state.curves.get(mint);
    if (curve === undefined || tokens === 0n) return 0n;
    const gross = (tokens * curve.virtual_quote_reserves) / (curve.virtual_token_reserves + tokens);
    return (gross * 9_875n) / 10_000n;
  }

  #exits(state: BotState, batch: Batch, orders: OrderInput[]): void {
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      let held = this.#held.get(mint);
      if (held === undefined) {
        held = { decidedSlot: batch.slot, peakValue: 0n };
        this.#held.set(mint, held);
      }
      const value = this.#value(state, mint, pos.token_amount);
      if (value > held.peakValue) held.peakValue = value;
      const cost = pos.cost_lamports;
      const pnlBps = cost > 0n ? Number(((value - cost) * 10_000n) / cost) : 0;
      const tape = this.#tapes.get(mint);
      const age = batch.slot - held.decidedSlot;
      const trailHit =
        held.peakValue > cost &&
        Number(((held.peakValue - cost) * 10_000n) / cost) >= TRAIL_ARM_BPS &&
        value * 10_000n <= held.peakValue * BigInt(10_000 - TRAIL_FALL_BPS);
      const exit =
        pnlBps >= TP_BPS ||
        pnlBps <= SL_BPS ||
        trailHit ||
        age >= MAX_HOLD_SLOTS ||
        (tape !== undefined && tape.devSold) ||
        (tape !== undefined && batch.slot - tape.lastTradeSlot >= STALE_SLOTS);
      if (!exit) continue;
      if (orders.length >= state.hello.caps.max_orders_per_batch) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      this.#held.delete(mint);
    }
    for (const mint of [...this.#held.keys()]) {
      if (!state.positions.has(mint)) this.#held.delete(mint);
    }
  }

  #entries(state: BotState, batch: Batch, orders: OrderInput[]): void {
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    for (const [mint, tape] of this.#tapes) {
      if (slots <= 0 || orders.length >= caps.max_orders_per_batch) break;
      if (tape.decided || this.#bought.has(mint)) continue;
      const age = batch.slot - tape.createdSlot;
      if (age > MAX_AGE_SLOTS) {
        tape.decided = true;
        continue;
      }
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const real = curve.real_quote_reserves;
      if (real < MIN_REAL_SOL) continue; // wait: the cap cannot fund a guardrail-sized buy yet
      tape.decided = true; // from here the coin gets exactly one decision
      if (real > MAX_REAL_SOL) continue;
      if (tape.devSold || tape.devBuy > MAX_DEV_BUY) continue;
      if (tape.buyers.size < MIN_BUYERS || tape.buyers.size > MAX_BUYERS) continue;
      if (tape.buyVol === 0n || tape.sellVol * 10_000n > tape.buyVol * BigInt(MAX_SELL_RATIO_BPS)) continue;
      // Run-up versus the create price, cross-multiplied to stay in integers.
      const num = curve.virtual_quote_reserves * tape.createPriceDen;
      const den = curve.virtual_token_reserves * tape.createPriceNum;
      if (den === 0n || num * 10_000n > den * BigInt(10_000 + MAX_RUNUP_BPS)) continue;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < STAKE ? cap : STAKE;
      if (amount < MIN_BUY || free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      this.#bought.add(mint);
      this.#held.set(mint, { decidedSlot: batch.slot, peakValue: 0n });
      free -= amount + tx;
      slots -= 1;
    }
  }
}
