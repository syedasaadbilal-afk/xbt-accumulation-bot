import type { DatabaseSyncLike } from "../db/types.js";
import { hasNeoxaSecrets, readNeoxaSecrets } from "../secrets.js";
import { NeoxaClient, type ExchangeClient, type NeoxaBalance } from "./client.js";
import { NonkycClient } from "./nonkycClient.js";
import { evaluateAlerts, sendNtfy } from "./alerts.js";
import { runNeoxaTick, type NeoxaTickResult } from "./bot.js";
import { NeoxaStore } from "./store.js";
import { LadderStore, dcaBudget, runLadderTick, syncPots, type LadderTickResult } from "./ladder.js";
import { LarssonStore, larssonStatus, larssonTick } from "./larssonService.js";
import { DEFAULT_DCA, bandIntervalHours, maFromCandles, planDca, planNextChunk, sortBands, sortTiers, windowIndex } from "./strategy.js";

const BASE_URL = () => process.env.NEOXA_BASE_URL ?? "https://neoxa.exchange";

/** Wires the Neoxa bot to the daemon: credentials, tick loop guard, dashboard status. */
export class NeoxaService {
  readonly store: NeoxaStore;
  readonly larsson: LarssonStore;
  readonly ladder: LadderStore;
  lastLadderResult: LadderTickResult | null = null;
  lastResult: NeoxaTickResult | null = null;
  lastTickAt: number | null = null;
  private running = false;

  constructor(
    private readonly dbPath: string,
    db: DatabaseSyncLike,
    private readonly fetchImpl?: typeof fetch
  ) {
    this.store = new NeoxaStore(db);
    this.larsson = new LarssonStore(db);
    this.ladder = new LadderStore(db);
  }

  /** A pair written "XBT/BTC" trades on NonKYC; the old "BTCB2_BTC" form trades on Neoxa (which is closing). The same API key fields hold whichever exchange's key. */
  private client(): ExchangeClient {
    const s = readNeoxaSecrets(this.dbPath);
    if (this.store.getConfig().pair.includes("/")) {
      return new NonkycClient({
        ...(process.env.NONKYC_BASE_URL ? { baseUrl: process.env.NONKYC_BASE_URL } : {}),
        apiKey: s.apiKey,
        apiSecret: s.apiSecret,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      });
    }
    return new NeoxaClient({
      baseUrl: BASE_URL(),
      apiKey: s.apiKey,
      apiSecret: s.apiSecret,
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    });
  }

  /** Paper Larsson tracker: uses public endpoints only, independent of the DCA bot's enabled flag. Throttled to every 5 min. */
  private lastLarssonAt = 0;
  private async larssonTickThrottled(): Promise<void> {
    const now = Date.now();
    if (now - this.lastLarssonAt < 5 * 60_000) return;
    this.lastLarssonAt = now;
    try {
      const r = await larssonTick({ client: this.client(), store: this.larsson, pair: this.store.getConfig().pair, now });
      if (r.recorded) console.log(`[larsson] paper fill recorded: ${r.recorded}`);
    } catch (err) {
      console.error("[larsson] tick failed:", err instanceof Error ? err.message : err);
    }
  }

  async larssonStatus() {
    return larssonStatus({ client: this.client(), store: this.larsson, pair: this.store.getConfig().pair });
  }

  async tick(): Promise<void> {
    await this.larssonTickThrottled();
    if (this.running) return;
    if (!hasNeoxaSecrets(this.dbPath)) {
      this.lastResult = { action: "idle", detail: "Neoxa API key not configured" };
      return;
    }
    const cfg = this.store.getConfig();
    const state = this.store.getState();
    const lc = this.ladder.getConfig();
    let ls = this.ladder.getState();
    // Nothing to do and nothing open: skip all network calls.
    if (!cfg.enabled && !state.openOrderId && ls.orders.length === 0) {
      this.lastResult = { action: "disabled", detail: "bot is disabled" };
      return;
    }
    this.running = true;
    try {
      const client = this.client();
      // Ladder on: split the budget into pots BEFORE the DCA tick so DCA never sees the ladder's share.
      let budgetOverrideBtc: number | undefined;
      let effBudget: number | undefined;
      if (cfg.budgetFromWallet) {
        // Wallet mode: budget = already spent + BTC on the exchange. On a balance error skip the tick (never use a stale budget).
        try {
          const bal = await client.getBalances();
          effBudget = state.spentBtc + ls.ladderSpentBtc + (bal["BTC"]?.total ?? 0);
        } catch (err) {
          this.lastResult = { action: "error", detail: `wallet balance unavailable: ${err instanceof Error ? err.message : String(err)}` };
          this.lastTickAt = Date.now();
          this.consecutiveErrors += 1;
          return;
        }
        this.effectiveBudgetBtc = effBudget;
        budgetOverrideBtc = effBudget;
      } else {
        this.effectiveBudgetBtc = null;
      }
      if (lc.enabled) {
        const synced = syncPots({ cfg: effBudget !== undefined ? { ...cfg, budgetBtc: effBudget } : cfg, ladderCfg: lc, ls, dcaSpentBtc: state.spentBtc });
        if (synced !== ls) {
          ls = synced;
          this.ladder.setState(ls);
        }
        budgetOverrideBtc = dcaBudget(effBudget !== undefined ? { ...cfg, budgetBtc: effBudget } : cfg, lc, ls);
      }
      const wall = lc.joinWall ? { minXbt: lc.wallMinXbt ?? 0.1, maxDistPct: lc.wallMaxDistPct ?? 1 } : undefined;
      const res = await runNeoxaTick({ client, store: this.store, ...(budgetOverrideBtc !== undefined ? { budgetOverrideBtc } : {}), ...(wall ? { wall } : {}) });
      const lr = await runLadderTick({ client, store: this.store, ladder: this.ladder, ...(effBudget !== undefined ? { budgetBtc: effBudget } : {}) });
      this.lastLadderResult = lr;
      if (lr.action !== "waiting" && lr.action !== "idle" && lr.action !== "off") console.log(`[ladder] ${lr.action}: ${lr.detail}`);
      this.lastResult = res;
      this.lastTickAt = Date.now();
      this.consecutiveErrors = res.action === "error" ? this.consecutiveErrors + 1 : 0;
      if (res.action !== "waiting" && res.action !== "idle") console.log(`[neoxa] ${res.action}: ${res.detail}`);
      await this.checkAlerts(client, res).catch((err) => console.error("[neoxa] alert check failed:", err));
    } finally {
      this.running = false;
    }
  }

