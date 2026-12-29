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
  { id: "neuralink", name: "Neuralink", kind: "pre-ipo", aliases: ["neuralink"], search: "Neuralink PreStocks", blurb: "Brain-computer interfaces. Still private." },
  { id: "figure", name: "Figure AI", kind: "pre-ipo", aliases: ["figure", "figure ai"], search: "Figure AI PreStocks", blurb: "Humanoid robots. Still private." },
  { id: "perplexity", name: "Perplexity", kind: "pre-ipo", aliases: ["perplexity", "perplexity ai"], search: "Perplexity PreStocks", blurb: "AI search engine. Still private." },
  { id: "databricks", name: "Databricks", kind: "pre-ipo", aliases: ["databricks"], search: "Databricks PreStocks", blurb: "Data and AI platform. Still private." },
  { id: "kraken", name: "Kraken", kind: "pre-ipo", aliases: ["kraken"], search: "Kraken PreStocks", blurb: "Crypto exchange. Still private." },
  { id: "ssi", name: "Safe Superintelligence", kind: "pre-ipo", aliases: ["ssi", "safe superintelligence"], search: "Safe Superintelligence PreStocks", blurb: "AI lab founded by Ilya Sutskever. Still private." },
  { id: "groq", name: "Groq", kind: "pre-ipo", aliases: ["groq"], search: "Groq PreStocks", blurb: "AI inference chips. Still private." },
  { id: "harvey", name: "Harvey", kind: "pre-ipo", aliases: ["harvey", "harvey ai"], search: "Harvey PreStocks", blurb: "AI for lawyers. Still private." },
  { id: "oura", name: "Oura", kind: "pre-ipo", aliases: ["oura", "oura ring"], search: "Oura PreStocks", blurb: "Smart ring. Still private." },
  { id: "discord", name: "Discord", kind: "pre-ipo", aliases: ["discord"], search: "Discord PreStocks", blurb: "Chat for communities. Still private." },
  { id: "epic", name: "Epic Games", kind: "pre-ipo", aliases: ["epic", "epic games", "fortnite"], search: "Epic Games PreStocks", blurb: "Fortnite and Unreal Engine. Still private." },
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
  /** Creator / issuer wallet, when Jupiter reports it. */
  dev?: string;
  launchpad?: string;
}

const PRESTOCKS_NAME = /prestocks/i;
/** "Figure AI tokenized stock (PreStocks)" / "OpenAI PreStocks" -> "Figure AI" / "OpenAI". */
export const companyFromName = (n: string) => n.replace(/\(?\s*prestocks\s*\)?/i, "").replace(/\btokenized stock\b/i, "").replace(/\s+/g, " ").trim();
/** Looks like a pump.fun / launchpad meme coin rather than a security token. */
const isMemeish = (t: JupToken) => /(pump|bonk|moon)$/i.test(t.id) || !!t.launchpad;
/** Tokenized public-share formats we accept (xStocks, Ondo, Backed, Sunrise/Backpack...). */
const SHARE_NAME = /\bxstock\b|tokenized (stock|share|equity)|\bondo\b|\bbacked\b|\bsunrise\b|\bbackpack\b/i;

