import { useEffect, useState } from "react";
import { saveLadderConfig, type NeoxaStatus } from "../api.js";

const inputCls = "bg-ink-950 border border-slate-800 rounded px-2 py-1.5 text-sm text-slate-200 disabled:opacity-40";
const btnCls = "px-3 py-1.5 rounded text-sm font-medium bg-slate-800 text-slate-200 hover:bg-slate-700 disabled:opacity-50 border border-slate-700";
const fmt = (n: number | null | undefined) => (n === null || n === undefined ? "-" : n.toFixed(8));

/** Wick ladder: second pot that rests post-only bids below the market. */
export function LadderCard({ status, onSaved }: { status: NeoxaStatus; onSaved: () => void }) {
  const l = status.ladder;
  const [enabled, setEnabled] = useState(false);
  const [share, setShare] = useState("60");
  const [levels, setLevels] = useState("2, 3.5, 5");
  const [reset, setReset] = useState("4");
  const [joinWall, setJoinWall] = useState(false);
  const [wallMin, setWallMin] = useState("0.1");
  const [wallDist, setWallDist] = useState("1");
  const [note, setNote] = useState<string | undefined>(undefined);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (loaded || !l) return;
    setEnabled(l.config.enabled);
    setShare(String(l.config.dcaSharePct));
    setLevels(l.config.levelsPct.join(", "));
    setReset(String(l.config.resetHours));
    setJoinWall(l.config.joinWall ?? false);
    setWallMin(String(l.config.wallMinXbt ?? 0.1));
    setWallDist(String(l.config.wallMaxDistPct ?? 1));
    setLoaded(true);
  }, [l, loaded]);

  if (!l) return null;

  async function save() {
    const lv = levels.split(",").map((x) => Number(x.trim())).filter((x) => x > 0);
    const r = await saveLadderConfig({ enabled, dcaSharePct: Number(share), levelsPct: lv, resetHours: Number(reset), joinWall, wallMinXbt: Number(wallMin) > 0 ? Number(wallMin) : 0.1, wallMaxDistPct: Number(wallDist) > 0 ? Number(wallDist) : 1 });
    setNote(r.ok ? "Saved." : r.error ?? "Save failed");
    if (r.ok) onSaved();
  }

  return (
    <div className="bg-ink-900 border border-slate-800 rounded-lg p-4 space-y-3">
      <h3 className="text-xs font-semibold tracking-wider text-slate-300 uppercase">Wick ladder</h3>
      <div className="text-xs text-slate-500">
        A second pot rests post-only bids a few percent below the last candle close to catch wicks, and resets at every candle close. The rest of the budget stays in the DCA pot.
        A deposit splits between the pots the same way. When the DCA pot runs out, the ladder's remaining money is resplit (one way, ladder to DCA only).
        The ladder follows the bot's DRY_RUN / LIVE mode and the enabled switch above.
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Ladder on
      </label>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-sm">
        <label className="flex items-center gap-2">
          <span className="w-32">DCA share %</span>
          <input className={`${inputCls} w-20`} value={share} onChange={(e) => setShare(e.target.value)} />
        </label>
        <label className="flex items-center gap-2">
          <span className="w-32">Levels % below</span>
          <input className={`${inputCls} w-32`} value={levels} onChange={(e) => setLevels(e.target.value)} />
        </label>
        <label className="flex items-center gap-2">
          <span className="w-32">Reset at close</span>
          <select className={`${inputCls} w-24`} value={reset} onChange={(e) => setReset(e.target.value)}>
            <option value="1">1h</option>
            <option value="4">4h</option>
            <option value="24">1d</option>
          </select>
        </label>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={joinWall} onChange={(e) => setJoinWall(e.target.checked)} /> Join liquidity walls (rest one tick above a big bid instead of the best bid; applies to the DCA bid and each ladder level)
      </label>
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <label className="flex items-center gap-2">
          <span>Wall = single bid of at least (XBT)</span>
          <input className={`${inputCls} w-20`} value={wallMin} disabled={!joinWall} onChange={(e) => setWallMin(e.target.value)} />
        </label>
        <label className="flex items-center gap-2">
          <span>DCA max distance below best bid %</span>
          <input className={`${inputCls} w-16`} value={wallDist} disabled={!joinWall} onChange={(e) => setWallDist(e.target.value)} />
        </label>
      </div>
      <div className="flex items-center gap-3">
        <button className={btnCls} onClick={save}>Save ladder</button>
        {note && <span className="text-xs text-slate-400">{note}</span>}
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-xs font-mono text-slate-300">
        <div>DCA pot left: {fmt(l.dcaRemainingBtc)}</div>
        <div>Ladder pot left: {fmt(l.ladderRemainingBtc)}</div>
        <div>Ladder spent: {fmt(l.spentBtc)} BTC</div>
        <div>Ladder bought: {l.boughtXbt.toFixed(2)} XBT</div>
        <div>Reference: {fmt(l.refPrice)}</div>
        <div>Resting bids: {l.orders.length}</div>
        <div className="col-span-2">{l.lastResult ? `${l.lastResult.action}: ${l.lastResult.detail}` : "no ladder tick yet"}</div>
      </div>
      {l.orders.length > 0 && (
        <div className="text-xs font-mono text-slate-400">
          {l.orders.map((o) => `${o.qty} @ ${o.price.toFixed(8)}`).join("  |  ")}
        </div>
      )}
    </div>
  );
}