  private consecutiveErrors = 0;
  /** Wallet-derived budget from the last tick (null when wallet mode is off). */
  private effectiveBudgetBtc: number | null = null;
  private lastFloatCheckAt = 0;

  /** Push alerts (ntfy): float low (checked every 5 min, repeats at most daily) and repeated tick errors. */
  private async checkAlerts(client: ExchangeClient, res: NeoxaTickResult): Promise<void> {
    const cfg = this.store.getConfig();
    const topic = cfg.alertTopic ?? "";
    if (!topic) return;
    const now = Date.now();
    let state = this.store.getState();

    let available: number | null = null;
    if (now - this.lastFloatCheckAt >= 5 * 60_000) {
      this.lastFloatCheckAt = now;
      try {
        available = (await client.getBalances())["BTC"]?.available ?? 0;
      } catch {
        available = null; // network trouble: the error alert path covers it
      }
    }
    const d = evaluateAlerts({
      now,
      availableBtc: available,
      warnBelowBtc: cfg.floatWarnBtc ?? 0.02,
      lastFloatAlertAt: state.lastFloatAlertAt,
      consecutiveErrors: this.consecutiveErrors,
      lastErrorAlertAt: state.lastErrorAlertAt,
    });
    if (d.clearFloat) {
      state = { ...state, lastFloatAlertAt: null };
      this.store.setState(state);
    }
    if (d.sendFloat && available !== null) {
      await sendNtfy({
        topic,
        title: "XBT bot: BTC float low",
        message: `Only ${available.toFixed(5)} BTC available on Neoxa (warning level ${cfg.floatWarnBtc ?? 0.02}). Deposit the next tranche so the bot can keep buying.`,
        priority: 4,
        tags: "warning",
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      });
      state = { ...state, lastFloatAlertAt: now };
      this.store.setState(state);
    }
    if (d.sendError) {
      await sendNtfy({
        topic,
        title: "XBT bot: errors",
        message: `The bot has failed ${this.consecutiveErrors} ticks in a row: ${res.detail.slice(0, 180)}`,
        priority: 4,
        tags: "rotating_light",
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      });
      this.store.setState({ ...state, lastErrorAlertAt: now });
    }
  }

