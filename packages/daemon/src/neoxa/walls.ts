/**
 * Liquidity-wall pricing: instead of resting at the best bid (often a few dust orders),
 * rest one tick above a real wall of bids, so the order queues ahead of it and has
 * its protection. A wall is a single bid of at least `minXbt`, and at least 10x the median bid size.
 */
export interface WallParams {
  /** Minimum size (XBT) for a bid to count as a wall. */
  minXbt: number;
  /** DCA: how far below the best bid (percent) a wall may sit before the bot falls back to the best bid. */
  maxDistPct: number;
}

export const DEFAULT_WALL: WallParams = { minXbt: 0.1, maxDistPct: 1 };

interface Level {
  price: number;
  quantity: number;
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
}

export function wallThreshold(bids: Level[], minXbt: number): number {
  return Math.max(minXbt, 10 * median(bids.map((b) => b.quantity)));
}

/**
 * Price one tick above the wall closest to `target` inside [lo, hi], capped at `cap`; null if there is no wall.
 * `prefer` "high" picks the highest wall (nearest the market), "near" the wall closest to the target.
 */
export function priceAboveWall(params: { bids: Level[]; minXbt: number; lo: number; hi: number; tick: number; cap: number; prefer: "high" | "near"; target?: number }): number | null {
  const th = wallThreshold(params.bids, params.minXbt);
  const walls = params.bids.filter((b) => b.quantity >= th && b.price >= params.lo - 1e-12 && b.price <= params.hi + 1e-12);
  if (walls.length === 0) return null;
  const t = params.target ?? params.hi;
  const w =
    params.prefer === "high"
      ? walls.reduce((a, b) => (b.price > a.price ? b : a))
      : walls.reduce((a, b) => (Math.abs(b.price - t) < Math.abs(a.price - t) ? b : a));
  const p = Math.min(w.price + params.tick, params.cap);
  return Math.floor(p / params.tick + 1e-9) * params.tick;
}
