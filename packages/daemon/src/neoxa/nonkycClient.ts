import type { NeoxaBalance, NeoxaOrder, NeoxaOrderBook, NeoxaPairInfo } from "./client.js";

/**
 * NonKYC (https://nonkyc.io) REST client with the same public methods as NeoxaClient, so the bot logic is unchanged.
 * The pair is written the NonKYC way: "XBT/BTC" (the bot picks this client whenever the pair contains a "/").
 *
 * VERIFIED against the live API: market/getbysymbol, market/orderbook, market/candles (needs from/to in seconds).
 * NOT YET VERIFIED (written from NonKYC's documented v2 conventions, no keys available while building): the private calls -
 * Basic auth (key:secret), GET balances, POST createorder, POST cancelorder, GET getorders. Run DRY_RUN first, then one small LIVE chunk.
 * NonKYC has no documented post-only flag we could confirm, so placeOrder re-reads the book and refuses any buy at or above the best ask
 * (a bid below the ask cannot take liquidity), which is what post-only protects against.
 */
export interface NonkycClientConfig {
  baseUrl?: string;
  apiKey: string;
  apiSecret: string;
  fetchImpl?: typeof fetch;
  minIntervalMs?: number;
}

const num = (x: unknown): number => {
  const n = typeof x === "number" ? x : parseFloat(String(x ?? ""));
  return Number.isFinite(n) ? n : 0;
};

const INTERVAL_MIN: Record<string, number> = { "1m": 1, "5m": 5, "15m": 15, "30m": 30, "1h": 60, "2h": 120, "4h": 240, "6h": 360, "12h": 720, "1d": 1440 };

type Json = Record<string, unknown>;

export class NonkycClient {
  private lastAt = 0;
  private readonly base: string;
  private readonly f: typeof fetch;

  constructor(private readonly cfg: NonkycClientConfig) {
    this.base = (cfg.baseUrl ?? "https://api.nonkyc.io/api/v2").replace(/\/+$/, "");
    this.f = cfg.fetchImpl ?? fetch;
  }

