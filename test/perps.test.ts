import { describe, expect, it } from "vitest";
import { createOutcry } from "../src/app.js";
import { buildServer } from "../src/api/server.js";
import { LivePerps, PaperPerps, liquidationPrice, paperAsset, topUpUsd, type PerpsApi } from "../src/live/perps.js";
import { leverageIntent, parseAgent, parseLeverage } from "../src/llm/offline.js";

const ADDR = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";

function paper(prices: Record<string, number> = { SOL: 200, BTC: 90_000, ETH: 3_000 }) {
  const app = createOutcry({ mode: "paper" } as never);
  const u = app.users.create({ badge: "THI", jacket: "memes", residence: "CH", paperBalances: { USDC: 1000 } });
  const closes: string[] = [];
  const pp = new PaperPerps((id) => app.users.get(id).balances, (a: string) => prices[a], new Map(), new Map(), () => 20, (_u, c) => closes.push(c.reason));
  return { app, u, pp, prices, closes };
}

describe("paper leverage", () => {
  it("opens with collateral + fee, shows PnL, closes with profit back in USDC", () => {
    const { app, u, pp, prices } = paper();
    const p = pp.openPosition(u.id, { asset: "SOL", side: "long", collateralUsd: 100, leverage: 5 });
    expect(p.sizeUsd).toBe(500);
    expect(app.users.get(u.id).balances.USDC).toBeCloseTo(1000 - 100 - 0.3, 6);
    expect(p.liquidationPriceUsd).toBeCloseTo(liquidationPrice("long", 200, 100, 500), 6);
    expect(p.liquidationPriceUsd).toBeGreaterThan(155);
    expect(p.liquidationPriceUsd).toBeLessThan(165);
    prices.SOL = 220; // +10% x5 = +$50
    const v = pp.view(u.id)[0]!;
    expect(v.pnlUsd).toBeGreaterThan(49);
    expect(v.pnlUsd).toBeLessThan(50);
    const c = pp.closePosition(u.id, p.id);
    expect(c.pnlUsd).toBeCloseTo(v.pnlUsd, 1);
    expect(app.users.get(u.id).balances.USDC).toBeCloseTo(1000 - 0.3 + c.pnlUsd + 100 - 100, 1);
    expect(pp.view(u.id)).toHaveLength(0);
  });

  it("partial close keeps the rest open", () => {
    const { u, pp } = paper();
    const p = pp.openPosition(u.id, { asset: "ETH", side: "short", collateralUsd: 50, leverage: 4 });
    pp.closePosition(u.id, p.id, 50);
    const left = pp.view(u.id)[0]!;
    expect(left.sizeUsd).toBeCloseTo(100, 6);
    expect(left.collateralUsd).toBeCloseTo(25, 6);
  });

  it("liquidates (collateral lost, never more), and fires take profit / stop loss", () => {
    const { app, u, pp, prices, closes } = paper();
    pp.openPosition(u.id, { asset: "SOL", side: "long", collateralUsd: 100, leverage: 10 });
    const cash = app.users.get(u.id).balances.USDC!;
    prices.SOL = 150; // -25% at 10x: gone
    const out = pp.tick();
    expect(out[0]!.close.reason).toBe("liquidated");
    expect(out[0]!.close.pnlUsd).toBeCloseTo(-100, 6);
    expect(app.users.get(u.id).balances.USDC).toBeCloseTo(cash, 6);
    prices.SOL = 200;
    pp.openPosition(u.id, { asset: "SOL", side: "short", collateralUsd: 20, leverage: 2, tp: 180, sl: 210 });
    prices.SOL = 181;
    expect(pp.tick()).toHaveLength(0);
    prices.SOL = 179;
    expect(pp.tick()[0]!.close.reason).toBe("take_profit");
    pp.openPosition(u.id, { asset: "SOL", side: "long", collateralUsd: 20, leverage: 2, sl: 170 });
    prices.SOL = 169;
    expect(pp.tick()[0]!.close.reason).toBe("stop_loss");
    expect(closes).toEqual(["liquidated", "take_profit", "stop_loss"]);
  });

  it("refuses bad orders with plain reasons", () => {
    const { u, pp } = paper();
    expect(() => pp.openPosition(u.id, { asset: "SOL", side: "long", collateralUsd: 5, leverage: 2 })).toThrow(/at least \$10/);
    expect(() => pp.openPosition(u.id, { asset: "SOL", side: "long", collateralUsd: 20, leverage: 50 })).toThrow(/Max leverage on this market is 20x/);
    expect(() => pp.openPosition(u.id, { asset: "SOL", side: "long", collateralUsd: 20, leverage: 2, tp: 150 })).toThrow(/above the current price/);
    expect(() => pp.openPosition(u.id, { asset: "SOL", side: "short", collateralUsd: 20, leverage: 2, sl: 150 })).toThrow(/above the current price/);
    expect(() => pp.openPosition(u.id, { asset: "BTC", side: "long", collateralUsd: 5000, leverage: 2 })).toThrow(/paper USDC/);
  });
});