export interface PrivateMarket {
  company: PrivateCompany;
  /** What a buy uses: the public share once it exists, else the pre-IPO token. */
  mint: string;
  /** The PreStocks pre-IPO token, if any. */
  preMint: string | null;
  /** The tokenized public share, once the company has listed. */
  publicMint: string | null;
  publicSymbol: string | null;
  /** Public now (listed by us, or a verified public-share token appeared). */
  isPublic: boolean;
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

export interface IpoEvent {
  companyId: string;
  name: string;
  kind: "listed" | "move" | "news";
  text: string;
  at: string;
}

/**
 * Pick the one token we trust for a company, or none.
 * Pre-IPO: named PreStocks, "Pre" mint prefix, never a meme coin, and either verified
 * on Jupiter or minted by the same issuer as a verified PreStocks token.
 * Public share: a known tokenized-stock format whose symbol fits the ticker, verified, never a meme coin.
 */
export function pickToken(c: PrivateCompany, list: JupToken[], issuers: Set<string> = new Set()): JupToken | undefined {
  const name = c.name.toLowerCase();
  const ok = list.filter((t) => {
    if (isMemeish(t)) return false;
    const n = (t.name ?? "").toLowerCase();
    if (!n.includes(name)) return false;
    if (c.kind === "pre-ipo") return PRESTOCKS_NAME.test(n) && t.id.startsWith("Pre") && (!!t.isVerified || (!!t.dev && issuers.has(t.dev)));
    if (!t.isVerified || PRESTOCKS_NAME.test(n)) return false;
    const sym = (t.symbol ?? "").toUpperCase();
    const tk = c.listed?.ticker?.toUpperCase();
    const symOk = tk ? [tk, `${tk}X`, `${tk}ON`].includes(sym) : /^[A-Z]{1,6}(X|ON)$/.test(sym);
    return symOk && (SHARE_NAME.test(n) || !!tk);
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
  issuerCount = 0;
  catalogSize = 0;

  constructor(private search: TokenSearch, private pinned = parsePinned(), private ttlMs = 30 * 60_000, private gapMs = 250) {}

  /** Refresh from Jupiter (cached). */
  async refresh(force = false) {
    if (!force && Date.now() - this.at < this.ttlMs && this.markets.size) return;
    this.loading ??= (async () => {
      const next = new Map<string, PrivateMarket>();
      let failed = false;
      const pause = () => new Promise((r) => setTimeout(r, this.gapMs));
      // 1) Discover the PreStocks catalog and learn who issues the verified ones.
      const catalog = await this.search("PreStocks").catch((e) => { this.lastError = (e as Error).message; failed = true; return [] as JupToken[]; });
      const issuers = new Set<string>(catalog.filter((t) => t.isVerified && PRESTOCKS_NAME.test(t.name ?? "") && t.id.startsWith("Pre") && t.dev).map((t) => t.dev!));
      this.issuerCount = issuers.size;
      this.catalogSize = catalog.length;
      const known = new Set(PRIVATE_COMPANIES.map((c) => c.name.toLowerCase()));
      const discovered: PrivateCompany[] = [];
      for (const t of catalog) {
        if (!PRESTOCKS_NAME.test(t.name ?? "") || !t.id.startsWith("Pre") || isMemeish(t)) continue;
        if (!t.isVerified && !(t.dev && issuers.has(t.dev))) continue;
        const nm = companyFromName(t.name ?? "");
        if (!nm || known.has(nm.toLowerCase())) continue;
        known.add(nm.toLowerCase());
        const id = nm.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
        discovered.push({ id, name: nm, kind: "pre-ipo", aliases: [nm.toLowerCase()], search: nm, blurb: "Private company." });
      }
      // 2) One search per company finds both its PreStocks token and any public share.
      for (const c of [...PRIVATE_COMPANIES, ...discovered]) {
        try {
          const pin = this.pinned.get(c.id);
          await pause();
          const list = await this.search(c.name);
          const all = [...list, ...catalog];
          let pre = pickToken({ ...c, kind: "pre-ipo" }, all, issuers);
          let pub = pickToken({ ...c, kind: "listed" }, list, issuers);
          if (pin) {
            const pinned = all.find((x) => x.id === pin) ?? (await this.search(pin)).find((x) => x.id === pin) ?? { id: pin };
            if (PRESTOCKS_NAME.test(pinned.name ?? "") || pin.startsWith("Pre")) pre = pinned; else pub = pinned;
          }
          const main = pub ?? pre;
          if (!main) continue;
          next.set(c.id, {
            company: c,
            mint: main.id,
            preMint: pre?.id ?? null,
            publicMint: pub?.id ?? null,
            publicSymbol: pub?.symbol ?? null,
            isPublic: c.kind === "listed" || !!pub,
            symbol: main.symbol ?? c.name.toUpperCase(),
            name: main.name ?? c.name,
            icon: /^https:\/\//.test(main.icon ?? "") ? main.icon! : /^https:\/\//.test(pre?.icon ?? "") ? pre!.icon! : null,
            priceUsd: main.usdPrice ?? null,
            change24hPct: main.stats24h?.priceChange ?? null,
            liquidityUsd: main.liquidity ?? null,
            holders: main.holderCount ?? null,
            pinned: !!pin,
          });
        } catch (e) {
          this.lastError = (e as Error).message;
          failed = true;
          // Keep what we had for this company rather than dropping it.
          const prev = this.markets.get(c.id);
          if (prev) next.set(c.id, prev);
        }
      }
      if (!failed) this.lastError = undefined;
      this.detect(next);
      if (next.size) { this.markets = next; this.at = Date.now(); }
    })().finally(() => { this.loading = undefined; });
    await this.loading;
  }

  /** Called for IPO events (a company listed, a big move, admin news). */
  onEvent?: (e: IpoEvent) => void;
  private moveAlerted = new Map<string, string>();

  /** Compare the new snapshot with the last one and raise events. */
  private detect(next: Map<string, PrivateMarket>) {
    const day = new Date().toISOString().slice(0, 10);
    for (const [id, m] of next) {
      const prev = this.markets.get(id);
      if (prev && m.company.kind === "pre-ipo" && m.publicMint && !prev.publicMint) {
        this.emit({ companyId: id, name: m.company.name, kind: "listed", text: `${m.company.name} is now public: its tokenized shares${m.publicSymbol ? ` (${m.publicSymbol})` : ""} are live. If you hold the pre-IPO token, convert it in one tap from Pre-IPO.` });
      }
      const ch = m.change24hPct;
      if (prev && ch !== null && Math.abs(ch) >= 15 && this.moveAlerted.get(id) !== day) {
        this.moveAlerted.set(id, day);
        this.emit({ companyId: id, name: m.company.name, kind: "move", text: `${m.company.name} ${m.isPublic ? "shares" : "pre-IPO token"} ${ch >= 0 ? "up" : "down"} ${Math.abs(ch).toFixed(1)}% in 24h${m.priceUsd !== null ? `, now $${m.priceUsd.toFixed(2)}` : ""}.` });
      }
    }
  }

  emit(e: Omit<IpoEvent, "at">) {
    this.onEvent?.({ ...e, at: new Date().toISOString() });
  }

  /** A held pre-IPO token that can now be swapped into public shares. */
  conversionFor(mint: string) {
    const m = [...this.markets.values()].find((x) => x.preMint === mint && x.publicMint);
    return m ? { companyId: m.company.id, name: m.company.name, fromMint: mint, toMint: m.publicMint!, toSymbol: m.publicSymbol ?? m.company.listed?.ticker ?? "shares" } : undefined;
  }

  /** Every mint (pre-IPO or public) that belongs to a company. */
  mintsOf(companyId: string) {
    const m = this.markets.get(companyId);
    return m ? [m.preMint, m.publicMint].filter((x): x is string => !!x) : [];
  }

  get(companyId: string) {
    return this.markets.get(companyId);
  }

  async list() {
    await this.refresh().catch(() => undefined);
    const order = (m: PrivateMarket) => (m.isPublic ? 1 : 0);
    return [...this.markets.values()].sort((a, b) => order(a) - order(b) || (b.liquidityUsd ?? 0) - (a.liquidityUsd ?? 0));
  }

  /** "OpenAI", "openai pre-ipo", "$OPENAI", "Anthropic stock" -> the trusted mint (sync, from cache). */
  mintFor(text: string): string | undefined {
    const q = text.toLowerCase().replace(/\$/g, "").replace(/\b(pre-?ipo|prestocks?|shares?|stocks?|tokens?|tokenized)\b/g, " ").replace(/\s+/g, " ").trim();
    if (!q) return undefined;
    for (const m of this.markets.values()) {
      if (m.company.aliases.includes(q) || m.company.name.toLowerCase() === q || m.symbol.toLowerCase() === q || m.company.id === q) return m.mint;
    }
    return undefined;
  }

  /** The company a free-text message names ("buy $20 of neuralink pre ipo"), if any. */
  findInText(text: string): string | undefined {
    const t = ` ${text.toLowerCase().replace(/[^a-z0-9.\s]/g, " ")} `;
    const hits = [...this.markets.values()].filter((m) => [...m.company.aliases, m.company.name.toLowerCase()].some((a) => t.includes(` ${a} `)));
    return hits.length === 1 ? hits[0]!.company.name : undefined;
  }

  /** Market for a mint, if it is one of ours. */
  byMint(mint: string) {
    return [...this.markets.values()].find((m) => m.mint === mint || m.preMint === mint || m.publicMint === mint);
  }

  /** The plain-language warning shown on every ticket for these tokens. */
  noteFor(mint: string): string | undefined {
    const m = this.byMint(mint);
    if (!m) return undefined;
    if (mint === m.preMint) {
      return `Pre-IPO token: it tracks ${m.company.name}'s private valuation through an investment vehicle (SPV). You don't own ${m.company.name} shares, ${m.company.name} doesn't endorse it, and prices can swing hard on thin trading. Not offered to US persons.`;
    }
    const where = m.company.listed ? ` (${m.company.listed.venue}: ${m.company.listed.ticker})` : "";
    return `Tokenized ${m.company.name} share${where}, issued by a third party. It tracks the listed stock but isn't the share itself. Not offered to US persons.`;
  }

  status() {
    return { companies: this.markets.size, catalogSize: this.catalogSize, trustedIssuers: this.issuerCount, cachedAt: this.at ? new Date(this.at).toISOString() : null, lastError: this.lastError ?? null, mints: Object.fromEntries([...this.markets.values()].map((m) => [m.company.id, { mint: m.mint, pinned: m.pinned }])) };
  }
}
