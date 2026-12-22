// Clean Hourly Solana paper bot: cross-sectional momentum with a regime-scaled
// gross exposure, speaking agent-fun/bars-replay/v1 directly (hello / batch /
// done as newline JSON on stdin, one reply per batch echoing its seq).
//
// Idea, in one paragraph: every 12 hourly bars, rank the whole universe by a
// multi-horizon momentum score (12h / 24h log returns, lookbacks shortened
// while history is still building so the bot can act from the first hours of a
// 72-bar final window). Hold the top 4, with hysteresis (a held symbol is kept
// while it stays in the top 5, so borderline ranks do not churn fees). Scale
// total exposure by the market regime: the median score across the universe and
// the breadth of positive scores decide how much of the equity is invested at
// all, from about a quarter in a broad selloff to (nearly) fully invested in a
// broad advance, so the bot can beat an equal-weight buy-and-hold both by
// sitting out most of a drawdown and by concentrating in the strongest names
// when the tape is rising. A per-position stop (value 6.5% under cost) cuts
// individual losers between rebalances and puts that symbol on cooldown.
// Orders fill at the next bar's open, so buys are sized against cash actually
// in hand: when a rebalance sells, the replacement buys go out on the next
// batch, once the proceeds have landed. Everything is deterministic: fixed
// iteration order (ties broken by symbol name), no clock, no randomness, no
// network, no dependencies beyond node:readline.

import { createInterface } from 'node:readline';

// ---- strategy constants (chosen ex ante, not fitted to the dev window) ----
// Ranking decisions are deliberately slow (twice a day): at hourly frequency
// most rank changes are noise, and each rotation pays fee + slippage + pool
// impact on both legs, so a 6-bar cadence churns away its own edge.
const REBALANCE_EVERY = 12; // bars between ranking decisions
const FIRST_DECISION = 5; // first tradable-relative bar index we may act on
const HOLD_COUNT = 4; // target number of positions
const KEEP_RANK = 5; // hysteresis: keep a holding while ranked this high
const SCORE_HORIZONS: ReadonlyArray<readonly [number, number]> = [
  [12, 0.4],
  [24, 0.6],
];
const RANK_WEIGHTS = [0.29, 0.26, 0.24, 0.21]; // share of gross, before caps
const BUY_WEIGHT_CAP = 0.245; // stay a hair under the 25% harness cap
const STOP_LOSS = 0.065; // sell a position worth this far under its cost
const COOLDOWN_BARS = 9; // bars before re-buying a stopped-out symbol
const EARLY_GROSS_CAP = 0.55; // scale in: first decision invests at most this
const MAX_SLIPPAGE_BPS = 300; // covers gap + fee-side move + pool impact

// ---- wire shapes (only the fields this bot reads) ----
interface HelloSymbol {
  symbol: string;
  price_scale: number;
  qty_scale: number;
}
interface Hello {
  type: 'hello';
  symbols: HelloSymbol[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  warmup_bars?: number;
}
interface Bar {
  symbol: string;
  c: string;
}
interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}
interface Account {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
}
interface Batch {
  type: 'batch';
  seq: number;
  bars: Bar[];
  account: Account;
}
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ---- state ----
let hello: Hello | null = null;
let warmupBars = 0;
const priceScale = new Map<string, number>();
const closes = new Map<string, number[]>(); // close history per symbol, in USDC
const lastClose = new Map<string, number>();
let cashUnits = 0n;
let equityUnits = 0n;
let positions = new Map<string, { qty: bigint; costUnits: bigint }>();
const cooldownUntil = new Map<string, number>();
let pendingBuys: { want: string[]; gross: number } | null = null;
let ordersSent = 0;

function quoteScaleFactor(): number {
  return 10 ** (hello?.capital.quote_scale ?? 6);
}
function equityUsdc(): number {
  return Number(equityUnits) / quoteScaleFactor();
}
function positionValueUsdc(symbol: string): number {
  const p = positions.get(symbol);
  const px = lastClose.get(symbol);
  if (!p || px === undefined || !hello) return 0;
  const info = hello.symbols.find((s) => s.symbol === symbol);
  if (!info) return 0;
  return (Number(p.qty) / 10 ** info.qty_scale) * px;
}
function heldSymbols(): string[] {
  const eq = equityUsdc();
  return [...positions.keys()].filter((s) => positionValueUsdc(s) > 0.004 * eq);
}

/** Multi-horizon momentum score; horizons shrink to the history available. */
function scoreOf(symbol: string): number | null {
  const hist = closes.get(symbol);
  if (!hist || hist.length < 3) return null;
  const now = hist[hist.length - 1]!;
  let score = 0;
  for (const [horizon, weight] of SCORE_HORIZONS) {
    const back = Math.min(horizon, hist.length - 1);
    const then = hist[hist.length - 1 - back]!;
    if (then <= 0 || now <= 0) return null;
    score += weight * Math.log(now / then);
  }
  return score;
}

