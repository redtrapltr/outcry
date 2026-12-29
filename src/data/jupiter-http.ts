/**
 * One shared request budget for Jupiter's token and price APIs.
 *
 * Every background lookup (stock tokens, Pre-IPO tokens, holder counts, price
 * fallbacks) goes through jupGet: requests are spaced to stay under the budget,
 * a 429 pauses everyone for as long as Jupiter asks (Retry-After, else a growing
 * backoff) and the request is retried, and with a JUPITER_API_KEY the keyless
 * lite-api host (shared per IP, easily exhausted on cloud hosts) is swapped for
 * api.jup.ag with the key.
 *
 * Off until configureJupiter() is called (tests and the browser build are unaffected).
 */
export interface JupiterBudgetConfig {
  apiKey?: string;
  /** Requests per minute for background lookups. Leave headroom for trades. */
  rpm?: number;
}

const st = {
  on: false,
  apiKey: undefined as string | undefined,
  gapMs: 1_500,
  nextAt: 0,
  cooldownUntil: 0,
  backoffMs: 5_000,
  requests: 0,
  limited: 0,
  lastLimitedAt: null as string | null,
};

export function configureJupiter(cfg: JupiterBudgetConfig) {
  st.on = true;
  st.apiKey = cfg.apiKey?.trim() || undefined;
  st.gapMs = Math.ceil(60_000 / Math.max(1, cfg.rpm ?? 40));
}

/** Test hook. */
export function resetJupiter() {
  Object.assign(st, { on: false, apiKey: undefined, gapMs: 1_500, nextAt: 0, cooldownUntil: 0, backoffMs: 5_000, requests: 0, limited: 0, lastLimitedAt: null });
}

export function jupiterStatus() {
  return {
    budgetPerMin: st.on ? Math.floor(60_000 / st.gapMs) : null,
    keyed: !!st.apiKey,
    requests: st.requests,
    rateLimited: st.limited,
    lastRateLimitedAt: st.lastLimitedAt,
    pausedForMs: Math.max(0, st.cooldownUntil - Date.now()),
  };
}

/** The URL and headers to use: lite-api becomes api.jup.ag when a key is set. */
export function jupTarget(url: string): { url: string; headers: Record<string, string> } {
  if (!st.apiKey) return { url, headers: {} };
  const u = url.replace("https://lite-api.jup.ag/", "https://api.jup.ag/");
  return { url: u, headers: u.startsWith("https://api.jup.ag/") ? { "x-api-key": st.apiKey } : {} };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait for a slot in the shared budget (and any 429 pause). Priority requests only wait out a pause. */
async function slot(priority = false) {
  for (;;) {
    const now = Date.now();
    const at = Math.max(priority ? 0 : st.nextAt, st.cooldownUntil, now);
    if (at <= now) {
      st.nextAt = now + st.gapMs;
      return;
    }
    await sleep(at - now);
  }
}

type Res = { status: number; ok?: boolean; headers?: { get(name: string): string | null } };

/**
 * GET through the shared budget. `f` is the caller's fetch (tests pass fakes);
 * it receives the possibly-rewritten URL and the key header.
 */
export async function jupGet<R extends Res>(f: (url: string, init?: RequestInit) => Promise<R>, url: string, opts: { priority?: boolean; tries?: number } = {}): Promise<R> {
  if (!st.on) return f(url);
  const t = jupTarget(url);
  const tries = opts.tries ?? 3;
  let r!: R;
  for (let i = 0; i < tries; i++) {
    await slot(opts.priority);
    st.requests++;
    r = await f(t.url, Object.keys(t.headers).length ? { headers: t.headers, signal: AbortSignal.timeout(10_000) } : undefined);
    if (r.status !== 429) {
      st.backoffMs = 5_000;
      return r;
    }
    st.limited++;
    st.lastLimitedAt = new Date().toISOString();
    const ra = Number(r.headers?.get?.("retry-after"));
    const wait = Number.isFinite(ra) && ra > 0 ? Math.min(120_000, ra * 1000) : st.backoffMs;
    st.backoffMs = Math.min(60_000, st.backoffMs * 2);
    st.cooldownUntil = Math.max(st.cooldownUntil, Date.now() + wait);
  }
  return r;
}
