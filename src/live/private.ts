/**
 * Private markets: tokens that track companies before (or just after) their IPO.
 *
 * Pre-IPO names trade on Solana as PreStocks tokens (SPV-backed, routed by
 * Jupiter). Many copycat tokens reuse the same names, so a token is only used
 * when Jupiter marks it verified, its name says "PreStocks", and (for pre-IPO)
 * its mint has PreStocks' "Pre" prefix. An admin can pin exact mints with
 * OUTCRY_PRIVATE_MINTS="openai=Prewe...,anduril=Pre..." which always win.
 *
 * Recently listed companies (Anthropic, SpaceX) are offered through their
 * tokenized public shares instead, found the same way but without PreStocks.
 */
export type PrivateKind = "pre-ipo" | "listed";

export interface PrivateCompany {
  id: string;
  name: string;
  kind: PrivateKind;
  /** Words people use for it in chat. */
  aliases: string[];
  /** What to search on Jupiter. */
  search: string;
  /** One line shown to users. */
  blurb: string;
  /** For companies that listed recently. */
  listed?: { date: string; venue: string; ticker: string };
}

export const PRIVATE_COMPANIES: PrivateCompany[] = [
  { id: "openai", name: "OpenAI", kind: "pre-ipo", aliases: ["openai", "open ai", "chatgpt"], search: "OpenAI PreStocks", blurb: "Maker of ChatGPT. Still private." },
  { id: "anduril", name: "Anduril", kind: "pre-ipo", aliases: ["anduril"], search: "Anduril PreStocks", blurb: "Defense technology. Still private." },
  { id: "xai", name: "xAI", kind: "pre-ipo", aliases: ["xai", "x.ai", "grok"], search: "xAI PreStocks", blurb: "Maker of Grok. Still private." },
  { id: "kalshi", name: "Kalshi", kind: "pre-ipo", aliases: ["kalshi"], search: "Kalshi PreStocks", blurb: "Regulated prediction markets. Still private." },
  { id: "polymarket", name: "Polymarket", kind: "pre-ipo", aliases: ["polymarket"], search: "Polymarket PreStocks", blurb: "Prediction markets. Still private." },
  { id: "stripe", name: "Stripe", kind: "pre-ipo", aliases: ["stripe"], search: "Stripe PreStocks", blurb: "Online payments. Still private." },
  { id: "anthropic", name: "Anthropic", kind: "listed", aliases: ["anthropic", "claude"], search: "Anthropic", blurb: "Maker of Claude.", listed: { date: "2026-11-19", venue: "Nasdaq", ticker: "ANT" } },
  { id: "spacex", name: "SpaceX", kind: "listed", aliases: ["spacex", "space x"], search: "SpaceX", blurb: "Rockets and Starlink.", listed: { date: "2026-06-12", venue: "Nasdaq", ticker: "SPCX" } },
];

/** What Jupiter's token search returns (only the fields we use). */
export interface JupToken {
  id: string;
  name?: string;
  symbol?: string;
  icon?: string;
  isVerified?: boolean;
  usdPrice?: number;
  liquidity?: number;
  mcap?: number;
  holderCount?: number;
  stats24h?: { priceChange?: number };
}

export interface PrivateMarket {
  company: PrivateCompany;
  mint: string;
  symbol: string;
  name: string;
  icon: string | null;
  priceUsd: number | null;
  change24hPct: number | null;
  liquidityUsd: number | null;
  holders: number | null;
  pinned: boolean;
}

export type TokenSearch = (query: string) => Promise<JupToken[]>;

/** Pick the one token we trust for a company, or none. */
export function pickToken(c: PrivateCompany, list: JupToken[]): JupToken | undefined {
  const name = c.name.toLowerCase();
  const ok = list.filter((t) => {
    if (!t.isVerified) return false;
    const n = (t.name ?? "").toLowerCase();
    if (!n.includes(name)) return false;
    if (c.kind === "pre-ipo") return n.includes("prestocks") && t.id.startsWith("Pre");
    // Listed companies: the tokenized public share, never the old pre-IPO token.
    return !n.includes("prestocks");
  });
  return ok.sort((a, b) => (b.liquidity ?? 0) - (a.liquidity ?? 0))[0];
}