function rankUniverse(): { ranked: string[]; scores: Map<string, number> } {
  const scores = new Map<string, number>();
  for (const { symbol } of hello!.symbols) {
    const s = scoreOf(symbol);
    if (s !== null) scores.set(symbol, s);
  }
  const ranked = [...scores.keys()].sort((a, b) => {
    const d = scores.get(b)! - scores.get(a)!;
    return d !== 0 ? d : a < b ? -1 : 1;
  });
  return { ranked, scores };
}

/** Gross exposure from the median score (regime) and breadth of the universe. */
function grossFor(scores: Map<string, number>, relBar: number): number {
  const vals = [...scores.values()].sort((a, b) => a - b);
  if (vals.length === 0) return 0;
  const median = vals[Math.floor(vals.length / 2)]!;
  const breadth = vals.filter((v) => v > 0).length / vals.length;
  let gross: number;
  if (median > 0.012) gross = 1.0;
  else if (median > 0.004) gross = 0.9;
  else if (median > 0) gross = 0.78;
  else if (median > -0.008) gross = 0.52;
  else if (median > -0.02) gross = 0.36;
  else gross = 0.26;
  // Breadth matters as much as the median: a fall shared by the whole
  // universe is a regime to sit out, a rise shared by all of it is not.
  gross *= 0.72 + 0.55 * breadth;
  gross = Math.max(0.25, Math.min(1.0, gross));
  if (relBar < FIRST_DECISION + REBALANCE_EVERY) gross = Math.min(gross, EARLY_GROSS_CAP);
  return gross;
}

/** Target weight per rank: RANK_WEIGHTS scaled to gross, capped, excess redistributed. */
function targetWeights(count: number, gross: number): number[] {
  const cap = Math.min(BUY_WEIGHT_CAP, (hello!.caps.max_weight_bps / 10000) * 0.98);
  const weights = new Array<number>(count).fill(0);
  let remaining = gross;
  let pool = Array.from({ length: count }, (_, i) => i);
  while (pool.length > 0 && remaining > 1e-9) {
    const rawSum = pool.reduce((acc, i) => acc + (RANK_WEIGHTS[i] ?? 0.2), 0);
    const capped = pool.filter((i) => (remaining * (RANK_WEIGHTS[i] ?? 0.2)) / rawSum > cap);
    if (capped.length === 0) {
      for (const i of pool) weights[i] = (remaining * (RANK_WEIGHTS[i] ?? 0.2)) / rawSum;
      break;
    }
    for (const i of capped) {
      weights[i] = cap;
      remaining -= cap;
    }
    pool = pool.filter((i) => !capped.includes(i));
  }
  return weights;
}

