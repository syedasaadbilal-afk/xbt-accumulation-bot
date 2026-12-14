import type { DatabaseSyncLike } from "../db/types.js";
import type { ExchangeClient } from "./client.js";
import type { NeoxaConfig, NeoxaStore } from "./store.js";
import { DEFAULT_WALL, priceAboveWall } from "./walls.js";

/**
 * Wick ladder: a second pot (default 40% of the unspent budget) that rests
 * post-only bids a few percent below a reference price, to catch wicks.
 * The DCA pot (default 60%) is the drawdown DCA that already exists.
 *
 * Pot rules:
 *  - a deposit (budget increase) splits dcaSharePct / rest between the pots;
 *  - when the DCA pot runs out, the ladder's remaining money is resplit
 *    dcaSharePct to DCA, the rest stays in the ladder (one way: never DCA -> ladder);
 *  - when the ladder runs out nothing moves from DCA until the next deposit.
 */
export interface LadderConfig {
  enabled: boolean;
  /** Share of unspent budget that goes to the DCA pot, percent. */
  dcaSharePct: number;
  /** Bid depths below the reference, percent (each level gets an equal share of the ladder pot). */
  levelsPct: number[];
  /** The ladder resets at every candle close of this size: unfilled bids are cancelled and re-placed from the last closed candle's close. 1, 4 or 24 hours. */
  resetHours: number;
  /** Rest one tick above a real bid wall (DCA bid and each ladder level) instead of at a fixed distance / the best bid. */
  joinWall?: boolean;
  /** Minimum size (XBT) of a bid to count as a wall. */
  wallMinXbt?: number;
  /** How far below the best bid (percent) the DCA bid may sit to join a wall. */
  wallMaxDistPct?: number;
}

export interface LadderOrder {
  id: string;
  level: number;
  price: number;
  qty: number;
  placedAt: number;
}

export interface LadderState {
  /** Pots (BTC, cumulative allocations incl. what is already spent). null until first initialised. */
  potDca: number | null;
  potLadder: number | null;
  ladderSpentBtc: number;
  ladderBoughtXbt: number;
  refPrice: number | null;
  refSetAt: number | null;
  /** Index of the reset period the current reference belongs to. */
  refBar: number | null;
  orders: LadderOrder[];
  rebalancePending: boolean;
  lastRebalanceAt: number | null;
}

export const DEFAULT_LADDER_CONFIG: LadderConfig = {
  enabled: false,
  dcaSharePct: 60,
  levelsPct: [2, 3.5, 5],
  resetHours: 4,
};

export const EMPTY_LADDER_STATE: LadderState = {
  potDca: null,
  potLadder: null,
  ladderSpentBtc: 0,
  ladderBoughtXbt: 0,
  refPrice: null,
  refSetAt: null,
  refBar: null,
  orders: [],
  rebalancePending: false,
  lastRebalanceAt: null,
};

const DAY_MS = 24 * 3600_000;
const EPS = 1e-12;

export class LadderStore {
  constructor(private readonly db: DatabaseSyncLike) {}

  private row() {
    return this.db.prepare("SELECT config_json, state_json FROM neoxa_ladder WHERE id = 1").get() as
      | { config_json: string; state_json: string }
      | undefined;
  }

  getConfig(): LadderConfig {
    try {
      const p = JSON.parse(this.row()?.config_json ?? "{}") as Partial<LadderConfig>;
      const levels = Array.isArray(p.levelsPct) ? p.levelsPct.filter((x) => typeof x === "number" && x > 0 && x < 50) : [];
      return {
        enabled: p.enabled === true,
        dcaSharePct: typeof p.dcaSharePct === "number" && p.dcaSharePct >= 0 && p.dcaSharePct <= 100 ? p.dcaSharePct : DEFAULT_LADDER_CONFIG.dcaSharePct,
        levelsPct: levels.length > 0 ? levels : [...DEFAULT_LADDER_CONFIG.levelsPct],
        resetHours: p.resetHours === 1 || p.resetHours === 4 || p.resetHours === 24 ? p.resetHours : DEFAULT_LADDER_CONFIG.resetHours,
        joinWall: p.joinWall === true,
        wallMinXbt: typeof p.wallMinXbt === "number" && p.wallMinXbt > 0 ? p.wallMinXbt : DEFAULT_WALL.minXbt,
        wallMaxDistPct: typeof p.wallMaxDistPct === "number" && p.wallMaxDistPct > 0 && p.wallMaxDistPct <= 10 ? p.wallMaxDistPct : DEFAULT_WALL.maxDistPct,
      };
    } catch {
      return { ...DEFAULT_LADDER_CONFIG, levelsPct: [...DEFAULT_LADDER_CONFIG.levelsPct] };
    }
  }