  private async request<T>(method: "GET" | "POST", path: string, body?: unknown, auth = false): Promise<T> {
    const gap = this.cfg.minIntervalMs ?? 250;
    const wait = this.lastAt + gap - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.lastAt = Date.now();
    const headers: Record<string, string> = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (auth) headers["Authorization"] = "Basic " + Buffer.from(`${this.cfg.apiKey}:${this.cfg.apiSecret}`).toString("base64");
    let res: Response;
    try {
      res = await this.f(`${this.base}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(20_000) });
    } catch (err) {
      const cause = (err as { cause?: { code?: string; message?: string } }).cause;
      throw new Error(`NonKYC ${method} ${path} -> network error: ${cause?.code ?? cause?.message ?? (err instanceof Error ? err.message : String(err))}`);
    }
    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`NonKYC ${method} ${path} -> HTTP ${res.status}, non-JSON response`);
    }
    const err = (json as { error?: { message?: string; code?: unknown } | string } | null)?.error;
    if (!res.ok || err) {
      const msg = typeof err === "string" ? err : err?.message ?? "";
      throw new Error(`NonKYC ${method} ${path} -> HTTP ${res.status} ${msg}`.trim());
    }
    return json as T;
  }

  private async market(pair: string): Promise<Json> {
    return this.request<Json>("GET", `/market/getbysymbol/${encodeURIComponent(pair)}`);
  }

  async getPairInfo(pair: string): Promise<NeoxaPairInfo> {
    const m = await this.market(pair);
    const priceDecimals = num(m["priceDecimals"]);
    const quantityDecimals = num(m["quantityDecimals"]);
    const price = num(m["lastPrice"]) || num(m["bestAsk"]);
    // Minimum order: a minimum quantity and/or a minimum value in the quote asset (minQuote).
    let minQuantity = num(m["minimumQuantity"]);
    if (m["isMinQuoteActive"] && price > 0) minQuantity = Math.max(minQuantity, num(m["minQuote"]) / price);
    const step = 10 ** quantityDecimals;
    minQuantity = Math.max(Math.ceil(minQuantity * step - 1e-9) / step, 1 / step);
    return {
      pair,
      minQuantity,
      pricePrecision: priceDecimals,
      quantityPrecision: quantityDecimals,
      tradingPaused: m["isActive"] === false || m["isPaused"] === true || m["pauseBuys"] === true,
      makerFeeRate: 0,
      takerFeeRate: 0,
    };
  }

  async getOrderBook(pair: string, depth = 10): Promise<NeoxaOrderBook> {
    const r = await this.request<{ bids?: Array<{ price: string; quantity: string }>; asks?: Array<{ price: string; quantity: string }> }>(
      "GET",
      `/market/orderbook?symbol=${encodeURIComponent(pair)}&limit=${depth}`
    );
    const lv = (a?: Array<{ price: string; quantity: string }>) => (a ?? []).map((x) => ({ price: num(x.price), quantity: num(x.quantity) })).filter((x) => x.price > 0 && x.quantity > 0);
    return { bids: lv(r.bids), asks: lv(r.asks) };
  }

  async getTicker(pair: string): Promise<{ lastPrice: number; bestBid: number; bestAsk: number; volume24h: number; quoteVolume24h: number }> {
    const m = await this.market(pair);
    return { lastPrice: num(m["lastPrice"]), bestBid: num(m["bestBid"]), bestAsk: num(m["bestAsk"]), volume24h: num(m["volume"]), quoteVolume24h: num(m["volumeSecondary"]) };
  }

  async getCandles(pair: string, interval: string, limit: number): Promise<Array<{ time: number; open: number; high: number; low: number; close: number; volume: number }>> {
    const minutes = INTERVAL_MIN[interval];
    if (!minutes) throw new Error(`NonKYC: unsupported candle interval "${interval}"`);
    const to = Math.floor(Date.now() / 1000);
    const from = to - (limit + 2) * minutes * 60;
    const r = await this.request<{ bars?: Array<{ time: number; open: number; high: number; low: number; close: number; volume: number }> }>(
      "GET",
      `/market/candles?symbol=${encodeURIComponent(pair)}&resolution=${minutes}&countBack=${limit}&from=${from}&to=${to}`
    );
    return (r.bars ?? []).map((b) => ({ time: Math.floor(num(b.time) / 1000), open: num(b.open), high: num(b.high), low: num(b.low), close: num(b.close), volume: num(b.volume) }));
  }

  async getBalances(): Promise<Record<string, NeoxaBalance>> {
    const r = await this.request<unknown>("GET", "/balances", undefined, true);
    const rows = (Array.isArray(r) ? r : ((r as { balances?: unknown[] })?.balances ?? [])) as Json[];
    const out: Record<string, NeoxaBalance> = {};
    for (const b of rows) {
      const asset = String(b["asset"] ?? b["ticker"] ?? b["currency"] ?? "").toUpperCase();
      if (!asset) continue;
      const available = num(b["available"] ?? b["free"]);
      const locked = num(b["held"] ?? b["locked"] ?? b["pending"]);
      out[asset] = { available, locked, total: available + locked, in_orders: locked };
    }
    return out;
  }

  private mapOrder(o: Json, fallbackPair = ""): NeoxaOrder {
    const quantity = num(o["quantity"]);
    const status = String(o["status"] ?? "").toLowerCase();
    let filled = num(o["executedQuantity"] ?? o["filledQuantity"] ?? o["quantityFilled"]);
    // A finished "filled" order that reports no executed quantity was filled in full: never book it as zero.
    if (status === "filled" && filled <= 0) filled = quantity;
    return {
      order_id: String(o["id"] ?? o["_id"] ?? o["orderId"] ?? ""),
      pair: String(o["symbol"] ?? fallbackPair),
      side: String(o["side"]).toLowerCase() === "sell" ? "sell" : "buy",
      price: num(o["price"]),
      quantity,
      quantity_filled: filled,
      quantity_remaining: Math.max(0, quantity - filled),
      status,
    };
  }

  private async orders(query: string): Promise<NeoxaOrder[]> {
    const r = await this.request<unknown>("GET", `/getorders?${query}`, undefined, true);
    const rows = (Array.isArray(r) ? r : ((r as { orders?: unknown[] })?.orders ?? [])) as Json[];
    return rows.map((o) => this.mapOrder(o));
  }

  async getActiveOrders(pair: string): Promise<NeoxaOrder[]> {
    return this.orders(`symbol=${encodeURIComponent(pair)}&status=active&limit=100`);
  }

  /** Finished orders (filled + cancelled). A status that the API rejects counts as "none" so one bad filter cannot hide fills. */
  async getOrderHistory(limit = 100): Promise<NeoxaOrder[]> {
    const all: NeoxaOrder[] = [];
    for (const status of ["filled", "cancelled"]) {
      try {
        all.push(...(await this.orders(`status=${status}&limit=${limit}`)));
      } catch (err) {
        console.error(`[nonkyc] order history (${status}) failed:`, err instanceof Error ? err.message : err);
      }
    }
    return all;
  }

  async placeOrder(o: { pair: string; side: "buy" | "sell"; quantity: number; price: number; postOnly: boolean }): Promise<NeoxaOrder> {
    if (o.postOnly && o.side === "buy") {
      // No confirmed post-only flag: make sure the bid cannot cross the book at the moment of sending.
      const book = await this.getOrderBook(o.pair, 1);
      const ask = book.asks[0]?.price ?? Infinity;
      if (o.price >= ask) throw new Error(`NonKYC: refusing buy at ${o.price}: it would cross the best ask ${ask} (post-only guard)`);
    }
    const r = await this.request<Json>(
      "POST",
      "/createorder",
      { symbol: o.pair, side: o.side, type: "limit", quantity: String(o.quantity), price: String(o.price), strictValidate: true },
      true
    );
    const order = this.mapOrder((r["order"] as Json | undefined) ?? r, o.pair);
    if (!order.order_id) throw new Error("NonKYC createorder returned no order id");
    return order;
  }

  async cancelOrder(orderId: string): Promise<void> {
    await this.request("POST", "/cancelorder", { id: orderId }, true);
  }
}
