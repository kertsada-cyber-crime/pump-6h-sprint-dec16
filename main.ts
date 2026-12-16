// DipTrail + Rider — a paper-trading bot for the pump.fun 6H sprint.
//
// Idea in one paragraph: most new bonding curves bleed slowly after their
// first push, so the bot only steps in after a sharp pullback that still has
// real buyers behind it, then gets out fast on a tight stop, a tight trail,
// or a short clock. The one exception is a curve that is actually growing
// toward graduation: once its real reserves are deep and the trade is green,
// the bot loosens the trail and the clock so a slow runner is not shaken
// out by noise. A tiny probe trade keeps the round-trip count above the
// guardrail floor when the main rule goes quiet.
//
// The bot talks to the harness through the vendor shim (vendor/makefun-bot.ts)
// and never touches the clock, the environment, or randomness, so a run is
// fully deterministic.

import {
  runBot,
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
} from "./vendor/makefun-bot.ts";

// ---------------------------------------------------------------- tuning
// Entry: the price must fall this far from its recent peak ...
const DIP_DROP_BPS = 1200; // 12%
// ... inside a window this long.
const DIP_WINDOW_SLOTS = 10;
// ... while this many distinct buyers are active ...
const MIN_BUYERS = 5;
// ... inside a window this long, with positive net flow.
const BUYER_WINDOW_SLOTS = 5;
// A curve must be at least this old before it can be bought.
const MIN_AGE_SLOTS = 30;
// ... and hold at least this much real SOL.
const MIN_REAL_RESERVE = 5n * LAMPORTS_PER_SOL; // 5 SOL
// Size of one entry; the harness also caps every buy at 1% of real reserves.
const BUY_LAMPORTS = 80_000_000n; // 0.08 SOL
// Exit: sell when the position is worth this share of what it cost ...
const STOP_KEEP_BPS = 9700; // -3%
// ... or this share of its best value so far ...
const TRAIL_KEEP_BPS = 9600; // -4%
// ... or when it has been held this long.
const MAX_HOLD_SLOTS = 120;
// Rider: a position is a runner when real reserves reach this ...
const RIDER_MIN_REAL = 25n * LAMPORTS_PER_SOL; // 25 SOL
// ... and it is in profit. A runner gets a much wider trail ...
const RIDER_TRAIL_KEEP_BPS = 7500; // -25% from peak
// ... and a much longer clock.
const RIDER_HOLD_SLOTS = 5000;
// Guardrail probe: a tiny buy on the deepest untouched curve, sold at once,
// used only while the round-trip count is behind pace.
const PROBE_LAMPORTS = 20_000_000n; // 0.02 SOL
const PROBE_TARGET_ROUNDS = 20;
const PROBE_AFTER_SLOTS = 30_000;
const PROBE_COOLDOWN_SLOTS = 5_000;
// Pace the guardrail is judged by: one round trip per this many slots
// (20 round trips over the ~400k-slot window). A probe fires only while the
// count is behind that pace, not merely while it is under the total.
const PROBE_PACE_SLOTS = 20_000;
// How much worse than the decision-time quote a fill may be.
const SLIPPAGE_BPS = 1000;

// ---------------------------------------------------------------- per-coin notes
interface PricePoint {
  slot: number;
  quote: bigint; // virtual SOL reserves after the trade
  token: bigint; // virtual token reserves after the trade
}

interface FlowTick {
  slot: number;
  user: string;
  buy: boolean;
  sol: bigint;
}

interface CoinNote {
  bornSlot: number | null; // slot of the CreateEvent, null if unseen
  touched: boolean; // we already bought (or probed) this mint
  prices: PricePoint[];
  flow: FlowTick[];
}

// ---------------------------------------------------------------- open trades
interface OpenTrade {
  mint: string;
  enteredSlot: number; // slot the fill first showed up in the account
  costLamports: bigint;
  peakProceeds: bigint; // best estimated sale value so far
  probe: boolean; // guardrail probe: sold as soon as it lands
}

const coins = new Map<string, CoinNote>();
const openTrades = new Map<string, OpenTrade>();

let startSlot = -1;
let roundTripsDone = 0;
let lastProbeSlot = -1;
let probeBuyId: string | null = null;
let probeMint: string | null = null;
let probeSerial = 0;

function noteFor(mint: string): CoinNote {
  let note = coins.get(mint);
  if (note === undefined) {
    note = { bornSlot: null, touched: false, prices: [], flow: [] };
    coins.set(mint, note);
  }
  return note;
}