  getState(): LadderState {
    try {
      const p = JSON.parse(this.row()?.state_json ?? "{}") as Partial<LadderState>;
      return { ...EMPTY_LADDER_STATE, ...p, orders: Array.isArray(p.orders) ? p.orders : [] };
    } catch {
      return { ...EMPTY_LADDER_STATE };
    }
  }

  setConfig(c: LadderConfig): void {
    this.write(JSON.stringify(c), JSON.stringify(this.getState()));
  }

  setState(s: LadderState): void {
    this.write(JSON.stringify(this.getConfig()), JSON.stringify(s));
  }

  private write(configJson: string, stateJson: string): void {
    this.db
      .prepare(
        `INSERT INTO neoxa_ladder (id, config_json, state_json, updated_at) VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json, state_json = excluded.state_json, updated_at = excluded.updated_at`
      )
      .run(configJson, stateJson, Date.now());
  }
}

/** The DCA pot's total allocation (BTC), or the whole budget when the ladder is off. Used by the DCA planner as its budget. */
export function dcaBudget(cfg: NeoxaConfig, ladderCfg: LadderConfig, ls: LadderState): number {
  if (!ladderCfg.enabled || ls.potDca === null) return cfg.budgetBtc;
  return ls.potDca;
}

/** Pure pot bookkeeping: initialise on first use, split deposits, shrink on budget cuts. */
export function syncPots(params: { cfg: NeoxaConfig; ladderCfg: LadderConfig; ls: LadderState; dcaSpentBtc: number }): LadderState {
  const { cfg, ladderCfg, ls, dcaSpentBtc } = params;
  const share = ladderCfg.dcaSharePct / 100;
  if (ls.potDca === null || ls.potLadder === null) {
    const unspent = Math.max(0, cfg.budgetBtc - dcaSpentBtc - ls.ladderSpentBtc);
    return { ...ls, potDca: dcaSpentBtc + unspent * share, potLadder: ls.ladderSpentBtc + unspent * (1 - share) };
  }
  const total = ls.potDca + ls.potLadder;
  const delta = cfg.budgetBtc - total;
  if (delta > EPS) {
    return { ...ls, potDca: ls.potDca + delta * share, potLadder: ls.potLadder + delta * (1 - share) };
  }
  if (delta < -EPS) {
    // Budget lowered: take it from the ladder's unspent money first, then the DCA pot's.
    let cut = -delta;
    const ladderFree = Math.max(0, ls.potLadder - ls.ladderSpentBtc);
    const fromLadder = Math.min(cut, ladderFree);
    cut -= fromLadder;
    const dcaFree = Math.max(0, ls.potDca - dcaSpentBtc);
    const fromDca = Math.min(cut, dcaFree);
    return { ...ls, potLadder: ls.potLadder - fromLadder, potDca: ls.potDca - fromDca };
  }
  return ls;
}

/** One-way rebalance: resplit the ladder's remaining money, dcaSharePct of it moving to the DCA pot. */
export function rebalanceToDca(params: { ladderCfg: LadderConfig; ls: LadderState; now: number }): LadderState {
  const { ladderCfg, ls, now } = params;
  if (ls.potLadder === null || ls.potDca === null) return ls;
  const remaining = Math.max(0, ls.potLadder - ls.ladderSpentBtc);
  const move = remaining * (ladderCfg.dcaSharePct / 100);
  return { ...ls, potDca: ls.potDca + move, potLadder: ls.potLadder - move, rebalancePending: false, lastRebalanceAt: now };
}

export interface LadderTickResult {
  action: "off" | "idle" | "placed" | "waiting" | "repriced" | "rebalanced" | "would_place" | "error";
  detail: string;
}

const INTERVAL: Record<number, string> = { 1: "1h", 4: "4h", 24: "1d" };

/** Close of the last fully closed candle before barStartMs; falls back to the best bid if candles are unavailable. */
async function lastClose(client: ExchangeClient, pair: string, hours: number, barStartMs: number, fallback: number): Promise<number> {
  try {
    const candles = await client.getCandles(pair, INTERVAL[hours] ?? "4h", 6);
    const closed = candles
      .map((c) => ({ start: c.time > 1e12 ? c.time : c.time * 1000, close: c.close }))
      .filter((c) => c.start < barStartMs && c.close > 0)
      .sort((x, y) => x.start - y.start);
    return closed.length > 0 ? (closed[closed.length - 1] as { close: number }).close : fallback;
  } catch {
    return fallback;
  }
}

