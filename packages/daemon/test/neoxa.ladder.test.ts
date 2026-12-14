import { beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/connection.js";
import { applyMigrations } from "../src/db/migrate.js";
import { NeoxaStore } from "../src/neoxa/store.js";
import { DEFAULT_LADDER_CONFIG, EMPTY_LADDER_STATE, LadderStore, rebalanceToDca, runLadderTick, syncPots } from "../src/neoxa/ladder.js";
import type { ExchangeClient, NeoxaOrder } from "../src/neoxa/client.js";

const cfgBase = { enabled: true, mode: "LIVE" as const, pair: "XBT/BTC", budgetBtc: 1, chunkXbt: 100, postOnly: true, tiers: [{ price: 1, pct: 100 }] };

describe("ladder pots", () => {
  const lc = { ...DEFAULT_LADDER_CONFIG, enabled: true };
  it("splits the unspent budget 60/40 on first use, counting DCA spend already made", () => {
    const s = syncPots({ cfg: { ...cfgBase }, ladderCfg: lc, ls: EMPTY_LADDER_STATE, dcaSpentBtc: 0.2 });
    // unspent 0.8: DCA pot = spent 0.2 + 0.48, ladder = 0.32
    expect(s.potDca).toBeCloseTo(0.68, 9);
    expect(s.potLadder).toBeCloseTo(0.32, 9);
  });
  it("a deposit splits 60/40 and leaves existing pots untouched", () => {
    let s = syncPots({ cfg: { ...cfgBase, budgetBtc: 1 }, ladderCfg: lc, ls: EMPTY_LADDER_STATE, dcaSpentBtc: 0 });
    s = syncPots({ cfg: { ...cfgBase, budgetBtc: 1.5 }, ladderCfg: lc, ls: s, dcaSpentBtc: 0 });
    expect(s.potDca).toBeCloseTo(0.9, 9);
    expect(s.potLadder).toBeCloseTo(0.6, 9);
  });
  it("rebalance moves 60% of the ladder's remaining money to DCA, never the other way", () => {
    const ls = { ...EMPTY_LADDER_STATE, potDca: 0.6, potLadder: 0.4, ladderSpentBtc: 0.1, rebalancePending: true };
    const r = rebalanceToDca({ ladderCfg: lc, ls, now: 1 });
    // remaining ladder 0.3 -> 0.18 to DCA, 0.12 stays
    expect(r.potDca).toBeCloseTo(0.78, 9);
    expect(r.potLadder).toBeCloseTo(0.22, 9); // 0.1 spent + 0.12 remaining
    expect(r.rebalancePending).toBe(false);
  });
});

function fake(bestBid: number, bestAsk: number, btc: number) {
  const orders = new Map<string, NeoxaOrder & { active: boolean }>();
  const placed: Array<{ price: number; quantity: number; postOnly: boolean }> = [];
  let n = 0;
  const client = {
    getPairInfo: async () => ({ pair: "XBT/BTC", minQuantity: 1, pricePrecision: 8, quantityPrecision: 2, tradingPaused: false, makerFeeRate: 0.0019, takerFeeRate: 0.0019 }),
    getOrderBook: async () => ({ bids: [{ price: bestBid, quantity: 100 }], asks: [{ price: bestAsk, quantity: 100 }] }),
    getBalances: async () => ({ BTC: { available: btc, locked: 0, total: btc, in_orders: 0 } }),
    getActiveOrders: async () => [...orders.values()].filter((o) => o.active),
    getOrderHistory: async () => [...orders.values()].filter((o) => !o.active),
    placeOrder: async (o: { pair: string; side: "buy" | "sell"; quantity: number; price: number; postOnly: boolean }) => {
      placed.push({ price: o.price, quantity: o.quantity, postOnly: o.postOnly });
      const id = `L-${++n}`;
      const row = { order_id: id, pair: o.pair, side: o.side, price: o.price, quantity: o.quantity, quantity_filled: 0, quantity_remaining: o.quantity, status: "open", active: true };
      orders.set(id, row);
      return row;
    },
    cancelOrder: async (id: string) => {
      const o = orders.get(id)!;
      o.active = false;
      o.status = "cancelled";
    },
  } as unknown as ExchangeClient;
  return { client, placed, orders };
}

describe("ladder tick", () => {
  let store: NeoxaStore;
  let ladder: LadderStore;
  beforeEach(() => {
    const db = openDatabase(":memory:");
    applyMigrations(db);
    store = new NeoxaStore(db);
    ladder = new LadderStore(db);
    store.setConfig({ ...cfgBase, strategy: "DCA" });
    ladder.setConfig({ ...DEFAULT_LADDER_CONFIG, enabled: true });
  });

  it("rests three post-only bids below the best bid, a third of the ladder pot each", async () => {
    const f = fake(0.01, 0.0101, 5);
    const r = await runLadderTick({ client: f.client, store, ladder, now: 1000 });
    expect(r.action).toBe("placed");
    expect(f.placed).toHaveLength(3);
    expect(f.placed.every((p) => p.postOnly)).toBe(true);
    expect(f.placed.map((p) => p.price)).toEqual([0.0098, 0.009650, 0.0095].map((x) => Math.floor(x * 1e8 + 1e-6) / 1e8));
    const spendEach = f.placed.map((p) => p.price * p.quantity);
    for (const s of spendEach) expect(s).toBeCloseTo(0.4 / 3, 2); // 40% of 1 BTC
    // second tick: nothing new
    expect((await runLadderTick({ client: f.client, store, ladder, now: 2000 })).action).toBe("waiting");
    expect(f.placed).toHaveLength(3);
  });

  it("join-wall: ladder levels snap one tick above a big bid near their target, ignoring dust", async () => {
    const f = fake(0.01, 0.0101, 5);
    // wall of 0.5 XBT at 0.00979 (level 1 target 0.0098 is within 0.5%) plus dust at the best bid
    (f.client as unknown as { getOrderBook: unknown }).getOrderBook = async () => ({
      bids: [{ price: 0.01, quantity: 0.002 }, { price: 0.00995, quantity: 0.002 }, { price: 0.00979, quantity: 0.5 }],
      asks: [{ price: 0.0101, quantity: 100 }],
    });
    ladder.setConfig({ ...DEFAULT_LADDER_CONFIG, enabled: true, joinWall: true });
    await runLadderTick({ client: f.client, store, ladder, now: 1000 });
    const prices = f.placed.map((p) => p.price);
    expect(prices[0]).toBeCloseTo(0.00979001, 8); // 1e-8 tick above the wall
  });

  it("wallet mode: an effective budget overrides the stale configured budget and sizes the ladder pot", async () => {
    const f = fake(0.01, 0.0101, 5);
    store.setConfig({ ...store.getConfig(), budgetBtc: 0.12, budgetFromWallet: true });
    // wallet says 0.119 BTC unspent -> ladder pot 40% = 0.0476
    await runLadderTick({ client: f.client, store, ladder, now: 1000, budgetBtc: 0.119 });
    expect(ladder.getState().potLadder).toBeCloseTo(0.0476, 6);
    const total = f.placed.reduce((s, p) => s + p.price * p.quantity, 0);
    expect(total).toBeCloseTo(0.0476, 3);
    // a deposit of 0.1 raises the pots 60/40
    await runLadderTick({ client: f.client, store, ladder, now: 2000, budgetBtc: 0.219 });
    expect(ladder.getState().potLadder).toBeCloseTo(0.0876, 6);
  });

  it("books a fill; the other two bids already hold the rest of the pot, so nothing is re-placed", async () => {
    const f = fake(0.01, 0.0101, 5);
    await runLadderTick({ client: f.client, store, ladder, now: 1000 });
    const first = [...f.orders.values()][0]!;
    first.quantity_filled = first.quantity;
    first.status = "filled";
    first.active = false;
    await runLadderTick({ client: f.client, store, ladder, now: 400_000 });
    const st = ladder.getState();
    expect(st.ladderSpentBtc).toBeCloseTo(first.price * first.quantity, 9);
    expect(st.ladderBoughtXbt).toBe(first.quantity);
    expect(f.placed).toHaveLength(3); // pot fully committed to the two resting bids
  });

  it("does nothing in DRY_RUN and cancels everything when the bot is disabled", async () => {
    const f = fake(0.01, 0.0101, 5);
    store.setConfig({ ...store.getConfig(), mode: "DRY_RUN" });
    expect((await runLadderTick({ client: f.client, store, ladder, now: 1000 })).action).toBe("would_place");
    expect(f.placed).toHaveLength(0);
    store.setConfig({ ...store.getConfig(), mode: "LIVE" });
    await runLadderTick({ client: f.client, store, ladder, now: 2000 });
    store.setConfig({ ...store.getConfig(), enabled: false });
    await runLadderTick({ client: f.client, store, ladder, now: 3000 });
    expect([...f.orders.values()].every((o) => !o.active)).toBe(true);
  });

  it("with a short float, splits the ladder's share of the free BTC evenly and leaves the DCA its share", async () => {
    const f = fake(0.01, 0.0101, 0.1); // only 0.1 BTC on the exchange, budget says 1
    await runLadderTick({ client: f.client, store, ladder, now: 1000 });
    expect(f.placed).toHaveLength(3);
    const spend = f.placed.map((p) => p.price * p.quantity);
    const total = spend.reduce((a, b) => a + b, 0);
    expect(total).toBeCloseTo(0.1 * 0.998 * 0.4, 3); // ladder takes 40% of the free BTC
    for (const x of spend) expect(x).toBeCloseTo(total / 3, 3); // equal thirds, deepest level not starved
  });

  it("resets at the 4h candle close: cancels, re-anchors, re-places; no reset inside the same bar", async () => {
    const f = fake(0.01, 0.0101, 5);
    const H = 3600_000;
    await runLadderTick({ client: f.client, store, ladder, now: 10 * H + 1000 });
    // market spikes 3% inside the same 4h bar: ladder stays put
    const up = fake(0.0103, 0.0104, 5);
    (f.client as unknown as { getOrderBook: unknown }).getOrderBook = (up.client as unknown as { getOrderBook: unknown }).getOrderBook;
    expect((await runLadderTick({ client: f.client, store, ladder, now: 11 * H })).action).toBe("waiting");
    expect(f.placed).toHaveLength(3);
    // next 4h bar (12h boundary): cancel, then re-anchor from the new level
    expect((await runLadderTick({ client: f.client, store, ladder, now: 12 * H + 1000 })).action).toBe("repriced");
    await runLadderTick({ client: f.client, store, ladder, now: 12 * H + 61_000 }); // settles the cancelled bids, re-places
    expect(ladder.getState().refPrice).toBeCloseTo(0.0103, 8);
    expect(f.placed).toHaveLength(6);
  });
});
