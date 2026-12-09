import { describe, expect, it } from "vitest";
import { NonkycClient } from "../src/neoxa/nonkycClient.js";

// Responses copied from the live NonKYC API (market/getbysymbol and market/orderbook for XBT/BTC).
const MARKET = {
  symbol: "XBT/BTC", lastPrice: "0.00274618", priceDecimals: 8, quantityDecimals: 4, isActive: true, isPaused: false, pauseBuys: false,
  isMinQuoteActive: true, minQuote: 0.000012609180967214268, minimumQuantity: 0, bestAsk: "0.00274849", bestBid: "0.00274618", volume: "2586.2545", volumeSecondary: "6.9937",
};
const BOOK = {
  bids: [{ price: "0.00274618", quantity: "0.8328" }, { price: "0.0027351", quantity: "0.0009" }],
  asks: [{ price: "0.00274882", quantity: "0.0009" }, { price: "0.00275568", quantity: "0.001" }],
};

function mockFetch(routes: Record<string, (init?: RequestInit) => unknown>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const f = (async (url: string, init?: RequestInit) => {
    calls.push({ url, ...(init ? { init } : {}) });
    const path = url.replace("https://api.nonkyc.io/api/v2", "");
    const key = Object.keys(routes).find((k) => path.startsWith(k));
    if (!key) return new Response(JSON.stringify({ error: { message: `no route ${path}` } }), { status: 404 });
    return new Response(JSON.stringify(routes[key]!(init)), { status: 200 });
  }) as unknown as typeof fetch;
  return { f, calls };
}

const client = (f: typeof fetch) => new NonkycClient({ apiKey: "k", apiSecret: "s", fetchImpl: f, minIntervalMs: 0 });

describe("NonkycClient (public)", () => {
  it("maps market info: precision, paused flag and a minimum quantity from the minimum quote value", async () => {
    const { f, calls } = mockFetch({ "/market/getbysymbol": () => MARKET });
    const info = await client(f).getPairInfo("XBT/BTC");
    expect(calls[0]!.url).toContain("getbysymbol/XBT%2FBTC");
    expect(info).toMatchObject({ pair: "XBT/BTC", pricePrecision: 8, quantityPrecision: 4, tradingPaused: false });
    expect(info.minQuantity).toBeCloseTo(0.0046, 4); // 0.0000126 BTC / 0.002746 per XBT, rounded up to 4 decimals
  });

  it("reports a paused market", async () => {
    const { f } = mockFetch({ "/market/getbysymbol": () => ({ ...MARKET, isPaused: true }) });
    expect((await client(f).getPairInfo("XBT/BTC")).tradingPaused).toBe(true);
  });

  it("parses the order book into numbers", async () => {
    const { f } = mockFetch({ "/market/orderbook": () => BOOK });
    const b = await client(f).getOrderBook("XBT/BTC", 10);
    expect(b.bids[0]).toEqual({ price: 0.00274618, quantity: 0.8328 });
    expect(b.asks[0]!.price).toBeCloseTo(0.00274882, 8);
  });

  it("asks for candles with from/to and converts millisecond times to seconds", async () => {
    const { f, calls } = mockFetch({
      "/market/candles": () => ({ bars: [{ time: 1796414400000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 }], meta: { noData: false } }),
    });
    const c = await client(f).getCandles("XBT/USDT", "4h", 40);
    expect(c[0]).toEqual({ time: 1796414400, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 });
    expect(calls[0]!.url).toMatch(/resolution=240&countBack=40&from=\d+&to=\d+/);
    await expect(client(f).getCandles("XBT/USDT", "3h", 10)).rejects.toThrow(/unsupported/);
  });
});

describe("NonkycClient (private, request format as documented, not yet confirmed with a key)", () => {
  it("sends Basic auth and parses balances", async () => {
    const { f, calls } = mockFetch({ "/balances": () => [{ asset: "BTC", available: "0.5", held: "0.1" }, { asset: "XBT", available: "3", held: "0" }] });
    const b = await client(f).getBalances();
    expect((calls[0]!.init!.headers as Record<string, string>)["Authorization"]).toBe("Basic " + Buffer.from("k:s").toString("base64"));
    expect(b["BTC"]).toEqual({ available: 0.5, locked: 0.1, total: 0.6, in_orders: 0.1 });
    expect(b["XBT"]!.available).toBe(3);
  });

  it("places a limit buy as strings and returns the order id", async () => {
    let sent: Record<string, unknown> = {};
    const { f } = mockFetch({
      "/market/orderbook": () => BOOK,
      "/createorder": (init) => {
        sent = JSON.parse(String(init!.body));
        return { id: "abc123", symbol: "XBT/BTC", side: "buy", price: "0.00274619", quantity: "0.01", executedQuantity: "0", status: "Active" };
      },
    });
    const o = await client(f).placeOrder({ pair: "XBT/BTC", side: "buy", quantity: 0.01, price: 0.00274619, postOnly: true });
    expect(sent).toMatchObject({ symbol: "XBT/BTC", side: "buy", type: "limit", quantity: "0.01", price: "0.00274619" });
    expect(o).toMatchObject({ order_id: "abc123", quantity: 0.01, quantity_filled: 0, quantity_remaining: 0.01 });
  });

  it("refuses a post-only buy that would cross the best ask, without sending it", async () => {
    let created = false;
    const { f } = mockFetch({ "/market/orderbook": () => BOOK, "/createorder": () => ((created = true), { id: "x" }) });
    await expect(client(f).placeOrder({ pair: "XBT/BTC", side: "buy", quantity: 0.01, price: 0.00274882, postOnly: true })).rejects.toThrow(/cross the best ask/);
    expect(created).toBe(false);
  });

  it("maps active orders and keeps history working when one status filter fails", async () => {
    const { f } = mockFetch({
      "/getorders?symbol": () => [{ id: "o1", symbol: "XBT/BTC", side: "buy", price: "0.0027", quantity: "0.5", executedQuantity: "0.2", status: "Partly Filled" }],
      "/getorders?status=filled": () => [{ id: "o2", symbol: "XBT/BTC", side: "buy", price: "0.0027", quantity: "0.1", executedQuantity: "0.1", status: "Filled" }],
    });
    const c = client(f);
    const active = await c.getActiveOrders("XBT/BTC");
    expect(active[0]).toMatchObject({ order_id: "o1", quantity_filled: 0.2, quantity_remaining: 0.3 });
    const hist = await c.getOrderHistory(50); // the "cancelled" request has no route -> 404 -> skipped
    expect(hist.map((h) => h.order_id)).toEqual(["o2"]);
  });

  it("surfaces API error messages", async () => {
    const f = (async () => new Response(JSON.stringify({ error: { message: "Invalid API key" } }), { status: 401 })) as unknown as typeof fetch;
    await expect(client(f).getBalances()).rejects.toThrow(/401 Invalid API key/);
  });
});