export function parsePinned(env = process.env.OUTCRY_PRIVATE_MINTS ?? "") {
  const out = new Map<string, string>();
  for (const part of env.split(",")) {
    const [k, v] = part.split("=").map((s) => s?.trim());
    if (k && v && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v)) out.set(k.toLowerCase(), v);
  }
  return out;
}

export class PrivateMarkets {
  private markets = new Map<string, PrivateMarket>();
  private at = 0;
  private loading?: Promise<void>;
  lastError?: string;

  constructor(private search: TokenSearch, private pinned = parsePinned(), private ttlMs = 30 * 60_000) {}

  /** Refresh from Jupiter (cached). */
  async refresh(force = false) {
    if (!force && Date.now() - this.at < this.ttlMs && this.markets.size) return;
    this.loading ??= (async () => {
      const next = new Map<string, PrivateMarket>();
      for (const c of PRIVATE_COMPANIES) {
        try {
          const pin = this.pinned.get(c.id);
          const list = await this.search(pin ?? c.search);
          const t = pin ? list.find((x) => x.id === pin) ?? { id: pin } : pickToken(c, list);
          if (!t) continue;
          next.set(c.id, {
            company: c,
            mint: t.id,
            symbol: t.symbol ?? c.name.toUpperCase(),
            name: t.name ?? c.name,
            icon: /^https:\/\//.test(t.icon ?? "") ? t.icon! : null,
            priceUsd: t.usdPrice ?? null,
            change24hPct: t.stats24h?.priceChange ?? null,
            liquidityUsd: t.liquidity ?? null,
            holders: t.holderCount ?? null,
            pinned: !!pin,
          });
        } catch (e) {
          this.lastError = (e as Error).message;
        }
      }
      if (next.size) { this.markets = next; this.at = Date.now(); }
    })().finally(() => { this.loading = undefined; });
    await this.loading;
  }

  async list() {
    await this.refresh().catch(() => undefined);
    const order = (m: PrivateMarket) => (m.company.kind === "pre-ipo" ? 0 : 1);
    return [...this.markets.values()].sort((a, b) => order(a) - order(b) || (b.liquidityUsd ?? 0) - (a.liquidityUsd ?? 0));
  }

  /** "OpenAI", "openai pre-ipo", "$OPENAI", "Anthropic stock" -> the trusted mint (sync, from cache). */
  mintFor(text: string): string | undefined {
    const q = text.toLowerCase().replace(/\$/g, "").replace(/\b(pre-?ipo|prestocks?|shares?|stocks?|tokens?|tokenized)\b/g, " ").replace(/\s+/g, " ").trim();
    if (!q) return undefined;
    for (const m of this.markets.values()) {
      if (m.company.aliases.includes(q) || m.symbol.toLowerCase() === q || m.company.id === q) return m.mint;
    }
    return undefined;
  }

  /** Market for a mint, if it is one of ours. */
  byMint(mint: string) {
    return [...this.markets.values()].find((m) => m.mint === mint);
  }

  /** The plain-language warning shown on every ticket for these tokens. */
  noteFor(mint: string): string | undefined {
    const m = this.byMint(mint);
    if (!m) return undefined;
    if (m.company.kind === "pre-ipo") {
      return `Pre-IPO token: it tracks ${m.company.name}'s private valuation through an investment vehicle (SPV). You don't own ${m.company.name} shares, ${m.company.name} doesn't endorse it, and prices can swing hard on thin trading. Not offered to US persons.`;
    }
    return `Tokenized ${m.company.name} share (${m.company.listed?.venue}: ${m.company.listed?.ticker}), issued by a third party. It tracks the listed stock but isn't the share itself. Not offered to US persons.`;
  }

  status() {
    return { companies: this.markets.size, cachedAt: this.at ? new Date(this.at).toISOString() : null, lastError: this.lastError ?? null, mints: Object.fromEntries([...this.markets.values()].map((m) => [m.company.id, { mint: m.mint, pinned: m.pinned }])) };
  }
}