function makeBuy(symbol: string, amountUsdc: number, seq: number, idx: number): Order | null {
  const eq = equityUsdc();
  const minNotional = Number(BigInt(hello!.fees.min_notional_quote_units)) / quoteScaleFactor();
  const floor = Math.max(minNotional, 0.008 * eq);
  const room = BUY_WEIGHT_CAP * eq - positionValueUsdc(symbol);
  const cashUsdc = Number(cashUnits) / quoteScaleFactor();
  const amount = Math.min(amountUsdc, room, cashUsdc * 0.999);
  if (!(amount >= floor)) return null;
  const units = BigInt(Math.floor(amount * quoteScaleFactor()));
  if (units <= 0n) return null;
  return {
    side: 'buy',
    client_id: `b${seq}-${idx}`,
    symbol,
    notional_quote_units: units.toString(),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

function makeSell(symbol: string, fraction: number, seq: number, idx: number): Order | null {
  const p = positions.get(symbol);
  if (!p || p.qty <= 0n) return null;
  let qty = fraction >= 1 ? p.qty : BigInt(Math.floor(Number(p.qty) * fraction));
  if (qty <= 0n) return null;
  if (qty > p.qty) qty = p.qty;
  return { side: 'sell', client_id: `s${seq}-${idx}`, symbol, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS };
}

/** Buy the wanted symbols we do not hold yet, sized to their rank weights. */
function buysFor(want: string[], gross: number, seq: number, strictCooldown: boolean): Order[] {
  const eq = equityUsdc();
  const held = heldSymbols();
  const slots = Math.max(0, Math.min(HOLD_COUNT, hello!.caps.max_open_positions) - held.length);
  const coming = want
    .filter((s) => !held.includes(s))
    .filter((s) => !strictCooldown || seq > (cooldownUntil.get(s) ?? -1))
    .slice(0, slots);
  if (coming.length === 0 || eq <= 0) return [];
  const weights = targetWeights(want.length, gross);
  const cashUsdc = Number(cashUnits) / quoteScaleFactor();
  const desired = coming.map((s) => (weights[want.indexOf(s)] ?? gross / HOLD_COUNT) * eq);
  const totalDesired = desired.reduce((a, b) => a + b, 0);
  const scale = totalDesired > cashUsdc * 0.999 ? (cashUsdc * 0.999) / totalDesired : 1;
  const orders: Order[] = [];
  coming.forEach((s, i) => {
    const order = makeBuy(s, desired[i]! * scale, seq, i);
    if (order) orders.push(order);
  });
  return orders;
}

function decide(batch: Batch): Order[] {
  const seq = batch.seq;
  const relBar = seq - warmupBars;
  if (relBar < 0) return []; // warm-up: orders would be rejected, just learn

  // 1) Per-position stop, checked every bar.
  const stops: Order[] = [];
  for (const symbol of heldSymbols()) {
    const p = positions.get(symbol)!;
    const costUsdc = Number(p.costUnits) / quoteScaleFactor();
    if (costUsdc > 0 && positionValueUsdc(symbol) < costUsdc * (1 - STOP_LOSS)) {
      const order = makeSell(symbol, 1, seq, stops.length);
      if (order) {
        stops.push(order);
        cooldownUntil.set(symbol, seq + COOLDOWN_BARS);
      }
    }
  }
  if (stops.length > 0) {
    pendingBuys = null;
    return stops;
  }

  // 2) Replacement buys the bar after a rotation's sells have filled.
  if (pendingBuys) {
    const { want, gross } = pendingBuys;
    pendingBuys = null;
    const orders = buysFor(want, gross, seq, true);
    if (orders.length > 0) return orders;
    // Nothing buyable (cooldowns / cash): fall through to normal logic.
  }

  // 3) Ranking decisions on the rebalance schedule.
  if (relBar < FIRST_DECISION || (relBar - FIRST_DECISION) % REBALANCE_EVERY !== 0) return [];
  const { ranked, scores } = rankUniverse();
  if (ranked.length === 0) return [];
  const gross = grossFor(scores, relBar);
  const want = ranked.slice(0, HOLD_COUNT);
  const held = heldSymbols();
  // Guardrail insurance: if activity has been too low for too long, drop the
  // hysteresis so the book actually rotates toward the current top names.
  const keepRank = relBar >= 30 && ordersSent < 10 ? HOLD_COUNT : KEEP_RANK;
  // Anti-whipsaw margin: rotate out of a holding only when it has genuinely
  // fallen behind the weakest name we would buy instead, not on a coin flip
  // of ranks in a flat tape. The exception is a holding outside the target
  // set whose own score is deeply negative: that one goes regardless.
  const cutoffScore = scores.get(ranked[HOLD_COUNT - 1]!) ?? 0;
  const keepers = held.filter((s) => {
    const rank = ranked.indexOf(s);
    if (rank < 0) return false;
    if (rank < HOLD_COUNT) return true;
    const own = scores.get(s) ?? 0;
    if (rank < keepRank && own > -0.03) return true;
    return own > cutoffScore - 0.004 && own > -0.03;
  });
  const sells: Order[] = [];
  for (const symbol of held) {
    if (!keepers.includes(symbol)) {
      const order = makeSell(symbol, 1, seq, sells.length);
      if (order) sells.push(order);
    }
  }
  if (sells.length > 0) {
    pendingBuys = { want, gross };
    return sells;
  }

  const coming = buysFor(want, gross, seq, true);
  if (coming.length > 0) return coming;

  // 4) No rotation: top up toward the regime gross if exposure lags it badly
  //    (e.g. after the early scale-in cap lifts, or cash piled up from a stop).
  const eq = equityUsdc();
  if (eq <= 0) return [];
  const exposure = held.reduce((acc, s) => acc + positionValueUsdc(s), 0) / eq;
  const lagThreshold = relBar >= 30 && ordersSent < 10 ? 0.08 : 0.18;
  if (exposure < gross - lagThreshold && held.length > 0) {
    const weights = targetWeights(want.length, gross);
    const orders: Order[] = [];
    for (const symbol of ranked) {
      if (!held.includes(symbol)) continue;
      const target = (weights[want.indexOf(symbol)] ?? 0) * eq;
      const add = target - positionValueUsdc(symbol);
      if (add > 0.015 * eq) {
        const order = makeBuy(symbol, add, seq, orders.length);
        if (order) orders.push(order);
      }
    }
    return orders;
  }
  return [];
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type?: string };
    if (msg.type === 'hello') {
      hello = msg as unknown as Hello;
      warmupBars = hello.warmup_bars ?? 0;
      for (const s of hello.symbols) {
        priceScale.set(s.symbol, s.price_scale);
        closes.set(s.symbol, []);
      }
      cashUnits = BigInt(hello.capital.quote_units);
      equityUnits = cashUnits;
    } else if (msg.type === 'batch' && hello) {
      const batch = msg as unknown as Batch;
      for (const bar of batch.bars) {
        const scale = priceScale.get(bar.symbol);
        if (scale === undefined) continue;
        const px = Number(BigInt(bar.c)) / 10 ** scale;
        closes.get(bar.symbol)!.push(px);
        lastClose.set(bar.symbol, px);
      }
      cashUnits = BigInt(batch.account.cash_quote_units);
      equityUnits = BigInt(batch.account.equity_quote_units);
      positions = new Map(
        batch.account.positions.map((p) => [p.symbol, { qty: BigInt(p.qty), costUnits: BigInt(p.cost_quote_units) }]),
      );
      let orders = decide(batch);
      const cap = hello.caps.max_orders_per_bar;
      if (orders.length > cap) orders = orders.slice(0, cap);
      ordersSent += orders.length;
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      break;
    }
  }
}

await main();
