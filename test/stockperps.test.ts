import { describe, expect, it } from "vitest";
import { createOutcry } from "../src/app.js";
import { LiveStockPerps } from "../src/live/stockperps.js";
import { kitToWeb3 } from "../src/live/phoenix.js";
import type { PhoenixVenue, PhxTrader } from "../src/live/phoenix.js";

const ADDR = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";

function setup(over: { registered?: boolean; free?: number; usdc?: number; sol?: number; custody?: string; mode?: "on" | "admins" | "off"; admin?: boolean; simFail?: string; book?: [number, number][]; positions?: PhxTrader["positions"] } = {}) {
  const calls: string[] = [];
  const trader: PhxTrader = { registered: over.registered ?? false, freeUsd: over.free ?? 0, positions: over.positions ?? [] };
  const venue: PhoenixVenue = {
    markets: async () => [
      { symbol: "TSLA", ticker: "TSLA", name: "Tesla", kind: "stock", maxLeverage: 20, priceUsd: 250, takerFee: 0.0005, status: "active", logo: null },
      { symbol: "MU", ticker: "MU", name: "Micron", kind: "stock", maxLeverage: 15, priceUsd: 100, takerFee: 0.0005, status: "active", logo: null },
      { symbol: "SOL", ticker: "SOL", name: "Solana", kind: "crypto", maxLeverage: 50, priceUsd: 200, takerFee: 0.0005, status: "active", logo: null },
    ],
    trader: async () => trader,
    fillPrice: async (sym, side, units) => {
      const book = over.book ?? [[sym === "MU" ? 100.04 : 250.1, 1000]];
      let left = units, cost = 0;
      for (const [p, q] of book) { const t = Math.min(left, q); cost += t * p; left -= t; }
      return { avg: left > 1e-9 ? null : cost / units, mid: 250 };
    },
    registerTx: async () => (calls.push("build:register"), "dHhSZWc="),
    sendRegister: async (signed) => (calls.push(`phoenix-send:${signed}`), (trader.registered = true), "sigReg"),
    depositTx: async (_a, usd) => (calls.push(`build:deposit:${usd}`), "dHhEZXA="),
    orderTx: async (p) => (calls.push(`build:order:${p.side}:${p.units.toFixed(4)}:${p.collateralUsd ?? 0}:${p.reduceOnly ? "reduce" : "open"}:${p.tp ?? ""}:${p.sl ?? ""}`), { tx: "dHhPcmQ=", estLiquidationUsd: 200 }),
    withdrawTx: async (_a, usd) => (calls.push(`build:withdraw:${usd}`), "dHhXZA=="),
  };
  const rpc = {
    simulate: async (tx: string) => (calls.push(`sim:${tx}`), over.simFail && tx === over.simFail ? "InstructionError custom 6001" : undefined),
    send: async (tx: string) => (calls.push(`send:${tx}`), `sig:${tx}`),
    confirm: async () => undefined,
  };
  const wallets = {
    get: () => ({ address: ADDR, custody: over.custody ?? "server", credentialId: "cred" }),
    signSolana: async (_u: string, tx: string) => (calls.push(`sign:${tx}`), `${tx}S`),
    signBody: (_u: string, tx: string) => JSON.stringify({ tx }),
    submitStampedSign: async (_u: string, body: string, stamp: string) => (calls.push(`stamp:${stamp}`), `${JSON.parse(body).tx}P`),
  };
  const pilot = {
    blockedReason: (_u: string, ok: boolean) => (ok ? undefined : "Secure your account with a passkey first"),
    portfolio: async () => ({ sol: over.sol ?? 0.1, solUsd: (over.sol ?? 0.1) * 200, tokens: [{ symbol: "USDC", amount: over.usdc ?? 100 }] }),
  };
  const app = createOutcry({ mode: "paper" } as never);
  const trades = new Map();
  const sp = new LiveStockPerps({ venue, rpc, pilot: pilot as never, wallets: wallets as never, audit: app.audit, trades, mode: () => over.mode ?? "on", isAdmin: () => !!over.admin });
  return { sp, calls, trades, trader };
}