// Is price a above price b? Prices are quote/token ratios, compared exactly
// by cross-multiplication so no float ever decides a trade.
function priceAbove(a: PricePoint, b: PricePoint): boolean {
  return a.quote * b.token > b.quote * a.token;
}

// What selling `tokens` would bring back right now, by the constant-product
// curve, net of the curve fees the fill itself pays (protocol + creator bps
// from hello). The harness fills sells with the same maths.
function saleValue(state: BotState, mint: string, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (curve === undefined || tokens <= 0n) return 0n;
  const x = curve.virtual_token_reserves;
  const y = curve.virtual_quote_reserves;
  if (x <= 0n || y <= 0n) return 0n;
  const gross = (y * tokens) / (x + tokens);
  const feeBps =
    BigInt(state.hello.fees.protocol_bps_fallback) +
    BigInt(state.hello.fees.creator_bps_fallback);
  return gross - (gross * feeBps) / 10000n;
}

// ---------------------------------------------------------------- the batch loop
function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (startSlot < 0) startSlot = batch.slot;
  const orders: OrderInput[] = [];
  const maxPositions = state.hello.caps.max_open_positions;
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const txFee = state.txFeeLamports();
  let freeCash = state.freeCashLamports();
  let buysPlanned = 0;

  // --- 1. Take in this batch's events. -------------------------------
  const traded = new Set<string>();
  for (const event of batch.events) {
    if (event.event === "CreateEvent") {
      const note = noteFor(event.mint);
      note.bornSlot = event.slot;
      note.prices.push({
        slot: event.slot,
        quote: BigInt(event.virtual_quote_reserves),
        token: BigInt(event.virtual_token_reserves),
      });
    } else if (event.event === "TradeEvent") {
      const note = noteFor(event.mint);
      note.prices.push({
        slot: event.slot,
        quote: BigInt(event.virtual_quote_reserves),
        token: BigInt(event.virtual_token_reserves),
      });
      note.flow.push({
        slot: event.slot,
        user: event.user,
        buy: event.is_buy,
        sol: BigInt(event.sol_amount),
      });
      // Keep only the points the dip and buyer windows can still see.
      while (note.prices.length > 0 && note.prices[0].slot < batch.slot - DIP_WINDOW_SLOTS) {
        note.prices.shift();
      }
      while (note.flow.length > 0 && note.flow[0].slot < batch.slot - BUYER_WINDOW_SLOTS) {
        note.flow.shift();
      }
      traded.add(event.mint);
    }
  }

  // --- 2. Reconcile open trades with the account. --------------------
  // A position that shows up here was filled two slots after we ordered it.
  for (const [mint, holding] of state.positions) {
    const trade = openTrades.get(mint);
    const value = saleValue(state, mint, holding.token_amount);
    if (trade === undefined) {
      openTrades.set(mint, {
        mint,
        enteredSlot: batch.slot,
        costLamports: holding.cost_lamports,
        peakProceeds: value,
        probe: mint === probeMint,
      });
      if (mint === probeMint) probeBuyId = null;
    } else if (value > trade.peakProceeds) {
      trade.peakProceeds = value;
    }
  }
  // A trade that is gone was sold, flattened, or completed: one round trip.
  for (const mint of [...openTrades.keys()]) {
    if (!state.positions.has(mint)) {
      openTrades.delete(mint);
      roundTripsDone += 1;
      if (mint === probeMint) probeMint = null;
    }
  }
  // A probe buy that never filled frees the probe slot again.
  if (probeBuyId !== null) {
    for (const fill of batch.fills) {
      if (fill.client_id === probeBuyId && fill.status !== "filled") {
        probeBuyId = null;
        probeMint = null;
      }
    }
  }

  const hasPendingSell = (mint: string): boolean => {
    for (const pending of state.pending.values()) {
      if (pending.order.side === "sell" && pending.order.mint === mint) return true;
    }
    return false;
  };

  // --- 3. Exits first: a freeing slot can be reused two slots later. --
  for (const trade of openTrades.values()) {
    if (orders.length >= maxOrders) break;
    const curve = state.curves.get(trade.mint);
    if (curve === undefined || curve.complete) continue;
    if (hasPendingSell(trade.mint)) continue;
    const holding = state.positions.get(trade.mint);
    if (holding === undefined) continue;
    const value = saleValue(state, trade.mint, holding.token_amount);

    // A probe is sold the moment it lands, whatever the price did.
    if (trade.probe) {
      orders.push({
        side: "sell",
        mint: trade.mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      continue;
    }

    const isRunner =
      curve.real_quote_reserves >= RIDER_MIN_REAL && value > trade.costLamports;
    const keepBps = isRunner ? RIDER_TRAIL_KEEP_BPS : TRAIL_KEEP_BPS;
    const holdLimit = isRunner ? RIDER_HOLD_SLOTS : MAX_HOLD_SLOTS;
    const stopped =
      !isRunner && value * 10000n <= trade.costLamports * BigInt(STOP_KEEP_BPS);
    const trailed = value * 10000n <= trade.peakProceeds * BigInt(keepBps);
    const stale = batch.slot - trade.enteredSlot >= holdLimit;
    if (stopped || trailed || stale) {
      orders.push({
        side: "sell",
        mint: trade.mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
    }
  }

  // --- 4. Entries: dip + buyers + age + reserves. --------------------
  const roomLeft = (): boolean =>
    state.committedPositionCount() + buysPlanned < maxPositions;
  if (roomLeft()) {
    for (const mint of traded) {
      if (!roomLeft() || orders.length >= maxOrders) break;
      const note = coins.get(mint);
      const curve = state.curves.get(mint);
      if (note === undefined || curve === undefined || curve.complete) continue;
      if (note.touched) continue;
      if (note.bornSlot === null || batch.slot - note.bornSlot < MIN_AGE_SLOTS) continue;
      if (curve.real_quote_reserves < MIN_REAL_RESERVE) continue;

      // Dip: the latest price must sit at least 12% under the window peak.
      if (note.prices.length < 2) continue;
      const latest = note.prices[note.prices.length - 1];
      let peak = note.prices[0];
      for (const point of note.prices) {
        if (priceAbove(point, peak)) peak = point;
      }
      const dipped =
        latest.quote * peak.token * 10000n <=
        peak.quote * latest.token * BigInt(10000 - DIP_DROP_BPS);
      if (!dipped) continue;

      // Buyers: enough distinct buyers, and more SOL flowing in than out.
      const buyers = new Set<string>();
      let netFlow = 0n;
      for (const tick of note.flow) {
        if (tick.buy) {
          buyers.add(tick.user);
          netFlow += tick.sol;
        } else {
          netFlow -= tick.sol;
        }
      }
      if (buyers.size < MIN_BUYERS || netFlow <= 0n) continue;

      // Size: 0.08 SOL, capped at 1% of real reserves, paid from free cash.
      const cap = state.maxBuyLamports(mint);
      const size = BUY_LAMPORTS < cap ? BUY_LAMPORTS : cap;
      if (size <= 0n || freeCash < size + txFee) continue;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: size,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      note.touched = true;
      freeCash -= size + txFee;
      buysPlanned += 1;
    }
  }

  // --- 5. Guardrail probe: keep the round-trip pace above the floor. --
  const paceDue = Math.floor((batch.slot - startSlot) / PROBE_PACE_SLOTS);
  if (
    probeBuyId === null &&
    probeMint === null &&
    roundTripsDone < paceDue &&
    roundTripsDone < PROBE_TARGET_ROUNDS &&
    batch.slot >= startSlot + PROBE_AFTER_SLOTS &&
    batch.slot - lastProbeSlot >= PROBE_COOLDOWN_SLOTS &&
    roomLeft() &&
    orders.length < maxOrders
  ) {
    let bestMint: string | null = null;
    let bestReserve = 0n;
    for (const [mint, curve] of state.curves) {
      if (curve.complete) continue;
      const note = coins.get(mint);
      if (note !== undefined && note.touched) continue;
      if (openTrades.has(mint)) continue;
      if (curve.real_quote_reserves > bestReserve) {
        bestReserve = curve.real_quote_reserves;
        bestMint = mint;
      }
    }
    if (bestMint !== null) {
      const cap = state.maxBuyLamports(bestMint);
      const size = PROBE_LAMPORTS < cap ? PROBE_LAMPORTS : cap;
      if (size > 0n && freeCash >= size + txFee) {
        probeSerial += 1;
        const id = `probe-${probeSerial}`;
        orders.push({
          side: "buy",
          mint: bestMint,
          quote_lamports: size,
          max_slippage_bps: SLIPPAGE_BPS,
          client_id: id,
        });
        const note = noteFor(bestMint);
        note.touched = true;
        probeBuyId = id;
        probeMint = bestMint;
        lastProbeSlot = batch.slot;
        freeCash -= size + txFee;
        buysPlanned += 1;
      }
    }
  }

  return orders;
}

function onDone(state: BotState): void {
  console.error(
    `done: cash=${state.cash} roundTrips=${roundTripsDone} ` +
      `open=${state.positions.size}`,
  );
}

await runBot({ onBatch, onDone });