function live(over: { usdc?: number; sol?: number; custody?: string; sizeMicro?: string; positions?: Record<string, unknown>[] } = {}) {
  const calls: { inc: Record<string, unknown>[]; dec: Record<string, unknown>[]; exec: { action: string; serializedTxBase64: string }[]; signed: string[]; stamped: string[] } = { inc: [], dec: [], exec: [], signed: [], stamped: [] };
  const api: PerpsApi = {
    positions: async () => ({ dataList: (over.positions ?? []) as never }),
    increase: async (r) => (calls.inc.push(r), { positionPubkey: "Pos1", serializedTxBase64: "dW5zaWduZWQ=", quote: { sizeUsdDelta: over.sizeMicro ?? String(Math.round((r.inputToken === "USDC" ? Number(r.inputTokenAmount) : Number(r.inputTokenAmount) * 0.2) * Number(r.leverage))), leverage: String(r.leverage), averagePriceUsd: "200000000", liquidationPriceUsd: "161000000", openFeeUsd: "150000", priceImpactFeeUsd: "0" } }),
    decrease: async (r) => (calls.dec.push(r), { positionPubkey: "Pos1", serializedTxBase64: "Y2xvc2U=", quote: { sizeUsdDelta: "250000000", pnlAfterFeesUsd: "12500000", transferAmountUsd: "62500000", totalFeeUsd: "150000" } }),
    execute: async (r) => (calls.exec.push(r), { action: r.action, txid: "PerpSig1" }),
  };
  const wallets = {
    get: () => ({ address: ADDR, custody: over.custody ?? "server", credentialId: "cred" }),
    signSolana: async (_u: string, tx: string) => (calls.signed.push(tx), tx + "S"),
    signBody: (_u: string, tx: string) => JSON.stringify({ tx }),
    submitStampedSign: async (_u: string, body: string, stamp: string) => (calls.stamped.push(stamp), JSON.parse(body).tx + "P"),
  };
  const pilot = {
    blockedReason: (_u: string, ok: boolean) => (ok ? undefined : "Secure your account with a passkey first"),
    portfolio: async () => ({ sol: over.sol ?? 0.5, solUsd: (over.sol ?? 0.5) * 200, tokens: over.usdc ? [{ symbol: "USDC", amount: over.usdc }] : [] }),
  };
  const app = createOutcry({ mode: "paper" } as never);
  const trades = new Map();
  const lp = new LivePerps({ api, pilot: pilot as never, wallets: wallets as never, users: app.users, audit: app.audit, price: () => 200, trades, maxLeverage: 20 });
  return { lp, calls, trades };
}

