import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { configureJupiter, jupGet, jupTarget, jupiterStatus, resetJupiter } from "../src/data/jupiter-http.js";
import { PrivateMarkets } from "../src/live/private.js";
import { buildServer } from "../src/api/server.js";
import { FileStore, decode, encode } from "../src/core/persist.js";

afterEach(() => resetJupiter());

const res = (status: number, retryAfter?: string) => ({ status, ok: status < 400, headers: { get: (n: string) => (n === "retry-after" ? retryAfter ?? null : null) }, json: async () => [] });

describe("shared Jupiter budget", () => {
  it("does nothing until switched on (tests, browser)", async () => {
    const seen: string[] = [];
    await jupGet(async (u) => (seen.push(u), res(200)), "https://lite-api.jup.ag/tokens/v2/search?query=x");
    expect(seen).toEqual(["https://lite-api.jup.ag/tokens/v2/search?query=x"]);
    expect(jupiterStatus().budgetPerMin).toBeNull();
  });

  it("with a key: uses api.jup.ag and sends the key", async () => {
    configureJupiter({ apiKey: "k1", rpm: 6000 });
    expect(jupTarget("https://lite-api.jup.ag/price/v3?ids=a")).toEqual({ url: "https://api.jup.ag/price/v3?ids=a", headers: { "x-api-key": "k1" } });
    let init: RequestInit | undefined;
    await jupGet(async (_u, i) => ((init = i), res(200)), "https://lite-api.jup.ag/price/v3?ids=a");
    expect((init?.headers as Record<string, string>)["x-api-key"]).toBe("k1");
    configureJupiter({ rpm: 6000 });
    expect(jupTarget("https://lite-api.jup.ag/price/v3?ids=a").url).toBe("https://lite-api.jup.ag/price/v3?ids=a");
  });

  it("spaces background requests to the budget", async () => {
    configureJupiter({ rpm: 600 }); // one per 100 ms
    const t0 = Date.now();
    for (let i = 0; i < 4; i++) await jupGet(async () => res(200), "https://lite-api.jup.ag/x");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(280);
    expect(jupiterStatus()).toMatchObject({ budgetPerMin: 600, requests: 4, rateLimited: 0 });
  });

  it("on 429: pauses everyone for Retry-After, then retries", async () => {
    configureJupiter({ rpm: 60_000 });
    let n = 0;
    const t0 = Date.now();
    const r = await jupGet(async () => (++n === 1 ? res(429, "1") : res(200)), "https://lite-api.jup.ag/x");
    expect(r.status).toBe(200);
    expect(n).toBe(2);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(950);
    expect(jupiterStatus().rateLimited).toBe(1);
  });

  it("priority requests skip the queue but still respect a pause", async () => {
    configureJupiter({ rpm: 1 }); // one a minute for background
    await jupGet(async () => res(200), "https://lite-api.jup.ag/a");
    const t0 = Date.now();
    await jupGet(async () => res(200), "https://lite-api.jup.ag/b", { priority: true });
    expect(Date.now() - t0).toBeLessThan(200);
  });
});

describe("Pre-IPO keeps its last good data when Jupiter refuses", () => {
  it("a failed lookup keeps the previous entry instead of dropping the company", async () => {
    let limited = false;
    const tok = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, name, symbol: name.slice(0, 4).toUpperCase(), isVerified: true, dev: "Issuer111", usdPrice: 10, liquidity: 1e6, ...extra });
    const catalog = [tok("PreOpenAIxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "OpenAI (PreStocks)")];
    const pm = new PrivateMarkets(async (q) => {
      if (limited && q !== "PreStocks") throw new Error("Jupiter token search 429");
      return q === "PreStocks" ? catalog : q === "OpenAI" ? catalog : [];
    }, new Map(), 0, 0);
    await pm.refresh(true);
    expect(pm.get("openai")?.mint).toBe(catalog[0]!.id);
    limited = true;
    await pm.refresh(true);
    expect(pm.get("openai")?.mint).toBe(catalog[0]!.id);
    expect(pm.status().lastError).toMatch(/429/);
    limited = false;
    await pm.refresh(true);
    expect(pm.status().lastError).toBeNull();
  });
});

describe("saves never drop sections they don't recognise", () => {
  it("wallet links saved by a run with real money survive a run without it", async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "outcry-")), "state.json");
    const s1 = await buildServer({ store: new FileStore(file), tickMs: 0, simLaunchEveryMs: 0 });
    await s1.f.inject({ method: "POST", url: "/api/session", payload: {} });
    await s1.f.close();
    // Pretend an earlier run (with Turnkey configured) saved wallet links.
    const raw = JSON.parse(readFileSync(file, "utf8"));
    const data = decode<Record<string, unknown>>(raw.state);
    data.liveWallets = { wallets: new Map([["user_1", { address: "6PNEAwwNC4HEKMubi6gpNYY9cb8EnWF8qB5b2oEXyCW1", subOrgId: "sub1" }]]) };
    raw.state = encode(data);
    writeFileSync(file, JSON.stringify(raw));
    // This run has no real money set up: it must still write the links back.
    const s2 = await buildServer({ store: new FileStore(file), tickMs: 0, simLaunchEveryMs: 0 });
    await s2.f.inject({ method: "POST", url: "/api/session", payload: {} });
    await s2.persistence!.flush();
    await s2.f.close();
    const after = decode<Record<string, { wallets: Map<string, { address: string }> }>>(JSON.parse(readFileSync(file, "utf8")).state);
    expect(after.liveWallets?.wallets.get("user_1")?.address).toBe("6PNEAwwNC4HEKMubi6gpNYY9cb8EnWF8qB5b2oEXyCW1");
  });
});
