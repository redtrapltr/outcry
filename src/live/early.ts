/**
 * Early rounds: live token raises for new projects (MetaDAO launchpad on Solana),
 * plus raises an admin adds by hand. Read-only: users join on the launchpad's own
 * page. MetaDAO's launches API isn't fully documented, so every field is read
 * defensively and anything that doesn't parse is dropped.
 */
export interface EarlyRound {
  id: string;
  name: string;
  symbol: string | null;
  blurb: string | null;
  source: "MetaDAO" | "Outcry";
  url: string;
  icon: string | null;
  /** USD (USDC). */
  goalUsd: number | null;
  committedUsd: number | null;
  backers: number | null;
  startsAt: string | null;
  endsAt: string | null;
}

export interface ManualRound {
  id: string;
  name: string;
  url: string;
  blurb?: string;
  goalUsd?: number;
  endsAt?: string;
  addedBy: string;
  at: string;
}

type Raw = Record<string, unknown>;
const pick = (o: Raw, ...keys: string[]) => {
  for (const k of keys) {
    const v = k.split(".").reduce<unknown>((x, p) => (x && typeof x === "object" ? (x as Raw)[p] : undefined), o);
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
};
const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : undefined);
const num = (v: unknown) => {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : undefined;
};
/** USDC may come as raw units (6 decimals); a "goal" above $10B is surely raw. */
const usdc = (v: unknown, raw?: boolean) => {
  const n = num(v);
  if (n === undefined) return null;
  return raw || n > 1e10 ? n / 1e6 : n;
};
const time = (v: unknown) => {
  if (v === undefined) return null;
  const n = num(v);
  const d = n !== undefined ? new Date(n < 1e12 ? n * 1000 : n) : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
const https = (v: unknown) => (typeof v === "string" && /^https:\/\//.test(v) ? v : null);

/** Turn MetaDAO's launches response (array, or {launches|data: [...]}) into rounds. */
export function parseMetaDaoLaunches(body: unknown): EarlyRound[] {
  const list = Array.isArray(body) ? body : ((body as Raw)?.launches ?? (body as Raw)?.data ?? []);
  if (!Array.isArray(list)) return [];
  const out: EarlyRound[] = [];
  for (const item of list as Raw[]) {
    if (!item || typeof item !== "object") continue;
    const id = str(pick(item, "launchAddress", "address", "launch", "id", "pubkey"));
    const name = str(pick(item, "projectName", "name", "tokenName", "token.name", "metadata.name"));
    if (!id || !name) continue;
    const rawUnits = num(pick(item, "minimumRaise", "minimumRaiseAmount")) !== undefined && (num(pick(item, "minimumRaise", "minimumRaiseAmount")) ?? 0) > 1e9;
    out.push({
      id: `metadao:${id}`,
      name: name.slice(0, 60),
      symbol: str(pick(item, "symbol", "tokenSymbol", "token.symbol"))?.slice(0, 12) ?? null,
      blurb: str(pick(item, "description", "tagline", "metadata.description"))?.slice(0, 220) ?? null,
      source: "MetaDAO",
      url: https(pick(item, "url", "launchUrl", "link", "website")) ?? `https://www.metadao.fi/projects/${encodeURIComponent(str(pick(item, "slug")) ?? id)}`,
      icon: https(pick(item, "image", "imageUrl", "icon", "logo", "token.icon", "metadata.image")),
      goalUsd: usdc(pick(item, "minimumRaise", "minimumRaiseAmount", "goal", "target"), rawUnits),
      committedUsd: usdc(pick(item, "totalCommitted", "committed", "raised", "totalCommittedAmount"), rawUnits),
      backers: num(pick(item, "committerCount", "funders", "backers")) ?? null,
      startsAt: time(pick(item, "startTime", "startsAt", "unixTimestampStarted", "start")),
      endsAt: time(pick(item, "endTime", "endsAt", "closeTime", "end")),
    });
  }
  return out;
}

export class EarlyRounds {
  private cache: { at: number; rounds: EarlyRound[] } | null = null;
  lastError?: string;

  constructor(private fetchLive: () => Promise<unknown>, private manual: () => ManualRound[], private ttlMs = 5 * 60_000) {}

  async list(now = Date.now()): Promise<EarlyRound[]> {
    if (!this.cache || now - this.cache.at > this.ttlMs) {
      try {
        this.cache = { at: now, rounds: parseMetaDaoLaunches(await this.fetchLive()) };
        this.lastError = undefined;
      } catch (e) {
        this.lastError = (e as Error).message;
        this.cache = { at: now, rounds: this.cache?.rounds ?? [] };
      }
    }
    const manual: EarlyRound[] = this.manual().map((m) => ({ id: m.id, name: m.name, symbol: null, blurb: m.blurb ?? null, source: "Outcry", url: m.url, icon: null, goalUsd: m.goalUsd ?? null, committedUsd: null, backers: null, startsAt: m.at, endsAt: m.endsAt ?? null }));
    // Live and not yet ended, soonest to close first.
    return [...this.cache.rounds, ...manual]
      .filter((r) => !r.endsAt || Date.parse(r.endsAt) > now)
      .sort((a, b) => (a.endsAt ? Date.parse(a.endsAt) : Infinity) - (b.endsAt ? Date.parse(b.endsAt) : Infinity));
  }

  status() {
    return { cached: this.cache?.rounds.length ?? 0, lastError: this.lastError ?? null };
  }
}