describe("real leverage (Jupiter Perps)", () => {
  it("pays with USDC when there's enough, sends what the user asked, signs once after approval", async () => {
    const { lp, calls, trades } = live({ usdc: 80 });
    await expect(lp.quoteOpen("u1", false, { asset: "SOL", side: "long", collateralUsd: 50, leverage: 5 })).rejects.toThrow(/passkey/);
    const o = await lp.quoteOpen("u1", true, { asset: "SOL", side: "long", collateralUsd: 50, leverage: 5, tp: 260, sl: 180 });
    expect(calls.inc[0]).toMatchObject({ asset: "SOL", side: "long", inputToken: "USDC", inputTokenAmount: "50000000", leverage: "5", walletAddress: ADDR });
    expect(calls.inc[0]!.tpsl).toEqual([{ receiveToken: "USDC", triggerPrice: "260000000", requestType: "tp" }, { receiveToken: "USDC", triggerPrice: "180000000", requestType: "sl" }]);
    expect(o).toMatchObject({ sizeUsd: 250, payAsset: "USDC", liquidationPriceUsd: 161, entryPriceUsd: 200 });
    expect("tx" in o).toBe(false);
    await expect(lp.execute("u1", true, o.id, "")).rejects.toThrow(/passkey/);
    const t = await lp.execute("u1", true, o.id, "webauthn:x");
    expect(t).toMatchObject({ status: "sent", signature: "PerpSig1", kind: "open" });
    expect(calls.exec[0]).toEqual({ action: "increase-position", serializedTxBase64: "dW5zaWduZWQ=S" });
    await expect(lp.execute("u1", true, o.id, "webauthn:x")).rejects.toThrow(/already sent/);
    expect(trades.get("u1")).toHaveLength(1);
  });

  it("falls back to SOL, refuses when the wallet is short or the quote doesn't match", async () => {
    const a = live({ sol: 1 });
    await a.lp.quoteOpen("u1", true, { asset: "BTC", side: "short", collateralUsd: 50, leverage: 3 });
    expect(a.calls.inc[0]).toMatchObject({ inputToken: "SOL", inputTokenAmount: String(Math.round((50 / 200) * 1e9)) });
    await expect(live({ sol: 0.05 }).lp.quoteOpen("u1", true, { asset: "SOL", side: "long", collateralUsd: 50, leverage: 2 })).rejects.toThrow(/Add money/);
    await expect(live({ usdc: 100, sizeMicro: "900000000" }).lp.quoteOpen("u1", true, { asset: "SOL", side: "long", collateralUsd: 50, leverage: 2 })).rejects.toThrow(/didn't match/);
  });

  it("self-custodial wallets sign with the wallet passkey's stamp", async () => {
    const { lp, calls } = live({ usdc: 100, custody: "passkey" });
    const o = await lp.quoteOpen("u1", true, { asset: "ETH", side: "long", collateralUsd: 20, leverage: 2 });
    expect(o.turnkey?.credentialId).toBe("cred");
    await expect(lp.execute("u1", true, o.id, "webauthn:x")).rejects.toThrow(/wallet passkey/);
    await lp.execute("u1", true, o.id, "turnkey-passkey", "stamp1");
    expect(calls.stamped).toEqual(["stamp1"]);
    expect(calls.signed).toEqual([]);
  });

  it("closes the one matching position into USDC; asks which when ambiguous", async () => {
    const pos = (asset: string, side: string, pk: string) => ({ positionPubkey: pk, asset, side, leverage: "5", sizeUsd: "250000000", collateralUsd: "50000000", entryPriceUsd: "200000000", markPriceUsd: "210000000", liquidationPriceUsd: "161000000", pnlAfterFeesUsd: "12000000", pnlAfterFeesPct: "24", tpslRequests: [] });
    const { lp, calls } = live({ positions: [pos("SOL", "long", "P1"), pos("BTC", "short", "P2")] });
    const list = await lp.positions("u1");
    expect(list[0]).toMatchObject({ asset: "SOL", side: "long", sizeUsd: 250, pnlUsd: 12, liquidationPriceUsd: 161 });
    await expect(lp.quoteClose("u1", true, {})).rejects.toThrow(/Which one/);
    const c = await lp.quoteClose("u1", true, { asset: "SOL" });
    expect(calls.dec[0]).toMatchObject({ positionPubkey: "P1", receiveToken: "USDC", entirePosition: true });
    expect(c).toMatchObject({ kind: "close", pnlUsd: 12.5, receiveUsd: 62.5 });
    await lp.quoteClose("u1", true, { asset: "BTC", pct: 40 });
    expect(calls.dec[1]).toMatchObject({ positionPubkey: "P2", sizeUsdDelta: String(100e6) });
    await lp.execute("u1", true, c.id, "webauthn:x");
    expect(calls.exec[0]!.action).toBe("decrease-position");
  });
});

describe("leverage in chat", () => {
  it("reads leverage orders and leaves other messages alone", () => {
    expect(leverageIntent("long SOL 5x with $20")).toBe("open");
    expect(parseLeverage("long SOL 5x with $20")).toEqual({ asset: "SOL", side: "long", collateral_usd: 20, leverage: 5 });
    expect(parseLeverage("short bitcoin 10x 50 usdc tp 80000 sl 95000")).toEqual({ asset: "BTC", side: "short", collateral_usd: 50, leverage: 10, take_profit: 80000, stop_loss: 95000 });
    expect(leverageIntent("close my eth short")).toBe("close");
    expect(leverageIntent("show my leverage positions")).toBe("positions");
    expect(leverageIntent("how long does a sol transfer take")).toBeUndefined();
    expect(leverageIntent("buy $20 of SOL")).toBeUndefined();
  });

  it("opens a paper leverage ticket from chat and the paper position through the API", async () => {
    const s = await buildServer({ tickMs: 0, simLaunchEveryMs: 0, store: null, gate: null });
    const me = (await s.f.inject({ method: "POST", url: "/api/session", payload: {} })).json();
    const h = { authorization: `Bearer ${me.token}` };
    const r = (await s.f.inject({ method: "POST", url: "/api/chat", headers: h, payload: { text: "long SOL 3x with $20" } })).json();
    const card = r.cards.find((c: { type: string }) => c.type === "paper_perp");
    expect(card?.draft).toMatchObject({ asset: "SOL", side: "long", collateralUsd: 20, leverage: 3 });
    const p = (await s.f.inject({ method: "POST", url: "/api/perps/paper/open", headers: h, payload: { asset: "sol", side: "long", collateralUsd: 20, leverage: 3 } })).json();
    expect(p.sizeUsd).toBe(60);
    const st = (await s.f.inject({ method: "GET", url: "/api/perps", headers: h })).json();
    expect(st.paper.positions).toHaveLength(1);
    expect(st.real).toBeNull();
    const bad = await s.f.inject({ method: "POST", url: "/api/perps/paper/open", headers: h, payload: { asset: "DOGE", side: "long", collateralUsd: 20, leverage: 3 } });
    expect(bad.statusCode).toBe(400);
    const c = (await s.f.inject({ method: "POST", url: `/api/perps/paper/${p.id}/close`, headers: h, payload: {} })).json();
    expect(c.reason).toBe("closed");
    expect((await s.f.inject({ method: "POST", url: "/api/perps/open", headers: h, payload: { asset: "SOL", side: "long", collateralUsd: 20, leverage: 3 } })).statusCode).toBe(501);
    await s.f.close();
  });
});

describe("more leverage: up to 250x, stocks on paper, agents, add-money", () => {
  it("resolves stocks by ticker, name or token symbol", () => {
    const isStock = (t: string) => ["NVDA", "TSLA", "AAPL"].includes(t);
    expect(paperAsset("nvidia", isStock)).toBe("NVDA");
    expect(paperAsset("NVDAx", isStock)).toBe("NVDA");
    expect(paperAsset("$tsla", isStock)).toBe("TSLA");
    expect(paperAsset("bitcoin", isStock)).toBe("BTC");
    expect(paperAsset("DOGE", isStock)).toBeUndefined();
    expect(parseLeverage("long nvidia 5x with $50").asset).toBe("NVDA");
  });

  it("suggests a top-up that covers what's missing (card minimum $20)", () => {
    expect(topUpUsd(2)).toBe(20);
    expect(topUpUsd(18.2)).toBe(25);
    expect(topUpUsd(undefined)).toBe(25);
  });

  it("paper: 250x on SOL, 20x cap on stocks, real stocks explained; chat shows Add money when short", async () => {
    const s = await buildServer({ tickMs: 0, simLaunchEveryMs: 0, store: null, gate: null });
    const me = (await s.f.inject({ method: "POST", url: "/api/session", payload: {} })).json();
    const h = { authorization: `Bearer ${me.token}` };
    const open = (b: Record<string, unknown>) => s.f.inject({ method: "POST", url: "/api/perps/paper/open", headers: h, payload: { side: "long", collateralUsd: 20, ...b } });
    expect((await open({ asset: "SOL", leverage: 250 })).json().sizeUsd).toBe(5000);
    expect((await open({ asset: "SOL", leverage: 300 })).statusCode).toBe(400);
    expect((await open({ asset: "nvidia", leverage: 10 })).json().asset).toBe("NVDA");
    const tooMuch = await open({ asset: "TSLA", leverage: 25 });
    expect(tooMuch.statusCode).toBe(400);
    expect(tooMuch.json().error).toMatch(/20x/);
    const st = (await s.f.inject({ method: "GET", url: "/api/perps", headers: h })).json();
    expect(st.maxLeverage).toBe(250);
    expect(st.stockMaxLeverage).toBe(20);
    const chat = (await s.f.inject({ method: "POST", url: "/api/chat", headers: h, payload: { text: "short tesla 4x with $30" } })).json();
    expect(chat.cards.find((c: { type: string }) => c.type === "paper_perp")?.draft).toMatchObject({ asset: "TSLA", side: "short", leverage: 4, stock: true, maxLeverage: 20 });
    const real = (await s.f.inject({ method: "POST", url: "/api/chat", headers: h, payload: { text: "long nvidia 5x with $30 for real" } })).json();
    expect(real.reply).toMatch(/stocks isn't available yet/);
    await s.f.close();
  });

  it("real: a short wallet returns how much is missing", async () => {
    const { lp } = live({ sol: 0.0192 });
    const err = await lp.quoteOpen("u1", true, { asset: "SOL", side: "long", collateralUsd: 20, leverage: 5 }).catch((e) => e);
    expect(err.message).toMatch(/Add money/);
    expect(err.shortfallUsd).toBeGreaterThan(18);
  });

  it("agents: leverage only for rule agents within the market cap; trades from the agent's own wallet; kill closes", () => {
    const app = createOutcry({ mode: "paper" } as never);
    const user = app.users.create({ badge: "THI", jacket: "swaps", residence: "CH" });
    const spec = parseAgent("build me an agent that trades SOL on RSI with 10x leverage, short, $20 per trade") as Record<string, unknown>;
    expect(spec.leverage).toEqual({ x: 10, side: "short" });
    expect(leverageIntent("build me an agent that longs SOL with 5x leverage")).toBeUndefined();
    expect(() => app.agents.propose(user.id, { ...spec, leverage: { x: 300, side: "long" } })).toThrow();
    const nv = { ...spec, program: { ...(spec.program as object), asset: "NVDA" }, leverage: { x: 50, side: "long" } };
    expect(() => app.agents.propose(user.id, nv)).toThrow(/Max leverage on NVDA is 20x/);
    const { agent } = app.agents.propose(user.id, spec);
    expect(agent.spec.leverage).toEqual({ x: 10, side: "short" });
    expect(agent.spec.exit.stopLossPct).toBe(5); // 10x liquidates at a 10% move: the stop sits at half
    agent.balances = { USDC: 100 };
    const pos = app.agents.perps.openPosition(agent.id, { asset: "SOL", side: "short", collateralUsd: 20, leverage: 10 });
    expect(agent.balances.USDC).toBeCloseTo(100 - 20 - 200 * 0.0006, 6);
    expect(app.agents.perpPositionsOf(agent.id)[0]!.id).toBe(pos.id);
    app.agents.control(user.id, agent.id, "kill");
    expect(app.agents.perpPositionsOf(agent.id)).toHaveLength(0);
  });
});