  /** Sends a test push so the owner can confirm the phone receives it. */
  async sendTestAlert(): Promise<{ ok: boolean; error?: string }> {
    const topic = this.store.getConfig().alertTopic ?? "";
    if (!topic) return { ok: false, error: "set an alert topic first and save" };
    try {
      await sendNtfy({
        topic,
        title: "XBT bot: test alert",
        message: "If you can read this, phone alerts work.",
        priority: 3,
        tags: "white_check_mark",
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Cancels the bot's open order (kill switch). */
  async cancelOpenOrder(): Promise<{ cancelled: boolean }> {
    const state = this.store.getState();
    if (!state.openOrderId || !hasNeoxaSecrets(this.dbPath)) return { cancelled: false };
    await this.client().cancelOrder(state.openOrderId);
    this.lastResult = { action: "cancelled", detail: "open order cancelled from dashboard" };
    // The next tick settles the fill accounting for the cancelled order.
    return { cancelled: true };
  }

  async status() {
    const cfg = this.store.getConfig();
    const state = this.store.getState();
    const configured = hasNeoxaSecrets(this.dbPath);
    const c = this.client();
    let ticker: Awaited<ReturnType<ExchangeClient["getTicker"]>> | null = null;
    let balances: Record<string, NeoxaBalance> | null = null;
    let error: string | null = null;
    try {
      ticker = await c.getTicker(cfg.pair);
      if (configured) balances = await c.getBalances();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    const tiers = sortTiers(cfg.tiers);
    let cumulative = 0;
    const tierStatus = tiers.map((t, i) => {
      cumulative += (t.pct / 100) * cfg.budgetBtc;
      return {
        index: i + 1,
        price: t.price,
        pct: t.pct,
        cumulativeBtc: cumulative,
        active: ticker ? ticker.bestAsk <= t.price : false,
      };
    });
    const next = ticker ? planNextChunk({ tiers: cfg.tiers, budgetBtc: cfg.budgetBtc, spentBtc: state.spentBtc, bestAsk: ticker.bestAsk }) : null;

    // ---- DCA view: reference MA, discount, per-band budget use ----
    const dcaCfg = cfg.dca ?? DEFAULT_DCA;
    let ma: number | null = null;
    try {
      ma = maFromCandles(await c.getCandles(cfg.pair, dcaCfg.candleInterval, Math.max(dcaCfg.maPeriod + 5, 40)), dcaCfg.maPeriod);
    } catch (err) {
      error = error ?? (err instanceof Error ? err.message : String(err));
    }
    const discountPct = ma && ticker ? ((ma - ticker.bestAsk) / ma) * 100 : null;
    const nowMs = Date.now();
    const planArgs = ma && ticker ? { dca: dcaCfg, budgetBtc: cfg.budgetBtc, bandSpent: state.bandSpent, totalSpent: state.spentBtc, windows: state.windows, now: nowMs, ma, bestAsk: ticker.bestAsk } : null;
    const dcaPlan = planArgs ? planDca(planArgs) : null;
    const activeInfo = planArgs ? planDca({ ...planArgs, ignoreWindow: true }) : null;
    const activeBand = activeInfo ? activeInfo.bandIndex : -1;
    const bands = sortBands(dcaCfg.bands).map((b, i) => {
      const hours = bandIntervalHours(dcaCfg, b);
      const w = state.windows[String(b.discountPct)];
      const win = windowIndex(nowMs, hours);
      return {
        index: i + 1,
        discountPct: b.discountPct,
        chunks: b.chunks,
        intervalHours: hours,
        windowChunks: w && w.id === win ? w.chunks : 0,
        budgetPct: b.budgetPct,
        capBtc: (cfg.budgetBtc * b.budgetPct) / 100,
        spentBtc: state.bandSpent[String(b.discountPct)] ?? 0,
        active: i === activeBand,
      };
    });
    const activeRow = activeBand >= 0 ? bands[activeBand] : undefined;
    const dca = {
      ma,
      discountPct,
      windowChunks: activeRow?.windowChunks ?? 0,
      nextWindowAt: activeInfo && activeInfo.bandIndex >= 0 ? (activeInfo.windowId + 1) * activeInfo.intervalHours * 3_600_000 : null,
      activeBand: activeBand >= 0 ? activeBand + 1 : null,
      canBuyNow: dcaPlan ? dcaPlan.bandIndex >= 0 : false,
      reason: dcaPlan ? dcaPlan.reason : null,
      bands,
    };
    const btcAvail = balances?.["BTC"]?.available ?? null;
    const warnAt = cfg.floatWarnBtc ?? 0.02;
    const float = {
      availableBtc: btcAvail,
      warnBelowBtc: warnAt,
      low: btcAvail !== null && btcAvail < warnAt,
      /** Budget the bot may still deploy, for context next to the float. */
      budgetRemainingBtc: Math.max(0, cfg.budgetBtc - state.spentBtc),
    };
    const lc = this.ladder.getConfig();
    const ls = this.ladder.getState();
    const ladder = {
      effectiveBudgetBtc: this.effectiveBudgetBtc,
      config: lc,
      potDcaBtc: ls.potDca,
      potLadderBtc: ls.potLadder,
      dcaRemainingBtc: ls.potDca === null ? null : Math.max(0, ls.potDca - state.spentBtc),
      ladderRemainingBtc: ls.potLadder === null ? null : Math.max(0, ls.potLadder - ls.ladderSpentBtc),
      spentBtc: ls.ladderSpentBtc,
      boughtXbt: ls.ladderBoughtXbt,
      refPrice: ls.refPrice,
      orders: ls.orders,
      rebalancePending: ls.rebalancePending,
      lastRebalanceAt: ls.lastRebalanceAt,
      lastResult: this.lastLadderResult,
    };
    return {
      ladder,
      float,
      dca,
      configured,
      config: cfg,
      state,
      ticker,
      balances: balances
        ? { BTC: balances["BTC"] ?? null, XBT: balances["BTCB2"] ?? balances["XBT"] ?? null }
        : null,
      tiers: tierStatus,
      nextTier: next && next.tierIndex >= 0 ? next.tierIndex + 1 : null,
      lastResult: this.lastResult,
      lastTickAt: this.lastTickAt,
      recentOrders: this.store.recentOrders(30),
      error,
    };
  }
}
