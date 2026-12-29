/**
 * Holder counts for young pump.fun tokens from Jupiter's token database
 * (free, no key): one request covers up to 100 mints, so the tokens snipers
 * are watching get fresh holder count, top-10 share, price and liquidity
 * every few seconds.
 *
 * Used when PumpPortal trade data isn't available (it needs a paid key since
 * May 2026). The single top wallet isn't in Jupiter's data: it's measured
 * on-chain (Helius) right before an agent buys.
 */
import { jupGet } from "./jupiter-http.js";
import type { SimulatedMarket } from "./market.js";

type FetchLike = (url: string, init?: RequestInit) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; headers?: { get(name: string): string | null } }>;

interface JupRow {
  id: string;
  holderCount?: number;
  usdPrice?: number;
  liquidity?: number;
  audit?: { topHoldersPercentage?: number; mintAuthorityDisabled?: boolean; freezeAuthorityDisabled?: boolean };
}

export interface HolderPollStatus {
  calls: number;
  lastCallAt: string | null;
  /** Share of polled tokens Jupiter knew about in the last call. */
  lastCoverage: string | null;
  tokensUpdated: number;
  lastError: string | null;
}

export class JupiterHolderPoller {
  private timer?: ReturnType<typeof setInterval>;
  private calls = 0;
  private updated = 0;
  private lastCallAt?: number;
  private lastCoverage?: string;
  private lastError?: string;
  private backoffUntil = 0;

  constructor(
    private market: SimulatedMarket,
    private source: { youngMints(maxAgeMs: number, limit?: number): string[]; tradesFlowing(): boolean },
    private opts: {
      everyMs?: number;
      maxAgeMs?: number;
      fetch?: FetchLike;
      /** Mints someone holds: always refreshed first, whatever their age (prices drive stop-loss and charts). */
      heldMints?: () => string[];
    } = {},
  ) {}

  private get f(): FetchLike {
    return this.opts.fetch ?? ((u, init) => fetch(u, { ...init, signal: AbortSignal.timeout(6_000) }) as never);
  }

  start() {
    this.timer = setInterval(() => void this.poll(), this.opts.everyMs ?? 15_000);
    this.timer.unref?.();
    return this;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  status(): HolderPollStatus {
    return {
      calls: this.calls,
      lastCallAt: this.lastCallAt ? new Date(this.lastCallAt).toISOString() : null,
      lastCoverage: this.lastCoverage ?? null,
      tokensUpdated: this.updated,
      lastError: this.lastError ?? null,
    };
  }

  async poll() {
    if (Date.now() < this.backoffUntil) return;
    const held = this.opts.heldMints?.() ?? [];
    // With paid trade data flowing, young tokens are covered by the stream; held ones still need prices here.
    const young = this.source.tradesFlowing() ? [] : this.source.youngMints(this.opts.maxAgeMs ?? 10 * 60_000, 100);
    const mints = [...new Set([...held, ...young])].slice(0, 100);
    if (!mints.length) return;
    try {
      this.calls++;
      this.lastCallAt = Date.now();
      const r = await jupGet(this.f, `https://lite-api.jup.ag/tokens/v2/search?query=${mints.join(",")}`);
      if (r.status === 429) {
        this.backoffUntil = Date.now() + 30_000;
        throw new Error("Jupiter 429 (rate limited), pausing 30s");
      }
      if (!r.ok) throw new Error(`Jupiter ${r.status}`);
      const rows = (await r.json()) as JupRow[];
      const want = new Set(mints);
      let hit = 0;
      for (const t of Array.isArray(rows) ? rows : []) {
        if (!want.has(t.id) || (t.holderCount === undefined && t.usdPrice === undefined)) continue;
        hit++;
        this.updated++;
        const top10 = t.audit?.topHoldersPercentage;
        const isHeldOnly = !young.includes(t.id);
        if (isHeldOnly) {
          // Older held token: refresh price and liquidity; keep its verified holder data.
          this.market.updateMeme(t.id, { ...(t.holderCount !== undefined ? { holders: t.holderCount, holdersCollapsed: t.holderCount } : {}), ...(t.liquidity ? { liquidityUsd: Math.round(t.liquidity) } : {}) }, t.usdPrice);
          continue;
        }
        if (t.holderCount === undefined) {
          this.market.updateMeme(t.id, {}, t.usdPrice);
          continue;
        }
        this.market.updateMeme(
          t.id,
          {
            holders: t.holderCount,
            holdersCollapsed: t.holderCount,
            ...(top10 !== undefined ? { top10Pct: Number(top10.toFixed(2)) } : {}),
            // Only the top-10 total is known here; the single top wallet is checked on-chain before a buy.
            topWalletUnknown: true,
            ...(t.liquidity ? { liquidityUsd: Math.round(t.liquidity) } : {}),
          },
          t.usdPrice,
        );
      }
      this.lastCoverage = `${hit}/${mints.length}`;
      this.lastError = undefined;
    } catch (e) {
      this.lastError = (e as Error).message;
    }
  }
}