function floorTo(x: number, digits: number): number {
  const m = 10 ** digits;
  return Math.floor(x * m + 1e-9) / m;
}

/**
 * One ladder tick. Runs after the DCA tick. Never places an order unless
 * the main bot is enabled and LIVE (DRY_RUN only reports).
 */
export async function runLadderTick(params: {
  client: ExchangeClient;
  store: NeoxaStore;
  ladder: LadderStore;
  now?: number;
  /** Effective budget (wallet mode); defaults to the configured budget. */
  budgetBtc?: number;
}): Promise<LadderTickResult> {
  const { client, store, ladder } = params;
  const now = params.now ?? Date.now();
  const cfg = params.budgetBtc !== undefined ? { ...store.getConfig(), budgetBtc: params.budgetBtc } : store.getConfig();
  const lc = ladder.getConfig();
  let ls = ladder.getState();

  try {
    if (!lc.enabled && ls.orders.length === 0) return { action: "off", detail: "ladder off" };

    // ---- settle orders that left the active list ----
    if (ls.orders.length > 0) {
      const active = await client.getActiveOrders(cfg.pair);
      const activeIds = new Set(active.map((o) => o.order_id));
      const gone = ls.orders.filter((o) => !activeIds.has(o.id));
      if (gone.length > 0) {
        const hist = await client.getOrderHistory(100);
        const keep: LadderOrder[] = [];
        let spent = ls.ladderSpentBtc;
        let bought = ls.ladderBoughtXbt;
        for (const o of gone) {
          const h = hist.find((x) => x.order_id === o.id);
          if (!h && now - o.placedAt < 10 * 60_000) {
            keep.push(o); // propagation lag: retry next tick rather than lose a fill
            continue;
          }
          const filled = h?.quantity_filled ?? 0;
          spent += filled * o.price;
          bought += filled;
          store.logOrder({
            orderId: o.id, placedAt: o.placedAt, pair: cfg.pair, price: o.price, quantity: o.qty,
            filled, status: h?.status ?? "closed", tier: null, note: `ladder -${lc.levelsPct[o.level] ?? "?"}%`,
          });
        }
        ls = { ...ls, ladderSpentBtc: spent, ladderBoughtXbt: bought, orders: [...ls.orders.filter((o) => activeIds.has(o.id)), ...keep] };
        ladder.setState(ls);
      }
    }

    const killed = !cfg.enabled || !lc.enabled;
    if (killed) {
      // Cancel but keep tracking: the settle step above books any fill once the order leaves the active list.
      for (const o of ls.orders) await client.cancelOrder(o.id).catch(() => undefined);
      return { action: "off", detail: !lc.enabled ? "ladder off" : "bot disabled: ladder orders cancelled" };
    }

    const dcaSpent = store.getState().spentBtc;
    const synced = syncPots({ cfg, ladderCfg: lc, ls, dcaSpentBtc: dcaSpent });
    if (synced !== ls) {
      ls = synced;
      ladder.setState(ls);
    }

    const [pairInfo, book, balances] = await Promise.all([client.getPairInfo(cfg.pair), client.getOrderBook(cfg.pair, lc.joinWall ? 40 : 10), client.getBalances()]);
    if (pairInfo.tradingPaused) return { action: "idle", detail: "trading paused on this pair" };
    const bestBid = book.bids[0]?.price ?? 0;
    const bestAsk = book.asks[0]?.price ?? 0;
    if (bestBid <= 0 || bestAsk <= 0) return { action: "idle", detail: "no two-sided book" };

    // ---- DCA pot empty? -> flag a one-way rebalance (at most once a day) ----
    const dcaRemaining = (ls.potDca ?? 0) - dcaSpent;
    const minBtc = pairInfo.minQuantity * bestBid;
    if (!ls.rebalancePending && dcaRemaining < minBtc && (ls.potLadder ?? 0) - ls.ladderSpentBtc > minBtc * 2 && (ls.lastRebalanceAt === null || now - ls.lastRebalanceAt >= DAY_MS)) {
      ls = { ...ls, rebalancePending: true };
      ladder.setState(ls);
    }
    if (ls.rebalancePending) {
      if (ls.orders.length > 0) {
        if (cfg.mode === "LIVE") for (const o of ls.orders) await client.cancelOrder(o.id).catch(() => undefined);
        return { action: "waiting", detail: "rebalance: cancelling ladder orders first" };
      }
      ls = rebalanceToDca({ ladderCfg: lc, ls, now });
      ladder.setState(ls);
      return { action: "rebalanced", detail: `DCA pot ${ls.potDca?.toFixed(8)} BTC, ladder pot ${ls.potLadder?.toFixed(8)} BTC` };
    }

    // ---- reference price: reset at every candle close (default 4h) ----
    const barMs = lc.resetHours * 3600_000;
    const bar = Math.floor(now / barMs);
    const newBar = ls.refBar !== bar;
    if (ls.orders.length > 0 && newBar) {
      // Cancel, keep tracking; the settle step books fills, and the next tick re-anchors once the orders are gone.
      if (cfg.mode === "LIVE") for (const o of ls.orders) await client.cancelOrder(o.id).catch(() => undefined);
      return { action: "repriced", detail: `ladder reset at ${lc.resetHours}h close: cancelling ${ls.orders.length} bids` };
    }
    if (ls.refPrice === null || newBar) {
      ls = { ...ls, refPrice: await lastClose(client, cfg.pair, lc.resetHours, bar * barMs, bestBid), refSetAt: now, refBar: bar };
      ladder.setState(ls);
    }
    // Never anchor above the current best bid: a bid at or above the market is a market-chasing buy, not a wick catcher.
    const ref = Math.min(ls.refPrice as number, bestBid);

    // ---- place missing levels ----
    const missing = lc.levelsPct.map((_, i) => i).filter((i) => !ls.orders.some((o) => o.level === i));
    if (missing.length === 0) return { action: "waiting", detail: `${ls.orders.length} ladder bids resting (ref ${ref})` };

    const committed = ls.orders.reduce((a, o) => a + o.price * o.qty, 0);
    const free = Math.max(0, (ls.potLadder ?? 0) - ls.ladderSpentBtc - committed);
    // The exchange balance is shared with the DCA: the ladder may only use its own share of what is actually free,
    // and splits that evenly across the missing levels (so a short float never starves just the deepest level).
    const share = lc.dcaSharePct / 100;
    let btcAvail = (balances["BTC"]?.available ?? 0) * 0.998;
    const usable = Math.min(free, btcAvail * (1 - share));
    const perLevel = usable / missing.length;
    const newOrders: LadderOrder[] = [];
    const notes: string[] = [];
    for (const level of missing) {
      let price = floorTo(ref * (1 - (lc.levelsPct[level] as number) / 100), pairInfo.pricePrecision);
      if (price >= bestAsk) price = floorTo(bestAsk * 0.999, pairInfo.pricePrecision);
      if (lc.joinWall) {
        // Snap to one tick above the wall nearest this level (within 0.5% of its target), never above the best bid.
        const w = priceAboveWall({
          bids: book.bids,
          minXbt: lc.wallMinXbt ?? DEFAULT_WALL.minXbt,
          lo: price * 0.995,
          hi: price * 1.005,
          tick: 10 ** -pairInfo.pricePrecision,
          cap: Math.min(bestBid, bestAsk * 0.999),
          prefer: "near",
          target: price,
        });
        if (w !== null && w > 0) price = floorTo(w, pairInfo.pricePrecision);
      }
      if (price <= 0) continue;
      const btc = Math.min(perLevel, btcAvail);
      let qty = floorTo(btc / price, pairInfo.quantityPrecision);
      if (qty < pairInfo.minQuantity) continue;
      if (cfg.mode !== "LIVE") {
        notes.push(`${qty} @ ${price}`);
        continue;
      }
      const order = await client.placeOrder({ pair: cfg.pair, side: "buy", quantity: qty, price, postOnly: true });
      btcAvail -= qty * price;
      newOrders.push({ id: order.order_id, level, price, qty, placedAt: now });
      store.logOrder({ orderId: order.order_id, placedAt: now, pair: cfg.pair, price, quantity: qty, filled: order.quantity_filled ?? 0, status: order.status ?? "open", tier: null, note: `ladder -${lc.levelsPct[level]}%` });
    }
    if (cfg.mode !== "LIVE") return { action: notes.length ? "would_place" : "idle", detail: notes.length ? `[DRY_RUN] would rest ladder bids: ${notes.join(", ")}` : "ladder pot too small for a minimum order" };
    if (newOrders.length === 0) return { action: "idle", detail: "ladder pot or balance too small for a minimum order" };
    ls = { ...ls, orders: [...ls.orders, ...newOrders] };
    ladder.setState(ls);
    return { action: "placed", detail: `ladder: ${newOrders.map((o) => `${o.qty} @ ${o.price}`).join(", ")}` };
  } catch (err) {
    return { action: "error", detail: err instanceof Error ? err.message : String(err) };
  }
}
