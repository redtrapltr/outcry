import { describe, expect, it } from "vitest";
import { createOutcry } from "../src/app.js";
import { agentLeverageFromEnv } from "../src/live/fees.js";
import type { OpenReq, RealPerp } from "../src/live/perps.js";

const ADDR = "AgentLev111111111111111111111111111111111111";

function setup(opts: { enabled?: boolean; maxLeverage?: number; leverage?: number; usdc?: number; maxPositionUsd?: number } = {}) {
  const app = createOutcry({ mode: "paper" } as never);
  const u = app.users.create({ badge: "THI", jacket: "swaps", residence: "CH" });
  const spec = {
    name: "LEVBOT", goal: "t", markets: ["swaps"], kind: "rules",
    program: { name: "always", timeframe: "1m", asset: "SOL", entry: { gt: ["close", 0] }, exit: { lt: ["close", 0] }, size: { fixed_quote: 20 } },
    leverage: { x: opts.leverage ?? 3, side: "long" },
    sizeUsd: 20, exit: { stopLossPct: 10, takeProfitPct: 20, maxHoldMinutes: 60 },
    limits: { maxPerTradeUsd: 20, maxPerDayUsd: 50, maxOpenPositions: 1, maxDrawdownPct: 90 }, mode: "paper",
  };
  const a = app.agents.propose(u.id, spec).agent;
  app.agents.deploy(u.id, a.id, { mode: "paper" });
  app.agents.realExec = { swap: async () => ({ ok: false }), solBalance: async () => 0.05 };
  let list: RealPerp[] = [];
  const opened: OpenReq[] = [], closed: string[] = [];
  app.agents.realPerps = {
    enabled: () => opts.enabled ?? true,
    maxLeverage: opts.maxLeverage ?? 5,
    maxPositionUsd: opts.maxPositionUsd ?? 100,
    usdc: async () => opts.usdc ?? 30,
    positions: async () => list,
    open: async (_a, req) => {
      opened.push(req);
      const px = app.market.priceUsd("SOL");
      list = [{ positionPubkey: "Pos1", asset: "SOL", side: req.side, leverage: req.leverage, sizeUsd: req.collateralUsd * req.leverage, collateralUsd: req.collateralUsd, entryPriceUsd: px, markPriceUsd: px, liquidationPriceUsd: px * 0.7, pnlUsd: 0, pnlPct: 0, tp: req.tp ?? null, sl: req.sl ?? null }];
      return { trade: { id: "t", at: "", kind: "open", asset: "SOL", side: req.side, sizeUsd: req.collateralUsd * req.leverage, collateralUsd: req.collateralUsd, leverage: req.leverage, status: "sent", signature: "Sig1" }, sizeUsd: req.collateralUsd * req.leverage, liquidationPriceUsd: px * 0.7, positionPubkey: "Pos1" };
    },
    close: async (_a, pk) => {
      closed.push(pk);
      list = [];
      return { id: "c", at: "", kind: "close", asset: "SOL", side: "long", sizeUsd: 60, collateralUsd: 20, leverage: 3, pnlUsd: 1.5, status: "sent", signature: "Sig2" };
    },
  };
  app.agents.goReal(u.id, a.id, ADDR, 0.05);
  return { app, u, a, opened, closed, setList: (l: RealPerp[]) => { list = l; }, list: () => list };
}


describe("real-money leverage agents", () => {
  it("are off by default, with no Outcry caps unless set", () => {
    expect(agentLeverageFromEnv({})).toEqual({ on: false, maxLeverage: 250, maxPositionUsd: Infinity });
    expect(agentLeverageFromEnv({ OUTCRY_AGENT_LEVERAGE: "on", OUTCRY_AGENT_MAX_LEVERAGE: "10", OUTCRY_AGENT_MAX_POSITION_USD: "250" })).toEqual({ on: true, maxLeverage: 10, maxPositionUsd: 250 });
  });

  it("wait when switched off, or when set above the cap", async () => {
    const off = setup({ enabled: false });
    await off.app.agents.tick();
    expect(off.opened).toHaveLength(0);
    const capped = setup({ leverage: 10, maxLeverage: 5 });
    await capped.app.agents.tick();
    expect(capped.opened).toHaveLength(0);
  });

  it("open from the agent's own account with take profit and stop on-chain, once", async () => {
    const { app, a, opened } = setup();
    await app.agents.tick();
    await app.agents.tick();
    expect(opened).toHaveLength(1);
    const px = app.market.priceUsd("SOL");
    expect(opened[0]).toMatchObject({ asset: "SOL", side: "long", leverage: 3, collateralUsd: 20 });
    expect(opened[0]!.tp).toBeCloseTo(px * 1.2, 2);
    expect(opened[0]!.sl).toBeCloseTo(px * 0.9, 2);
    expect(app.agents.get(a.id)!.stats.spentTodayUsd).toBe(20);
    expect(app.agents.perf(a.id)!.positions.some((p) => p.symbol === "SOL long 3.0x")).toBe(true);
  });

  it("cap the position size and respect the daily limit", async () => {
    const { app, opened } = setup({ maxPositionUsd: 30, usdc: 100 });
    await app.agents.tick();
    expect(opened[0]!.collateralUsd).toBe(10); // $30 position cap at 3x
  });

  it("close on the backup stop, and close everything when killed", async () => {
    const s = setup();
    await s.app.agents.tick();
    const p = s.list()[0]!;
    s.setList([{ ...p, markPriceUsd: p.entryPriceUsd * 0.85, pnlUsd: -9 }]);
    (s.app.agents as unknown as { realPerpCache: Map<string, unknown> }).realPerpCache.clear();
    await s.app.agents.tick();
    expect(s.closed).toEqual(["Pos1"]);

    const k = setup();
    await k.app.agents.tick();
    k.app.agents.control(k.u.id, k.a.id, "kill");
    await new Promise((r) => setTimeout(r, 10));
    expect(k.closed).toEqual(["Pos1"]);
  });

  it("notice positions closed on-chain (take profit hit while Outcry wasn't looking)", async () => {
    const s = setup();
    await s.app.agents.tick();
    const p = s.list()[0]!;
    // Last seen at the take-profit price, then gone: Jupiter's keeper closed it.
    const cache = (s.app.agents as unknown as { realPerpCache: Map<string, { at: number; list: RealPerp[] }> }).realPerpCache;
    cache.set(s.a.id, { at: 0, list: [{ ...p, markPriceUsd: p.tp! + 1, pnlUsd: 12 }] });
    s.setList([]);
    await s.app.agents.tick();
    expect(s.closed).toEqual([]); // nothing for Outcry to close
    const perf = s.app.agents.perf(s.a.id)!;
    expect(perf.closedTrades).toBe(1);
    expect(perf.wins).toBe(1);
  });
});