describe("real stock leverage (Phoenix)", () => {
  it("first trade: opens the account, deposits only what's missing, then places the order; one approval, each step simulated first", async () => {
    const { sp, calls, trades } = setup({ free: 5 });
    const o = await sp.quoteOpen("u1", true, { asset: "tsla", side: "long", collateralUsd: 20, leverage: 5, tp: 300, sl: 230 });
    expect(o.steps.map((s) => s.kind)).toEqual(["register", "deposit", "order"]);
    expect(o).toMatchObject({ asset: "TSLA", sizeUsd: 100, depositUsd: 15.05, units: 0.4 });
    expect("pending" in o).toBe(false);
    await expect(sp.step("u1", true, o.id, {})).rejects.toThrow(/Approve with your passkey/);
    const r = await sp.step("u1", true, o.id, { approval: "webauthn:x" });
    expect(r).toMatchObject({ done: true, status: "sent" });
    expect(calls).toEqual([
      "build:register", "sim:dHhSZWc=", "sign:dHhSZWc=", "phoenix-send:dHhSZWc=S",
      "build:deposit:15.05", "sim:dHhEZXA=", "sign:dHhEZXA=", "send:dHhEZXA=S",
      "build:order:buy:0.4000:20:open:300:230", "sim:dHhPcmQ=", "sign:dHhPcmQ=", "send:dHhPcmQ=S",
    ]);
    expect(trades.get("u1")).toHaveLength(1);
    // Asking again returns the same result; nothing is sent twice.
    await sp.step("u1", true, o.id, { approval: "webauthn:x" });
    expect(calls.filter((c) => c.startsWith("send:"))).toHaveLength(2);
    expect(trades.get("u1")).toHaveLength(1);
  });

  it("stops before sending when a step's simulation fails, and says where the money is", async () => {
    const { sp, calls } = setup({ registered: true, simFail: "dHhPcmQ=" });
    const o = await sp.quoteOpen("u1", true, { asset: "TSLA", side: "short", collateralUsd: 20, leverage: 3 });
    const r = (await sp.step("u1", true, o.id, { approval: "ok" })) as { status: string; error: string; note: string };
    expect(r.status).toBe("failed");
    expect(r.error).toMatch(/Stopped before sending.*Nothing was sent/);
    expect(r.note).toMatch(/safe in your Phoenix balance/);
    expect(calls).not.toContain("send:dHhPcmQ=S");
    expect(calls).toContain("send:dHhEZXA=S");
  });

  it("self-custodial wallets sign every step with the wallet passkey", async () => {
    const { sp, calls } = setup({ registered: true, custody: "passkey" });
    const o = await sp.quoteOpen("u1", true, { asset: "MU", side: "long", collateralUsd: 10, leverage: 2 });
    let r = await sp.step("u1", true, o.id, {});
    expect(r).toMatchObject({ done: false, step: 1, steps: 2 });
    r = await sp.step("u1", true, o.id, { stamp: "s1" });
    expect(r).toMatchObject({ done: false, step: 2, steps: 2 });
    r = await sp.step("u1", true, o.id, { stamp: "s2" });
    expect(r).toMatchObject({ done: true, status: "sent" });
    expect(calls.filter((c) => c.startsWith("stamp:"))).toEqual(["stamp:s1", "stamp:s2"]);
    expect(calls.some((c) => c.startsWith("sign:"))).toBe(false);
  });

  it("guards: leverage cap per market, thin book, USDC needed (with SOL to convert), access while testing", async () => {
    await expect(setup().sp.quoteOpen("u1", true, { asset: "MU", side: "long", collateralUsd: 20, leverage: 16 })).rejects.toThrow(/Max leverage on MU is 15x/);
    await expect(setup().sp.quoteOpen("u1", true, { asset: "NFLX", side: "long", collateralUsd: 20, leverage: 2 })).rejects.toThrow(/no leverage market yet.*TSLA, MU/);
    await expect(setup({ book: [[255, 10]] }).sp.quoteOpen("u1", true, { asset: "TSLA", side: "long", collateralUsd: 20, leverage: 5 })).rejects.toThrow(/fill about 2.0% away/);
    await expect(setup({ book: [[250, 0.1]] }).sp.quoteOpen("u1", true, { asset: "TSLA", side: "long", collateralUsd: 20, leverage: 5 })).rejects.toThrow(/Not enough TSLA/);
    const e = await setup({ usdc: 3, sol: 1 }).sp.quoteOpen("u1", true, { asset: "TSLA", side: "long", collateralUsd: 20, leverage: 2 }).catch((x) => x);
    expect(e.code).toBe("need_usdc");
    expect(e.message).toMatch(/convert some SOL/);
    expect(e.shortfallUsd).toBeCloseTo(17.02, 2);
    await expect(setup({ mode: "admins" }).sp.quoteOpen("u1", true, { asset: "TSLA", side: "long", collateralUsd: 20, leverage: 2 })).rejects.toThrow(/being tested/);
    await setup({ mode: "admins", admin: true }).sp.quoteOpen("u1", true, { asset: "TSLA", side: "long", collateralUsd: 20, leverage: 2 });
    await expect(setup().sp.quoteOpen("u1", false, { asset: "TSLA", side: "long", collateralUsd: 20, leverage: 2 })).rejects.toThrow(/passkey/);
  });

  it("closes reduce-only, then moves the freed USDC back to the wallet", async () => {
    const pos = [{ symbol: "TSLA", ticker: "TSLA", subaccount: 1, side: "short" as const, units: -0.4, entryPriceUsd: 260, markPriceUsd: 250, collateralUsd: 20, liquidationPriceUsd: 300, pnlUsd: 4, valueUsd: 100 }];
    const { sp, calls, trader } = setup({ registered: true, positions: pos });
    const list = await sp.positions("u1");
    expect(list[0]).toMatchObject({ positionPubkey: "phx:TSLA:1", asset: "TSLA", side: "short", venue: "phoenix" });
    const o = await sp.quoteClose("u1", true, { positionPubkey: "phx:TSLA:1" });
    expect(o.steps.map((s) => s.kind)).toEqual(["close", "withdraw"]);
    trader.freeUsd = 23.987;
    await sp.step("u1", true, o.id, { approval: "ok" });
    expect(calls).toContain("build:order:buy:0.4000:0:reduce::");
    expect(calls).toContain("build:withdraw:23.98");
    const w = await sp.quoteWithdraw("u1", true);
    expect(w.receiveUsd).toBeCloseTo(23.987, 3);
    trader.freeUsd = 0;
    await expect(sp.quoteWithdraw("u1", true)).rejects.toThrow(/Nothing to move back/);
  });

  it("turns SDK instructions into Solana instructions with the right signer / writable flags", () => {
    const ix = kitToWeb3({ programAddress: ADDR, accounts: [{ address: ADDR, role: 3 }, { address: "11111111111111111111111111111111", role: 0 }, { address: "SysvarRent111111111111111111111111111111111", role: 1 }, { address: "So11111111111111111111111111111111111111112", role: 2 }], data: new Uint8Array([1, 2]) });
    expect(ix.keys.map((k) => [k.isSigner, k.isWritable])).toEqual([[true, true], [false, false], [false, true], [true, false]]);
    expect([...ix.data]).toEqual([1, 2]);
  });
});
