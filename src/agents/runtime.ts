/**
 * Agent runtime.
 *
 * An agent is a versioned spec executed by deterministic code. The LLM
 * designs the spec in chat; at run time no model call is involved, so
 * decisions are cheap, reproducible and explainable from the audit log.
 *
 * Limits are enforced three times: here before a ticket exists, in the
 * policy engine against running totals, and in the sub-wallet's signer
 * policy, which only ever holds the daily cap.
 */
import { MIN_COLLATERAL_USD, OPEN_FEE, PaperPerps, STOCK_MAX_LEVERAGE, maxLeverageFromEnv, perpAsset, type OpenReq, type PaperPerp, type PaperPerpClose, type PerpAsset, type PerpTrade, type RealPerp } from "../live/perps.js";
import { AuditLog, EventBus, dayKey, newId, nowIso } from "../core/infra.js";
import { AgentSpec, type Agent, type AgentMode, type OrderTicket, type StrategyProgram } from "../core/types.js";
import type { UserStore } from "../core/users.js";
import type { MarketData, TokenRisk } from "../data/market.js";
import type { TicketDesk } from "../tickets/desk.js";
import type { Signer } from "../wallet/signer.js";
import type { CreatorRegistry } from "../launch/service.js";
import { backtest, summarize, type BacktestReport } from "../strategy/backtest.js";
import { compile } from "../strategy/evaluator.js";

interface AgentPosition {
  symbol: string;
  qty: number;
  entryPrice: number;
  peakPrice: number;
  openedAt: string;
  ticketId: string;
}

export interface AgentRuntimeDeps {
  users: UserStore;
  market: MarketData;
  desk: TicketDesk;
  signer: Signer;
  audit: AuditLog;
  bus: EventBus;
  registry: CreatorRegistry;
  /** Days of paper trading required before auto mode unlocks. */
  paperDaysBeforeAuto: number;
}

export interface SniperReplay {
  scanned: number;
  matched: number;
  skipped: { symbol: string; reason: string }[];
}

export class AgentRuntime {
  readonly agents = new Map<string, Agent>();
  private positions = new Map<string, AgentPosition[]>();
  private seenTokens = new Map<string, Set<string>>();
  private pendingTickets = new Map<string, { agentId: string; side: "buy" | "sell"; symbol: string }>();
  private paperSince = new Map<string, number>();
  private limitNotified = new Map<string, string>();

  /** Leverage agents: paper perps traded from each agent's own wallet (agentId -> positions). */
  readonly perpOpen = new Map<string, PaperPerp[]>();
  readonly perpClosed = new Map<string, PaperPerpClose[]>();
  readonly perps: PaperPerps;

  constructor(private d: AgentRuntimeDeps) {
    const max = maxLeverageFromEnv(typeof process !== "undefined" ? process.env : {});
    const why = { take_profit: "take profit", stop_loss: "stop loss", liquidated: "LIQUIDATED, collateral lost", closed: "exit rule" } as const;
    this.perps = new PaperPerps(
      (id) => this.agents.get(id)?.balances ?? {},
      (sym) => { try { return this.d.market.priceUsd(sym); } catch { return undefined; } },
      this.perpOpen,
      this.perpClosed,
      (asset) => (perpAsset(asset) ? max : Math.min(STOCK_MAX_LEVERAGE, max)),
      (id, c) => {
        const a = this.agents.get(id);
        if (!a) return;
        a.stats.realizedPnlUsd += c.pnlUsd;
        a.stats.openPositions = this.perps.view(id).length;
        this.pushTrade(id, { t: Date.now(), side: "sell", symbol: `${c.asset} ${c.side} ${c.leverage}x`, usd: c.sizeUsd, pnlUsd: c.pnlUsd });
        this.d.audit.append(`agent:${id}`, "agent.perp_close", { asset: c.asset, side: c.side, leverage: c.leverage, pnlUsd: c.pnlUsd, reason: c.reason });
        this.activity(a, `PAPER · CLOSED ${c.asset} ${c.side.toUpperCase()} ${c.leverage}x at $${c.exitPriceUsd.toFixed(2)} (${why[c.reason]}), P&L ${c.pnlUsd >= 0 ? "+" : ""}${fmtUsd(c.pnlUsd)}`);
      },
    );
  }

  /** A leverage agent's open positions (paper perps). */
  perpPositionsOf(agentId: string) {
    return this.perps.view(agentId);
  }

  get(id: string) {
    return this.agents.get(id);
  }

  listForUser(userId: string) {
    return [...this.agents.values()].filter((a) => a.userId === userId);
  }

  positionsOf(agentId: string) {
    return this.positions.get(agentId) ?? [];
  }

  private history = new Map<string, { t: number; v: number }[]>();
  private trades = new Map<string, { t: number; side: "buy" | "sell"; symbol: string; usd: number; pnlUsd?: number }[]>();
  private startUsd = new Map<string, number>();

  private sample(a: Agent, now = Date.now()) {
    const h = this.history.get(a.id) ?? [];
    const v = this.equityUsd(a);
    a.stats.equityUsd = v;
    const last = h.at(-1);
    if (last && now - last.t < 1_000) last.v = v;
    else h.push({ t: now, v });
    // Keep the chart light: thin out older points once there are many.
    if (h.length > 600) {
      const thinned = h.filter((_, i) => i % 2 === 0 || i >= h.length - 200);
      h.splice(0, h.length, ...thinned);
    }
    this.history.set(a.id, h);
  }

  /** Live performance for the terminal: equity curve, P&L, trades and open positions. */
  perf(agentId: string) {
    const a = this.agents.get(agentId);
    if (!a) return undefined;
    if (a.state === "paper" || a.state === "live" || a.state === "paused") this.sample(a);
    const start = this.startUsd.get(agentId) ?? 0;
    const equity = a.stats.equityUsd;
    const trades = this.trades.get(agentId) ?? [];
    const sells = trades.filter((x) => x.side === "sell");
    const positions = this.positionsOf(agentId).map((p) => {
      let price = p.entryPrice;
      try { price = this.d.market.priceUsd(p.symbol); } catch { /* delisted */ }
      const valueUsd = p.qty * price;
      const costUsd = p.qty * p.entryPrice;
      return { symbol: p.symbol, valueUsd, costUsd, pnlUsd: valueUsd - costUsd, pnlPct: costUsd > 0 ? ((valueUsd - costUsd) / costUsd) * 100 : 0, openedAt: p.openedAt };
    }).concat(this.perps.view(agentId).map((p) => ({ symbol: `${p.asset} ${p.side} ${p.leverage}x`, valueUsd: p.valueUsd, costUsd: p.collateralUsd, pnlUsd: p.pnlUsd, pnlPct: p.pnlPct, openedAt: p.openedAt, liquidationPriceUsd: p.liquidationPriceUsd })))
      .concat((this.realPerpCache.get(agentId)?.list ?? []).map((p) => ({ symbol: `${p.asset} ${p.side} ${p.leverage.toFixed(1)}x`, valueUsd: p.collateralUsd + p.pnlUsd, costUsd: p.collateralUsd, pnlUsd: p.pnlUsd, pnlPct: p.pnlPct, openedAt: this.realPerpOpened.get(p.positionPubkey) ?? "", liquidationPriceUsd: p.liquidationPriceUsd })));
    return {
      startUsd: start,
      equityUsd: equity,
      pnlUsd: start > 0 ? equity - start : 0,
      pnlPct: start > 0 ? ((equity - start) / start) * 100 : 0,
      realizedPnlUsd: a.stats.realizedPnlUsd,
      unrealizedPnlUsd: positions.reduce((x, p) => x + p.pnlUsd, 0),
      drawdownPct: a.stats.peakEquityUsd > 0 ? Math.max(0, ((a.stats.peakEquityUsd - equity) / a.stats.peakEquityUsd) * 100) : 0,
      cashUsd: equity - positions.reduce((x, p) => x + p.valueUsd, 0),
      /** What the cash is held in (a SOL-funded agent moves with SOL's price even without trades). */
      cash: Object.entries(a.balances).filter(([k, v]) => v > 1e-9 && !positions.some((p) => p.symbol === k)).map(([asset, amount]) => ({ asset, amount })),
      fundedIn: Object.keys(a.balances)[0],
      watching: a.spec.kind === "sniper" ? this.watching(agentId) : [],
      budget: this.budget(a),
      virtual: a.spec.mode === "paper",
      history: this.history.get(agentId) ?? [],
      trades: trades.slice(-100),
      closedTrades: sells.length,
      wins: sells.filter((x) => (x.pnlUsd ?? 0) > 0).length,
      positions,
    };
  }

  // -------------------------------------------------------------------------
  // Design time
  // -------------------------------------------------------------------------

  /** Create a draft from a spec (usually written by the LLM) and test it. */
  propose(userId: string, input: unknown): { agent: Agent; backtest?: BacktestReport; replay?: SniperReplay } {
    const spec = AgentSpec.parse(input);
    if (spec.kind === "rules" && !spec.program) throw new Error("A rules agent needs a strategy program");
    if (spec.kind === "sniper" && !spec.universe) throw new Error("A sniper agent needs token filters");
    if (spec.leverage) {
      if (spec.kind !== "rules" || !spec.program) throw new Error("Leverage works for rule-based agents on one asset (not snipers)");
      const max = this.perps.maxFor(spec.program.asset);
      if (spec.leverage.x > max) throw new Error(`Max leverage on ${spec.program.asset} is ${max}x`);
      if (spec.sizeUsd < MIN_COLLATERAL_USD) throw new Error(`A leveraged trade needs at least $${MIN_COLLATERAL_USD} per trade`);
      // A stop beyond the liquidation price never fires: keep it at half the distance to liquidation.
      const liqMove = 100 / spec.leverage.x;
      if (spec.exit.stopLossPct >= liqMove * 0.9) spec.exit = { ...spec.exit, stopLossPct: Number((liqMove / 2).toFixed(2)) };
    }
    if (spec.sizeUsd > spec.limits.maxPerTradeUsd) spec.limits.maxPerTradeUsd = spec.sizeUsd;

    const agent: Agent = {
      id: newId("agt"),
      userId,
      version: 1,
      spec,
      state: "draft",
      subWalletId: "",
      subWalletAddress: "",
      balances: {},
      createdAt: nowIso(),
      stats: { spentTodayUsd: 0, dayKey: dayKey(), openPositions: 0, realizedPnlUsd: 0, peakEquityUsd: 0, equityUsd: 0 },
    };
    this.agents.set(agent.id, agent);
    this.d.audit.append(`user:${userId}`, "agent.proposed", { agentId: agent.id, spec });

    let report: BacktestReport | undefined;
    let replay: SniperReplay | undefined;
    if (spec.kind === "rules") {
      const program: StrategyProgram = {
        ...spec.program!,
        exit: { any: [spec.program!.exit, { stop_loss_pct: spec.exit.stopLossPct }, { take_profit_pct: spec.exit.takeProfitPct }] },
        size: { fixed_quote: spec.sizeUsd },
      };
      const candles = this.d.market.candles(program.asset, program.timeframe, 2_000);
      report = backtest(program, candles, Math.max(spec.limits.maxPerDayUsd * 10, 1_000));
      agent.lastBacktest = { at: nowIso(), summary: summarize(report), passed: report.full.maxDrawdownPct <= spec.limits.maxDrawdownPct };
    } else {
      replay = this.replayUniverse(agent);
      agent.lastBacktest = {
        at: nowIso(),
        summary: `Replayed ${replay.scanned} recent launches: ${replay.matched} would have passed the filters.`,
        passed: true,
      };
    }
    agent.state = "backtested";
    this.publishState(agent);
    return { agent, backtest: report, replay };
  }

  /** Apply edits from the builder panel (sliders, toggles) and re-test. */
  revise(userId: string, agentId: string, patch: Partial<AgentSpec>) {
    const a = this.mustOwn(userId, agentId);
    if (a.state === "killed") throw new Error(`${a.spec.name} was killed; build a new agent instead`);
    if (this.marketHooks?.isCopy(agentId)) {
      // Marketplace copy: the strategy is the creator's and stays hidden; only risk settings change.
      const allowed: Partial<AgentSpec> = {};
      if (patch.name !== undefined) allowed.name = patch.name;
      if (patch.sizeUsd !== undefined) allowed.sizeUsd = patch.sizeUsd;
      if (patch.limits) allowed.limits = patch.limits as AgentSpec["limits"];
      if (Object.keys(patch).some((k) => !["name", "sizeUsd", "limits"].includes(k))) {
        if (!Object.keys(allowed).length) throw new Error("This agent's strategy belongs to its creator; you can change its name, trade size, budget, open positions and drawdown pause");
      }
      patch = allowed;
    }
    if (patch.name !== undefined) {
      const name = String(patch.name).trim().toUpperCase().slice(0, 18);
      if (!name) throw new Error("The name can't be empty");
      const taken = this.listForUser(userId).some((x) => x.id !== agentId && x.state !== "killed" && x.spec.name === name);
      if (taken) throw new Error(`You already have an agent called ${name}`);
      patch = { ...patch, name };
    }
    const next = AgentSpec.parse({
      ...a.spec,
      ...patch,
      limits: { ...a.spec.limits, ...(patch.limits ?? {}) },
      exit: { ...a.spec.exit, ...(patch.exit ?? {}) },
      universe: a.spec.universe || patch.universe ? { ...(a.spec.universe ?? {}), ...(patch.universe ?? {}) } : undefined,
      mode: a.spec.mode,
    });
    if (next.sizeUsd > next.limits.maxPerTradeUsd) next.limits.maxPerTradeUsd = next.sizeUsd;

    if (a.state === "paper" || a.state === "live" || a.state === "paused") {
      // Running agent: apply the new version in place, keep its wallet, funds and positions.
      const oldBudget = a.spec.limits.maxPerDayUsd;
      if (next.limits.maxPerDayUsd !== oldBudget) {
        const fundAsset = a.spec.kind === "sniper" ? "SOL" : "USDC";
        const diffUsd = next.limits.maxPerDayUsd - oldBudget;
        if (a.spec.mode === "paper" && diffUsd > 0) {
          // Paper: add the virtual difference so a bigger budget means a bigger wallet.
          a.balances[fundAsset] = (a.balances[fundAsset] ?? 0) + diffUsd / this.d.market.priceUsd(fundAsset);
          this.startUsd.set(agentId, (this.startUsd.get(agentId) ?? 0) + diffUsd);
          this.activity(a, `${a.spec.name}'s wallet topped up by ${fmtUsd(diffUsd)} (virtual)`);
        }
        if (a.subWalletId) this.d.signer.updatePolicy(a.subWalletId, { maxPerDayUsd: next.limits.maxPerDayUsd * 50, maxPerTxUsd: next.limits.maxPerTradeUsd * 1.02 });
      }
      a.spec = next;
      a.version += 1;
      if (next.kind === "sniper") {
        const replay = this.replayUniverse(a);
        a.lastBacktest = { at: nowIso(), summary: `Replayed ${replay.scanned} recent launches: ${replay.matched} would have passed the filters.`, passed: true };
        this.d.audit.append(`user:${userId}`, "agent.revised", { agentId, version: a.version, spec: next });
        this.activity(a, `${a.spec.name} updated to v${a.version}`);
        this.marketHooks?.onSourceUpdated?.(agentId);
        this.publishState(a);
        return { agent: a, replay, backtest: undefined as BacktestReport | undefined };
      }
      this.d.audit.append(`user:${userId}`, "agent.revised", { agentId, version: a.version, spec: next });
      this.publishState(a);
      this.marketHooks?.onSourceUpdated?.(agentId);
      return { agent: a, replay: undefined as SniperReplay | undefined, backtest: undefined as BacktestReport | undefined };
    }

    // Draft: re-test from scratch under the same id.
    this.agents.delete(agentId);
    const res = this.propose(userId, next);
    res.agent.version = a.version + 1;
    this.agents.delete(res.agent.id);
    res.agent.id = agentId;
    this.agents.set(agentId, res.agent);
    return res;
  }

  /** Delete an agent: kills it first if it holds funds, then removes it from the list. */
  remove(userId: string, agentId: string) {
    const a = this.mustOwn(userId, agentId);
    if (a.state !== "killed" && a.state !== "draft" && a.state !== "backtested") this.control(userId, agentId, "kill");
    this.agents.delete(agentId);
    this.d.audit.append(`user:${userId}`, "agent.deleted", { agentId });
    this.d.bus.publish({ type: "agent.state", userId, agentId, state: "deleted" });
  }

  private replayUniverse(agent: Agent): SniperReplay {
    const launches = this.d.market.recentLaunches(200);
    const skipped: SniperReplay["skipped"] = [];
    let matched = 0;
    for (const l of launches) {
      const risk = this.d.market.tokenRisk(l.mint);
      if (!risk) continue;
      const reason = this.filterReason(agent, risk);
      if (reason) skipped.push({ symbol: risk.symbol, reason });
      else matched++;
    }
    return { scanned: launches.length, matched, skipped: skipped.slice(0, 10) };
  }

  private filterReason(agent: Agent, risk: TokenRisk): string | null {
    const u = agent.spec.universe!;
    const holders = u.collapseCreatorWallets ? risk.holdersCollapsed : risk.holders;
    if (holders < u.minHolders) {
      const note = u.collapseCreatorWallets && risk.holders !== risk.holdersCollapsed ? ` (${risk.holders} before collapsing ${risk.creatorWallets.length} disclosed creator wallets)` : "";
      return `${holders} holders${note}, needs ${u.minHolders}`;
    }
    // Unknown top wallet: if the top 10 together are under the limit, so is any single wallet.
    // Otherwise, with an on-chain checker, it's measured right before buying; without one, skip.
    if (risk.topWalletUnknown) {
      const boundedByTop10 = risk.top10Pct !== undefined && risk.top10Pct <= u.maxTopWalletPct;
      if (!boundedByTop10 && !this.verifyHolders) return "top wallet share unknown";
    } else if (risk.topWalletPct > u.maxTopWalletPct) return `top wallet holds ${risk.topWalletPct}%`;
    if (u.maxTop10Pct !== undefined && (risk.top10Pct ?? 0) > u.maxTop10Pct) return `top 10 wallets hold ${(risk.top10Pct ?? 0).toFixed(1)}% (max ${u.maxTop10Pct}%)`;
    if (u.requireMintRevoked && !risk.mintRevoked) return "mint authority still active";
    if (!risk.freezeRevoked) return "freeze authority still active";
    return null;
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * Deploy to paper or live. Live needs a passkey approval; auto mode needs
   * a completed paper period or an explicit risk acknowledgement.
   */
  deploy(userId: string, agentId: string, opts: { mode: AgentMode; userApproval?: string; riskAcknowledged?: boolean; now?: number }) {
    const a = this.mustOwn(userId, agentId);
    if (!["backtested", "paper", "paused"].includes(a.state)) throw new Error(`${a.spec.name} is ${a.state}`);
    if (a.lastBacktest && !a.lastBacktest.passed && opts.mode !== "paper") {
      throw new Error(`${a.spec.name}'s backtest drawdown is above its own limit; paper trade it first or loosen the limit`);
    }
    const now = opts.now ?? Date.now();
    if (opts.mode === "auto") {
      const since = this.paperSince.get(agentId);
      const paperDays = since ? (now - since) / 86_400_000 : 0;
      if (paperDays < this.d.paperDaysBeforeAuto && !opts.riskAcknowledged) {
        throw new Error(`Auto mode unlocks after ${this.d.paperDaysBeforeAuto} days of paper trading, or with an explicit risk acknowledgement`);
      }
    }
    if (opts.mode !== "paper" && !opts.userApproval) throw new Error("Going live needs your passkey");

    const user = this.d.users.get(userId);
    const fundAsset = a.spec.kind === "sniper" ? "SOL" : "USDC";
    const fundAmount = a.spec.limits.maxPerDayUsd / this.d.market.priceUsd(fundAsset);

    if (!a.subWalletId) {
      const venues = new Set<string>(["paper"]);
      if (a.spec.markets.includes("memes") || a.spec.markets.includes("launch")) venues.add("pumpfun").add("jupiter");
      if (a.spec.markets.includes("swaps") || a.spec.markets.includes("strategies")) venues.add("jupiter").add("uniswap");
      if (a.spec.markets.includes("stocks")) venues.add("ondo").add("xstocks");
      const w = this.d.signer.createSubWallet(userId, "agent", `agent-${a.spec.name}`, {
        allowedVenues: [...venues],
        maxPerTxUsd: a.spec.limits.maxPerTradeUsd * 1.02,
        // Runaway guard only (turnover per day); the budget itself is the wallet's balance.
        maxPerDayUsd: a.spec.limits.maxPerDayUsd * 50,
        withdrawTo: user.mainWallet.solana,
      });
      a.subWalletId = w.id;
      a.subWalletAddress = w.address;
    }

    if (opts.mode === "paper") {
      // Paper agents trade virtual funds; nothing leaves the main wallet.
      a.balances = { [fundAsset]: fundAmount };
      a.state = "paper";
      if (!this.paperSince.has(agentId)) this.paperSince.set(agentId, now);
    } else {
      // Fund the sub-wallet with one day's cap from the main wallet.
      const have = user.balances[fundAsset] ?? 0;
      const amt = Math.min(fundAmount, have);
      if (amt <= 0) throw new Error(`No ${fundAsset} in your wallet to fund ${a.spec.name}`);
      this.d.users.applyDeltas(userId, { [fundAsset]: -amt });
      a.balances = { [fundAsset]: (a.balances[fundAsset] ?? 0) + amt };
      a.state = "live";
    }
    a.spec.mode = opts.mode;
    a.stats.equityUsd = this.equityUsd(a);
    a.stats.peakEquityUsd = a.stats.equityUsd;
    if (!this.startUsd.has(agentId)) this.startUsd.set(agentId, a.stats.equityUsd);
    this.sample(a);
    this.d.audit.append(`user:${userId}`, "agent.deployed", { agentId, mode: opts.mode, subWallet: a.subWalletAddress, funded: a.balances });
    this.activity(a, `${a.spec.name} deployed in ${opts.mode} mode with ${fmtUsd(a.stats.equityUsd)} ${opts.mode === "paper" ? "(virtual)" : ""}`.trim());
    this.publishState(a);
    return a;
  }

  control(userId: string, agentId: string, action: "pause" | "resume" | "kill", userApproval?: string) {
    const a = this.mustOwn(userId, agentId);
    if (action === "pause") {
      if (a.state === "killed") throw new Error(`${a.spec.name} is already killed`);
      a.state = "paused";
    } else if (action === "resume") {
      if (a.state !== "paused") throw new Error(`${a.spec.name} is not paused`);
      a.state = a.spec.mode === "paper" ? "paper" : "live";
    } else {
      // Kill: stop everything, keep positions, sweep funds back to the main wallet.
      const wasLive = a.state === "live" || (a.state === "paused" && a.spec.mode !== "paper");
      if (wasLive) {
        const user = this.d.users.get(userId);
        this.d.signer.sign({ walletId: a.subWalletId, venue: "system", usd: 0, kind: "transfer", transferTo: user.mainWallet.solana, userApproval: userApproval ?? "kill-switch", payload: { sweep: a.balances } });
        const deltas: Record<string, number> = {};
        for (const [k, v] of Object.entries(a.balances)) if (v > 0) deltas[k] = v;
        this.d.users.applyDeltas(userId, deltas);
        for (const p of this.positionsOf(agentId)) {
          this.d.users.recordBuy(userId, p.symbol, p.qty, p.qty * p.entryPrice, a.spec.markets[0]!, `from agent ${a.spec.name}`);
        }
      }
      for (const p of this.perps.view(agentId)) this.perps.closePosition(agentId, p.id, 100, "closed");
      if (a.real && this.realPerps) void this.closeAllRealPerps(a, "agent killed");
      a.balances = {};
      this.positions.delete(agentId);
      a.stats.openPositions = 0;
      a.state = "killed";
    }
    this.d.audit.append(`user:${userId}`, `agent.${action}`, { agentId });
    this.activity(a, `${a.spec.name} ${action === "kill" ? "killed; open positions kept, funds swept to your main wallet" : action + "d"}`);
    this.publishState(a);
    return a;
  }

  /** Pause every agent the user owns. */
  panic(userId: string) {
    for (const a of this.listForUser(userId)) if (a.state === "live" || a.state === "paper") this.control(userId, a.id, "pause");
  }

  // -------------------------------------------------------------------------
  // Run loop
  // -------------------------------------------------------------------------

  /** One scheduler tick. Production: Temporal workflows per agent. */
  private migrated = new Set<string>();

  private ticking = false;

  async tick(now = Date.now()) {
    // Fills can wait for the next price (a few seconds): never run two ticks at once.
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.tickAll(now);
    } finally {
      this.ticking = false;
    }
  }

  private async tickAll(now: number) {
    // Liquidations, take profits and stops of leverage agents happen whatever their state.
    try { this.perps.tick(now); } catch (e) { console.error("[outcry] agent perps", (e as Error).message); }
    for (const a of this.agents.values()) {
      // A paused real-money leverage agent still watches its open positions (stops, time exits).
      if (a.state === "paused" && a.real && this.realPerps && this.realPerpCache.get(a.id)?.list.length) {
        await this.manageRealLeverageExits(a).catch((e) => this.activity(a, `Error: ${(e as Error).message}`));
        continue;
      }
      if (a.state !== "live" && a.state !== "paper") continue;
      // Agents created before "budget = wallet": widen their old daily signer cap to the runaway guard once.
      if (!this.migrated.has(a.id) && a.subWalletId) {
        this.migrated.add(a.id);
        const w = this.d.signer.get(a.subWalletId);
        if (w?.policy && w.policy.maxPerDayUsd < a.spec.limits.maxPerDayUsd * 50) this.d.signer.updatePolicy(a.subWalletId, { maxPerDayUsd: a.spec.limits.maxPerDayUsd * 50 });
      }
      try {
        await this.refreshReal(a);
        this.reconcile(a);
        if (a.stats.dayKey !== dayKey(new Date(now))) {
          a.stats.dayKey = dayKey(new Date(now));
          a.stats.spentTodayUsd = 0;
        }
        await this.manageExits(a);
        if (a.spec.kind === "rules") await this.tickRules(a, now);
        else await this.tickSniper(a);
        this.checkDrawdown(a);
        this.sample(a, now);
      } catch (e) {
        this.activity(a, `Error: ${(e as Error).message}`);
      }
    }
  }

  private async tickRules(a: Agent, now: number) {
    if (a.spec.leverage) return this.tickLeverage(a, now);
    const p = a.spec.program!;
    if (this.positionsOf(a.id).length > 0 || this.hasPending(a.id, "buy")) return;
    const candles = this.d.market.candles(p.asset, p.timeframe, 400, now);
    // Evaluate on the last CLOSED candle only.
    const closed = candles.slice(0, -1);
    const c = compile(p, closed);
    const i = closed.length - 1;
    if (i < c.warmup) return;
    if (c.entry(i)) {
      this.decision(a, "entry", { asset: p.asset, close: closed[i]!.close });
      await this.buy(a, p.asset, "USDC");
    }
  }

  /** Leverage agents: on the entry rule, open a leveraged long/short with the trade size as collateral. */
  private async tickLeverage(a: Agent, now: number) {
    const p = a.spec.program!, lev = a.spec.leverage!;
    if (this.perps.view(a.id).length > 0) return;
    if (a.real) {
      const rp = this.realPerps;
      const once = (key: string, text: string) => { if (this.limitNotified.get(a.id) !== key) { this.limitNotified.set(a.id, key); this.activity(a, text); } };
      if (!rp?.enabled()) return once("lev-real", `${a.spec.name} trades leverage with paper money only for now; it waits`);
      if (!perpAsset(p.asset)) return once("lev-real-asset", `${a.spec.name}: real-money leverage agents trade SOL, BTC or ETH for now; it waits`);
      if (lev.x > rp.maxLeverage) return once("lev-real-cap", `${a.spec.name} is set to ${lev.x}x, but real-money agents are capped at ${rp.maxLeverage}x for now. Lower its leverage to let it trade.`);
      if ((this.realPerpPending.get(a.id) ?? 0) > now) return;
      const open = await this.realPerpList(a);
      if (!open || open.length) return; // can't see its positions right now, or already in one
    }
    const candles = this.d.market.candles(p.asset, p.timeframe, 400, now);
    const closed = candles.slice(0, -1);
    const c = compile(p, closed);
    const i = closed.length - 1;
    if (i < c.warmup || !c.entry(i)) return;
    if (a.real) return this.openRealLeverage(a, perpAsset(p.asset)!, lev, now);
    const cash = a.balances.USDC ?? 0;
    const collateral = Math.min(a.spec.sizeUsd, cash / (1 + lev.x * OPEN_FEE));
    if (collateral < MIN_COLLATERAL_USD) {
      this.decision(a, "skip", { asset: p.asset, reason: `less than $${MIN_COLLATERAL_USD} free for collateral` });
      if (this.limitNotified.get(a.id) !== `levcash:${Math.floor(cash)}`) {
        this.limitNotified.set(a.id, `levcash:${Math.floor(cash)}`);
        this.activity(a, `${a.spec.name} has ${fmtUsd(cash)} free; a leveraged trade needs at least $${MIN_COLLATERAL_USD}`);
      }
      return;
    }
    this.decision(a, "entry", { asset: p.asset, close: closed[i]!.close, leverage: lev.x, side: lev.side });
    try {
      const pos = this.perps.openPosition(a.id, { asset: p.asset, side: lev.side, collateralUsd: collateral, leverage: lev.x });
      a.stats.spentTodayUsd += collateral;
      a.stats.openPositions = 1;
      this.pushTrade(a.id, { t: Date.now(), side: "buy", symbol: `${p.asset} ${lev.side} ${lev.x}x`, usd: pos.sizeUsd });
      this.activity(a, `PAPER · ${lev.side.toUpperCase()} ${p.asset} ${lev.x}x opened: ${fmtUsd(collateral)} in, position ${fmtUsd(pos.sizeUsd)}, liquidation at $${pos.liquidationPriceUsd.toFixed(2)}`);
    } catch (e) {
      this.activity(a, `${lev.side.toUpperCase()} ${p.asset} ${lev.x}x not opened: ${(e as Error).message}`);
    }
  }

  private async manageLeverageExits(a: Agent) {
    if (a.real && this.realPerps) return this.manageRealLeverageExits(a);
    const s = a.spec.exit;
    for (const p of this.perps.view(a.id)) {
      const move = (p.markPriceUsd / p.entryPriceUsd - 1) * 100 * (p.side === "long" ? 1 : -1);
      let reason: PaperPerpClose["reason"] | undefined, why = "";
      if (move <= -s.stopLossPct) { reason = "stop_loss"; why = `stop −${s.stopLossPct}% hit`; }
      else if (move >= s.takeProfitPct) { reason = "take_profit"; why = `take profit +${s.takeProfitPct}% hit`; }
      else if (s.maxHoldMinutes && Date.now() - Date.parse(p.openedAt) >= s.maxHoldMinutes * 60_000) { reason = "closed"; why = `held ${s.maxHoldMinutes} min`; }
      else if (a.spec.program) {
        const prog = a.spec.program;
        const candles = this.d.market.candles(prog.asset, prog.timeframe, 400).slice(0, -1);
        const c = compile(prog, candles);
        const i = candles.length - 1;
        if (i >= c.warmup && c.exit(i, { entryPrice: p.entryPriceUsd, barsHeld: 1, peakPrice: p.markPriceUsd })) { reason = "closed"; why = "exit rule triggered"; }
      }
      if (reason) {
        this.decision(a, "exit", { symbol: p.asset, reason: why, movePct: move, leverage: p.leverage });
        this.perps.closePosition(a.id, p.id, 100, reason);
      }
    }
  }

  /**
   * Real-money leverage (set by the server). Agents open Jupiter Perps positions from their own
   * account. Off unless OUTCRY_AGENT_LEVERAGE=on; leverage and position size are capped.
   */
  realPerps?: {
    enabled(): boolean;
    maxLeverage: number;
    maxPositionUsd: number;
    usdc(a: Agent): Promise<number>;
    positions(a: Agent): Promise<RealPerp[]>;
    open(a: Agent, req: OpenReq, bal: { usdc: number; sol: number }): Promise<{ trade: PerpTrade; sizeUsd: number; liquidationPriceUsd: number; positionPubkey: string }>;
    close(a: Agent, positionPubkey: string): Promise<PerpTrade>;
  };
  private realPerpCache = new Map<string, { at: number; list: RealPerp[] }>();
  /** agentId -> time before which it mustn't open again (an open is waiting for Jupiter's keeper). */
  private realPerpPending = new Map<string, number>();
  private realPerpClosing = new Map<string, number>();
  private realPerpOpened = new Map<string, string>();

  /** The agent's open real positions (cached 15 s); undefined if Jupiter can't be reached. */
  private async realPerpList(a: Agent, fresh = false): Promise<RealPerp[] | undefined> {
    const hit = this.realPerpCache.get(a.id);
    if (!fresh && hit && Date.now() - hit.at < 15_000) return hit.list;
    try {
      const list = await this.realPerps!.positions(a);
      // Positions that vanished were closed on-chain: take profit, stop loss or liquidation.
      for (const gone of (hit?.list ?? []).filter((p) => !list.some((q) => q.positionPubkey === p.positionPubkey))) {
        if (this.realPerpClosing.has(gone.positionPubkey)) { this.realPerpClosing.delete(gone.positionPubkey); continue; }
        const why = gone.tp && (gone.side === "long" ? gone.markPriceUsd >= gone.tp : gone.markPriceUsd <= gone.tp) ? "take profit" : gone.sl && (gone.side === "long" ? gone.markPriceUsd <= gone.sl : gone.markPriceUsd >= gone.sl) ? "stop loss" : "closed on-chain (take profit, stop or liquidation)";
        this.pushTrade(a.id, { t: Date.now(), side: "sell", symbol: `${gone.asset} ${gone.side} ${gone.leverage.toFixed(1)}x`, usd: gone.sizeUsd, pnlUsd: gone.pnlUsd });
        this.activity(a, `REAL · ${gone.asset} ${gone.side.toUpperCase()} ${gone.leverage.toFixed(1)}x ${why}, last P&L ${gone.pnlUsd >= 0 ? "+" : ""}${fmtUsd(gone.pnlUsd)}`);
        this.realRefreshed.delete(a.id);
      }
      this.realPerpCache.set(a.id, { at: Date.now(), list });
      a.stats.openPositions = list.length + this.positionsOf(a.id).length;
      return list;
    } catch {
      return undefined;
    }
  }

  private async openRealLeverage(a: Agent, asset: PerpAsset, lev: { x: number; side: "long" | "short" }, now: number) {
    const rp = this.realPerps!;
    const usdc = await rp.usdc(a).catch(() => a.balances.USDC ?? 0);
    a.balances.USDC = usdc;
    const sol = a.balances.SOL ?? 0;
    const solPx = this.d.market.priceUsd("SOL");
    // Keep 0.03 SOL in the account for network fees and the position's account deposit.
    const free = Math.max(usdc, Math.max(0, sol - 0.03) * solPx) * 0.97;
    const left = Math.max(0, a.spec.limits.maxPerDayUsd - a.stats.spentTodayUsd);
    const collateral = Math.floor(Math.min(a.spec.sizeUsd, free / (1 + lev.x * OPEN_FEE), rp.maxPositionUsd / lev.x, left) * 100) / 100;
    if (collateral < MIN_COLLATERAL_USD) {
      const why = left < MIN_COLLATERAL_USD ? "its daily limit is used up" : `less than $${MIN_COLLATERAL_USD} free for collateral`;
      this.decision(a, "skip", { asset, reason: why });
      const key = `levcash:${Math.floor(free)}:${Math.floor(left)}`;
      if (this.limitNotified.get(a.id) !== key) { this.limitNotified.set(a.id, key); this.activity(a, `${a.spec.name} didn't open: ${why}`); }
      return;
    }
    let px: number;
    try { px = this.d.market.priceUsd(asset); } catch { return; }
    const dir = lev.side === "long" ? 1 : -1, s = a.spec.exit;
    // Take profit and stop live on-chain with Jupiter, so they work even if Outcry is down.
    const round = (x: number) => Number(x.toPrecision(6));
    const req: OpenReq = { asset, side: lev.side, collateralUsd: collateral, leverage: lev.x, tp: round(px * (1 + (dir * s.takeProfitPct) / 100)), sl: round(px * (1 - (dir * s.stopLossPct) / 100)) };
    this.decision(a, "entry", { asset, price: px, leverage: lev.x, side: lev.side, collateralUsd: collateral, real: true });
    this.realPerpPending.set(a.id, now + 120_000);
    try {
      const r = await rp.open(a, req, { usdc, sol });
      if (r.trade.status !== "sent") throw new Error(r.trade.error ?? "not sent");
      a.stats.spentTodayUsd += collateral;
      this.realPerpOpened.set(r.positionPubkey, nowIso());
      this.realPerpCache.delete(a.id);
      this.realRefreshed.delete(a.id);
      this.pushTrade(a.id, { t: Date.now(), side: "buy", symbol: `${asset} ${lev.side} ${lev.x}x`, usd: r.sizeUsd });
      this.activity(a, `REAL · ${lev.side.toUpperCase()} ${asset} ${lev.x}x opened: ${fmtUsd(collateral)} in, position ${fmtUsd(r.sizeUsd)}, liquidation ≈ $${r.liquidationPriceUsd.toFixed(2)}, take profit $${req.tp}, stop $${req.sl}${r.trade.signature ? ` · https://solscan.io/tx/${r.trade.signature}` : ""}`);
    } catch (e) {
      this.realPerpPending.set(a.id, now + 60_000);
      this.activity(a, `REAL · ${lev.side.toUpperCase()} ${asset} ${lev.x}x not opened: ${(e as Error).message}`);
    }
  }

  private async manageRealLeverageExits(a: Agent) {
    const list = await this.realPerpList(a);
    if (!list?.length) return;
    const s = a.spec.exit;
    for (const p of list) {
      if ((this.realPerpClosing.get(p.positionPubkey) ?? 0) > Date.now()) continue;
      const move = (p.markPriceUsd / p.entryPriceUsd - 1) * 100 * (p.side === "long" ? 1 : -1);
      const opened = this.realPerpOpened.get(p.positionPubkey);
      let why = "";
      // Backups for the on-chain take profit / stop, plus time and rule exits.
      if (move <= -s.stopLossPct) why = `stop −${s.stopLossPct}% hit`;
      else if (move >= s.takeProfitPct) why = `take profit +${s.takeProfitPct}% hit`;
      else if (s.maxHoldMinutes && opened && Date.now() - Date.parse(opened) >= s.maxHoldMinutes * 60_000) why = `held ${s.maxHoldMinutes} min`;
      else if (a.spec.program && a.state !== "paused") {
        const prog = a.spec.program;
        const candles = this.d.market.candles(prog.asset, prog.timeframe, 400).slice(0, -1);
        const c = compile(prog, candles);
        const i = candles.length - 1;
        if (i >= c.warmup && c.exit(i, { entryPrice: p.entryPriceUsd, barsHeld: 1, peakPrice: p.markPriceUsd })) why = "exit rule triggered";
      }
      if (why) await this.closeRealPerp(a, p, why);
    }
  }

  private async closeRealPerp(a: Agent, p: RealPerp, why: string) {
    this.realPerpClosing.set(p.positionPubkey, Date.now() + 120_000);
    this.decision(a, "exit", { symbol: p.asset, reason: why, leverage: p.leverage, real: true });
    try {
      const t = await this.realPerps!.close(a, p.positionPubkey);
      if (t.status !== "sent") throw new Error(t.error ?? "not sent");
      this.realPerpCache.delete(a.id);
      this.realRefreshed.delete(a.id);
      a.stats.realizedPnlUsd += t.pnlUsd ?? p.pnlUsd;
      this.pushTrade(a.id, { t: Date.now(), side: "sell", symbol: `${p.asset} ${p.side} ${p.leverage.toFixed(1)}x`, usd: p.sizeUsd, pnlUsd: t.pnlUsd ?? p.pnlUsd });
      this.activity(a, `REAL · CLOSED ${p.asset} ${p.side.toUpperCase()} ${p.leverage.toFixed(1)}x (${why}), P&L ≈ ${(t.pnlUsd ?? p.pnlUsd) >= 0 ? "+" : ""}${fmtUsd(t.pnlUsd ?? p.pnlUsd)}${t.signature ? ` · https://solscan.io/tx/${t.signature}` : ""}`);
    } catch (e) {
      this.realPerpClosing.set(p.positionPubkey, Date.now() + 30_000);
      this.activity(a, `REAL · closing ${p.asset} ${p.side} failed, retrying: ${(e as Error).message}`);
    }
  }

  private async closeAllRealPerps(a: Agent, why: string) {
    const list = await this.realPerpList(a, true);
    for (const p of list ?? []) await this.closeRealPerp(a, p, why);
  }

  /**
   * Real-money execution (set by the server when live trading is configured).
   * Real agents swap on-chain from their own account instead of going through the paper desk.
   */
  realExec?: {
    swap(a: Agent, side: "buy" | "sell", mint: string, size: { usd?: number; pct?: number }): Promise<{ ok: boolean; error?: string; signature?: string; tokenAmount?: number; solAmount?: number }>;
    solBalance(a: Agent): Promise<number>;
  };
  private realRefreshed = new Map<string, number>();

  /** Switch an agent to real money once its account is funded (called by the server). */
  goReal(userId: string, agentId: string, address: string, fundedSol: number) {
    const a = this.mustOwn(userId, agentId);
    if (a.state === "killed") throw new Error(`${a.spec.name} was killed`);
    if (this.positionsOf(a.id).length) throw new Error(`Close ${a.spec.name}'s paper positions first (pause it and wait, or kill and rebuild)`);
    const solPx = this.d.market.priceUsd("SOL");
    a.real = { address, startedAt: new Date().toISOString(), fundedUsd: fundedSol * solPx };
    a.balances = { SOL: fundedSol };
    a.spec.mode = "auto";
    a.state = "live";
    a.stats = { ...a.stats, spentTodayUsd: 0, openPositions: 0, realizedPnlUsd: 0, equityUsd: fundedSol * solPx, peakEquityUsd: fundedSol * solPx };
    this.startUsd.set(a.id, fundedSol * solPx);
    this.history.set(a.id, []);
    this.trades.set(a.id, []);
    this.sample(a);
    this.d.audit.append(`user:${userId}`, "agent.real_started", { agentId, address, fundedSol });
    this.activity(a, `${a.spec.name} now trades REAL money from its own wallet (${fmtUsd(fundedSol * solPx)})`);
    this.publishState(a);
    return a;
  }

  /** A confirmed deposit (+) or withdrawal (-) of SOL: not profit or loss, so the baseline moves with it. */
  adjustRealFunding(userId: string, agentId: string, deltaSol: number) {
    const a = this.mustOwn(userId, agentId);
    if (!a.real) return;
    const usd = deltaSol * this.d.market.priceUsd("SOL");
    a.balances.SOL = Math.max(0, (a.balances.SOL ?? 0) + deltaSol);
    a.real.fundedUsd += usd;
    this.startUsd.set(a.id, (this.startUsd.get(a.id) ?? 0) + usd);
    a.stats.equityUsd = this.equityUsd(a);
    a.stats.peakEquityUsd = Math.max(a.stats.equityUsd, a.stats.peakEquityUsd + usd);
    this.realRefreshed.delete(a.id);
    this.d.audit.append(`user:${userId}`, "agent.real_funding", { agentId, deltaSol, usd });
    this.activity(a, `${deltaSol >= 0 ? "Deposited" : "Withdrew"} ${Math.abs(deltaSol).toFixed(4)} SOL (${fmtUsd(Math.abs(usd))}) ${deltaSol >= 0 ? "into" : "from"} ${a.spec.name}`);
  }

  private async refreshReal(a: Agent) {
    if (!a.real || !this.realExec) return;
    const last = this.realRefreshed.get(a.id) ?? 0;
    if (Date.now() - last < 20_000) return;
    this.realRefreshed.set(a.id, Date.now());
    const sol = await this.realExec.solBalance(a).catch(() => undefined);
    if (sol !== undefined) a.balances.SOL = sol;
    if (this.realPerps && (a.spec.leverage || a.balances.USDC)) {
      const usdc = await this.realPerps.usdc(a).catch(() => undefined);
      if (usdc !== undefined) a.balances.USDC = usdc;
    }
  }

  private mintOf(symbol: string) {
    const m = this.d.market.tokenRisk(symbol)?.mint ?? this.d.market.asset(symbol)?.address;
    return m && !m.startsWith("sim") ? m : undefined;
  }

  private async realBuy(a: Agent, symbol: string, usd: number) {
    const mint = this.mintOf(symbol);
    if (!mint) {
      this.decision(a, "skip", { symbol, reason: "not a real on-chain token" });
      return;
    }
    const r = await this.realExec!.swap(a, "buy", mint, { usd });
    if (!r.ok || !r.tokenAmount) {
      this.activity(a, `REAL · BUY ${symbol} failed: ${r.error ?? "no fill"}`);
      return;
    }
    const spentSol = r.solAmount ?? usd / this.d.market.priceUsd("SOL");
    a.balances.SOL = Math.max(0, (a.balances.SOL ?? 0) - spentSol);
    a.balances[symbol] = (a.balances[symbol] ?? 0) + r.tokenAmount;
    const price = usd / r.tokenAmount;
    const list = this.positions.get(a.id) ?? [];
    list.push({ symbol, qty: r.tokenAmount, entryPrice: price, peakPrice: price, openedAt: new Date().toISOString(), ticketId: r.signature ?? "real" });
    this.positions.set(a.id, list);
    a.stats.spentTodayUsd += usd;
    a.stats.openPositions = list.length;
    this.pushTrade(a.id, { t: Date.now(), side: "buy", symbol, usd });
    this.d.audit.append(`agent:${a.id}`, "agent.fill", { real: true, side: "buy", symbol, usd, signature: r.signature });
    this.activity(a, `REAL · BUY ${symbol} ${fmtUsd(usd)} confirmed`);
    this.realRefreshed.delete(a.id);
  }

  private async realSell(a: Agent, p: AgentPosition, reason: string) {
    const mint = this.mintOf(p.symbol);
    if (!mint) return;
    const r = await this.realExec!.swap(a, "sell", mint, { pct: 100 });
    if (!r.ok) {
      this.activity(a, `REAL · SELL ${p.symbol} failed (${reason}): ${r.error ?? "no fill"}`);
      return;
    }
    const proceedsUsd = (r.solAmount ?? 0) * this.d.market.priceUsd("SOL");
    const pnl = proceedsUsd - p.qty * p.entryPrice;
    a.balances.SOL = (a.balances.SOL ?? 0) + (r.solAmount ?? 0);
    delete a.balances[p.symbol];
    a.stats.realizedPnlUsd += pnl;
    a.stats.spentTodayUsd = Math.max(0, a.stats.spentTodayUsd - proceedsUsd);
    const list = (this.positions.get(a.id) ?? []).filter((x) => x !== p);
    this.positions.set(a.id, list);
    a.stats.openPositions = list.length;
    this.pushTrade(a.id, { t: Date.now(), side: "sell", symbol: p.symbol, usd: proceedsUsd, pnlUsd: pnl });
    this.d.audit.append(`agent:${a.id}`, "agent.fill", { real: true, side: "sell", symbol: p.symbol, usd: proceedsUsd, pnl, reason, signature: r.signature });
    this.activity(a, `REAL · SELL ${p.symbol} confirmed (${reason}), P&L ${pnl >= 0 ? "+" : ""}${fmtUsd(pnl)}`);
    this.realRefreshed.delete(a.id);
  }

  /** Sell every real position (used when stopping a real agent). */
  async closeAllReal(userId: string, agentId: string) {
    const a = this.mustOwn(userId, agentId);
    for (const p of [...this.positionsOf(a.id)]) await this.realSell(a, p, "agent stopped");
    return this.positionsOf(a.id).length;
  }

  /** Marketplace hooks (set by the app). */
  marketHooks?: {
    isCopy(agentId: string): boolean;
    blockedToken(agentId: string, mint: string): string | undefined;
    afterSell(agent: Agent, equityUsd: number, takeFromAgent: (usd: number) => number): void;
    onSourceUpdated?(agentId: string): void;
  };

  /** On-chain holder check (Helius / Solana RPC), set by the server. */
  verifyHolders?: (mint: string) => Promise<{ topWalletPct: number; top10Pct: number; poolPct: number } | undefined>;
  private verifyCache = new Map<string, { at: number; v: Awaited<ReturnType<NonNullable<AgentRuntime["verifyHolders"]>>> }>();

  private async verify(mint: string) {
    if (!this.verifyHolders) return undefined;
    const hit = this.verifyCache.get(mint);
    if (hit && Date.now() - hit.at < 15_000) return hit.v;
    const v = await this.verifyHolders(mint).catch(() => undefined);
    this.verifyCache.set(mint, { at: Date.now(), v });
    if (this.verifyCache.size > 2_000) this.verifyCache.delete(this.verifyCache.keys().next().value!);
    return v;
  }

  /** Young launches that failed a filter so far: re-checked every tick until they pass or age out. */
  private pendingChecks = new Map<string, Map<string, string>>();
  private skipStats = new Map<string, { at: number; checked: number; reasons: Map<string, number> }>();

  private async tickSniper(a: Agent) {
    const seen = this.seenTokens.get(a.id) ?? new Set<string>();
    this.seenTokens.set(a.id, seen);
    const waiting = this.pendingChecks.get(a.id) ?? new Map<string, string>();
    this.pendingChecks.set(a.id, waiting);
    const maxAge = a.spec.universe?.maxAgeSeconds ?? 3_600;
    const fresh = this.d.market.recentLaunches(300).filter((l) => !seen.has(l.mint));
    for (const l of fresh) {
      const risk = this.d.market.tokenRisk(l.mint);
      if (!risk) {
        seen.add(l.mint);
        continue;
      }
      const age = risk.ageSeconds ?? risk.ageMinutes * 60;
      const first = !waiting.has(l.mint);
      if (age > maxAge) {
        seen.add(l.mint);
        const last = waiting.get(l.mint);
        waiting.delete(l.mint);
        // Launches that were already old when the agent started are ignored silently.
        if (age <= maxAge + 600) this.decision(a, "skip", { symbol: risk.symbol, reason: last ? `${last}; aged out after ${maxAge}s` : `launched ${Math.round(age)}s ago (max ${maxAge}s)` });
        continue;
      }
      // Never snipe a token the owner launched themselves.
      const reg = this.d.registry.get(risk.mint);
      if (reg && reg.creatorUserId === a.userId) {
        seen.add(l.mint);
        this.decision(a, "skip", { symbol: risk.symbol, reason: "your own launch" });
        continue;
      }
      const blocked = this.marketHooks?.blockedToken(a.id, risk.mint);
      if (blocked) {
        seen.add(l.mint);
        this.decision(a, "skip", { symbol: risk.symbol, reason: blocked });
        continue;
      }
      const reason = this.filterReason(a, risk);
      if (reason) {
        // Not yet: holders and concentration change fast in the first minutes. Check again next tick.
        waiting.set(l.mint, reason);
        if (first) {
          this.decision(a, "skip", { symbol: risk.symbol, reason, recheck: true });
          this.countSkip(a, reason);
        }
        continue;
      }
      // Passed on stream data: confirm holder concentration on-chain before buying.
      const chain = await this.verify(l.mint);
      let verified = false;
      if (chain) {
        (this.d.market as { updateMeme?: (m: string, p: object) => void }).updateMeme?.(l.mint, { topWalletPct: chain.topWalletPct, top10Pct: chain.top10Pct, poolPct: chain.poolPct, topWalletUnknown: false });
        const again = this.filterReason(a, { ...risk, topWalletPct: chain.topWalletPct, top10Pct: chain.top10Pct, topWalletUnknown: false });
        if (again) {
          waiting.set(l.mint, `${again} (on-chain check)`);
          if (first) this.countSkip(a, again);
          this.decision(a, "skip", { symbol: risk.symbol, reason: `${again} (on-chain check)`, recheck: true });
          continue;
        }
        verified = true;
      } else if (risk.topWalletUnknown && !(risk.top10Pct !== undefined && a.spec.universe && risk.top10Pct <= a.spec.universe.maxTopWalletPct)) {
        // Couldn't measure the top wallet on-chain this time: don't buy blind, try again next tick.
        waiting.set(l.mint, "top wallet not verified yet");
        continue;
      }
      seen.add(l.mint);
      waiting.delete(l.mint);
      this.decision(a, "entry", { symbol: risk.symbol, holders: risk.holdersCollapsed, topWalletPct: chain?.topWalletPct ?? risk.topWalletPct, top10Pct: chain?.top10Pct ?? risk.top10Pct, ageSeconds: Math.round(age), onChainVerified: verified });
      await this.buy(a, risk.symbol, "SOL");
    }
    if (seen.size > 5_000) {
      const keep = [...seen].slice(-2_000);
      seen.clear();
      keep.forEach((m) => seen.add(m));
    }
    this.flushSkipSummary(a);
  }

  /** One activity line per minute instead of one per skipped launch. */
  private countSkip(a: Agent, reason: string) {
    const st = this.skipStats.get(a.id) ?? { at: Date.now(), checked: 0, reasons: new Map<string, number>() };
    st.checked++;
    const kind = this.reasonKind(a, reason);
    st.reasons.set(kind, (st.reasons.get(kind) ?? 0) + 1);
    this.skipStats.set(a.id, st);
  }

  /** Group skip reasons into readable categories that name the agent's own limit. */
  private reasonKind(a: Agent, reason: string) {
    const u = a.spec.universe;
    if (/holders/.test(reason) && /needs/.test(reason)) return `fewer than ${u?.minHolders ?? "?"} holders`;
    if (/^top 10/.test(reason)) return `top 10 wallets over ${u?.maxTop10Pct ?? "?"}%`;
    if (/^top wallet holds/.test(reason)) return `top wallet over ${u?.maxTopWalletPct ?? "?"}%`;
    return reason;
  }

  private flushSkipSummary(a: Agent, force = false) {
    const st = this.skipStats.get(a.id);
    if (!st || (!force && Date.now() - st.at < 60_000)) return;
    this.skipStats.delete(a.id);
    const ranked = [...st.reasons.entries()].sort((x, y) => y[1] - x[1]);
    if (!ranked.length) return;
    if (this.marketHooks?.isCopy(a.id)) {
      // Don't reveal the creator's filters through the activity feed.
      this.activity(a, `Checked ${st.checked} new launch${st.checked > 1 ? "es" : ""} in the last minute; none matched the strategy yet.`);
      return;
    }
    const why = ranked.slice(0, 2).map(([k, n]) => `${n} ${k}`).join(", ");
    const best = this.watching(a.id)[0];
    const closest = best && a.spec.universe ? ` Closest: $${best.symbol} with ${best.holders}/${a.spec.universe.minHolders} holders at ${best.ageSeconds}s${best.holders >= a.spec.universe.minHolders ? `, held back by: ${best.reason}` : ""}.` : "";
    this.activity(a, `Checked ${st.checked} new launch${st.checked > 1 ? "es" : ""} in the last minute, none passed yet (${why}).${closest}`);
  }

  /** Today's spending against the daily limit (days are UTC: they reset at 00:00 UTC). */
  budget(a: Agent) {
    const dayStart = Date.parse(`${dayKey()}T00:00:00Z`);
    const buys = (this.trades.get(a.id) ?? []).filter((t) => t.side === "buy" && t.t >= dayStart);
    const fundAsset = a.spec.kind === "sniper" ? "SOL" : "USDC";
    let cashUsd = 0;
    try {
      cashUsd = (a.balances[fundAsset] ?? 0) * this.d.market.priceUsd(fundAsset);
    } catch {
      /* ignore */
    }
    return {
      budgetUsd: a.spec.limits.maxPerDayUsd,
      cashUsd,
      inPositionsUsd: Math.max(0, a.stats.equityUsd - cashUsd),
      buysToday: buys.map((b) => ({ t: b.t, symbol: b.symbol, usd: b.usd })),
      outOfCash: cashUsd < a.spec.sizeUsd * 0.9,
    };
  }

  /** Launches the sniper is still re-checking, closest to passing first. */
  watching(agentId: string) {
    const a = this.agents.get(agentId);
    const w = this.pendingChecks.get(agentId);
    if (!a || !w) return [];
    const out: { symbol: string; mint: string; ageSeconds: number; holders: number; top10Pct?: number; reason: string }[] = [];
    for (const [mint, reason] of w) {
      const r = this.d.market.tokenRisk(mint);
      if (!r) continue;
      const hidden = this.marketHooks?.isCopy(agentId);
      out.push({ symbol: r.symbol, mint, ageSeconds: Math.round(r.ageSeconds ?? r.ageMinutes * 60), holders: r.holdersCollapsed, top10Pct: hidden ? undefined : r.top10Pct, reason: hidden ? "not matching the strategy yet" : this.reasonKind(a, reason) });
    }
    return out.sort((x, y) => y.holders - x.holders).slice(0, 8);
  }

  private async manageExits(a: Agent) {
    if (a.spec.leverage || this.perps.view(a.id).length) await this.manageLeverageExits(a);
    const s = a.spec.exit;
    for (const p of [...this.positionsOf(a.id)]) {
      if (this.hasPending(a.id, "sell", p.symbol)) continue;
      const px = this.d.market.priceUsd(p.symbol);
      p.peakPrice = Math.max(p.peakPrice, px);
      const chg = (px / p.entryPrice - 1) * 100;
      let reason: string | null = null;
      if (chg <= -s.stopLossPct) reason = `stop −${s.stopLossPct}% hit (${chg.toFixed(1)}%)`;
      else if (chg >= s.takeProfitPct) reason = `take profit +${s.takeProfitPct}% hit (+${chg.toFixed(1)}%)`;
      else if (s.maxHoldMinutes && Date.now() - Date.parse(p.openedAt) >= s.maxHoldMinutes * 60_000) reason = `held ${s.maxHoldMinutes} min, time exit (${chg >= 0 ? "+" : ""}${chg.toFixed(1)}%)`;
      else if (a.spec.kind === "rules") {
        const prog = a.spec.program!;
        const candles = this.d.market.candles(prog.asset, prog.timeframe, 400).slice(0, -1);
        const c = compile(prog, candles);
        const i = candles.length - 1;
        if (i >= c.warmup && c.exit(i, { entryPrice: p.entryPrice, barsHeld: 1, peakPrice: p.peakPrice })) reason = "exit rule triggered";
      }
      if (reason) {
        this.decision(a, "exit", { symbol: p.symbol, reason, pnlPct: chg });
        await this.sell(a, p, reason);
      }
    }
  }

  private checkDrawdown(a: Agent) {
    a.stats.equityUsd = this.equityUsd(a);
    a.stats.peakEquityUsd = Math.max(a.stats.peakEquityUsd, a.stats.equityUsd);
    const dd = a.stats.peakEquityUsd > 0 ? ((a.stats.peakEquityUsd - a.stats.equityUsd) / a.stats.peakEquityUsd) * 100 : 0;
    if (dd > a.spec.limits.maxDrawdownPct) {
      a.state = "paused";
      this.d.audit.append(`agent:${a.id}`, "agent.auto_paused", { drawdownPct: dd });
      this.activity(a, `Paused: drawdown ${dd.toFixed(1)}% is over its ${a.spec.limits.maxDrawdownPct}% limit. Positions kept.`);
      this.publishState(a);
    }
  }

  private equityUsd(a: Agent) {
    let v = this.perps.view(a.id).reduce((t, p) => t + p.valueUsd, 0);
    v += (this.realPerpCache.get(a.id)?.list ?? []).reduce((t, p) => t + Math.max(0, p.collateralUsd + p.pnlUsd), 0);
    for (const [k, amt] of Object.entries(a.balances)) {
      try {
        v += amt * this.d.market.priceUsd(k);
      } catch {
        /* ignore */
      }
    }
    return v;
  }

  // -------------------------------------------------------------------------
  // Orders
  // -------------------------------------------------------------------------

  private async buy(a: Agent, symbol: string, quote: "USDC" | "SOL") {
    const lim = a.spec.limits;
    // Check 1 of 3: the runtime's own limits, before any ticket exists.
    // Proposals still waiting for the user's tap count against the cap too.
    const pendingUsd = [...this.pendingTickets].filter(([id, p]) => p.agentId === a.id && p.side === "buy" && ["needs_confirmation", "needs_second_confirmation", "approved", "submitted"].includes(this.d.desk.get(id).status)).reduce((s, [id]) => s + (this.d.desk.get(id) as OrderTicket).totalUsd, 0);
    // The agent trades its own wallet: it can buy while it has cash (sale proceeds included).
    // Real agents always hold their cash in SOL (their own on-chain account).
    const cashAsset = a.real ? "SOL" : quote;
    const cashUsd = (a.balances[cashAsset] ?? 0) * this.d.market.priceUsd(cashAsset) - pendingUsd;
    if (cashUsd < a.spec.sizeUsd * 0.9) {
      this.decision(a, "skip", { symbol, reason: "no free cash (all funds in open positions)" });
      if (this.limitNotified.get(a.id) !== `cash:${this.positionsOf(a.id).length}`) {
        this.limitNotified.set(a.id, `cash:${this.positionsOf(a.id).length}`);
        this.activity(a, `${a.spec.name} has ${fmtUsd(Math.max(0, cashUsd))} free; it buys again when a position is sold`);
      }
      return;
    }
    const pendingBuys = [...this.pendingTickets].filter(([id, p]) => p.agentId === a.id && p.side === "buy" && ["needs_confirmation", "needs_second_confirmation"].includes(this.d.desk.get(id).status)).length;
    if (this.positionsOf(a.id).length + pendingBuys >= lim.maxOpenPositions) {
      this.decision(a, "skip", { symbol, reason: `already at ${lim.maxOpenPositions} open positions` });
      // One line until a position closes, not one per launch.
      const key = `full:${this.positionsOf(a.id).length}:${lim.maxOpenPositions}`;
      if (this.limitNotified.get(`${a.id}:full`) !== key) {
        this.limitNotified.set(`${a.id}:full`, key);
        this.activity(a, `${a.spec.name} is at its ${lim.maxOpenPositions} open positions; it buys again when one is sold`);
      }
      return;
    }
    // Spend the trade size, or what's left of the wallet after fees if that's a bit less.
    const spendUsd = Math.min(a.spec.sizeUsd, cashUsd / 1.03);
    if (a.real && !this.realExec) return this.decision(a, "skip", { symbol, reason: "real trading is unavailable on this server right now" });
    if (a.real && this.realExec) {
      // Keep ~0.01 SOL in the agent's account for network fees and token-account deposits.
      const reserveUsd = 0.01 * this.d.market.priceUsd("SOL");
      const usd = Math.min(spendUsd, cashUsd - reserveUsd);
      if (usd < 1) return this.decision(a, "skip", { symbol, reason: "not enough SOL left after the fee reserve" });
      return this.realBuy(a, symbol, usd);
    }
    const amount = spendUsd / this.d.market.priceUsd(quote);
    const t = await this.d.desk.proposeOrder({
      userId: a.userId,
      source: { type: "agent", agentId: a.id },
      jacket: a.spec.markets[0],
      legs: [{ side: "buy", asset: symbol, quoteAsset: quote, amount, maxSlippageBps: quote === "SOL" ? 1_000 : 100 }],
    });
    await this.afterPropose(a, t, "buy", symbol);
  }

  private async sell(a: Agent, p: AgentPosition, reason: string) {
    if (a.real) {
      if (!this.realExec) return this.activity(a, `REAL · SELL ${p.symbol} waiting: real trading unavailable right now`);
      return this.realSell(a, p, reason);
    }
    const t = await this.d.desk.proposeOrder({
      userId: a.userId,
      source: { type: "agent", agentId: a.id },
      jacket: a.spec.markets[0],
      legs: [{ side: "sell", asset: p.symbol, quoteAsset: a.spec.kind === "sniper" ? "SOL" : "USDC", amount: p.qty, maxSlippageBps: a.spec.kind === "sniper" ? 1_500 : 150 }],
    });
    t.notes.unshift(`Exit reason: ${reason}`);
    await this.afterPropose(a, t, "sell", p.symbol);
  }

  private async afterPropose(a: Agent, t: OrderTicket, side: "buy" | "sell", symbol: string) {
    if (t.status === "rejected") {
      this.activity(a, `${side.toUpperCase()} ${symbol} rejected: ${t.rejection}`);
      return;
    }
    this.pendingTickets.set(t.id, { agentId: a.id, side, symbol });
    if (a.spec.mode === "ask") {
      this.activity(a, `Proposed ${side.toUpperCase()} ${symbol} for ${fmtUsd(t.totalUsd)}: waiting for your tap`);
      this.d.bus.publish({ type: "agent.proposal", userId: a.userId, agentId: a.id, ticketId: t.id });
      return;
    }
    await this.d.desk.approve(t.id, { secondConfirmation: true });
    this.reconcile(a);
  }

  private hasPending(agentId: string, side: "buy" | "sell", symbol?: string) {
    for (const [id, p] of this.pendingTickets) {
      if (p.agentId !== agentId || p.side !== side || (symbol && p.symbol !== symbol)) continue;
      const t = this.d.desk.get(id);
      if (["needs_confirmation", "needs_second_confirmation", "approved", "submitted"].includes(t.status)) return true;
    }
    return false;
  }

  private pushTrade(id: string, x: { t: number; side: "buy" | "sell"; symbol: string; usd: number; pnlUsd?: number }) {
    const l = this.trades.get(id) ?? [];
    l.push(x);
    if (l.length > 300) l.shift();
    this.trades.set(id, l);
  }

  /** Fold filled or failed agent tickets into positions and stats. */
  private reconcile(a: Agent) {
    for (const [id, p] of [...this.pendingTickets]) {
      if (p.agentId !== a.id) continue;
      const t = this.d.desk.get(id) as OrderTicket;
      if (t.status === "filled") {
        const fill = t.fills[0]!;
        const leg = t.legs[0]!;
        if (p.side === "buy") {
          const price = this.d.market.priceUsd(leg.quoteAsset) * (fill.amountIn / fill.amountOut);
          const list = this.positions.get(a.id) ?? [];
          list.push({ symbol: p.symbol, qty: fill.amountOut, entryPrice: price, peakPrice: price, openedAt: fill.at, ticketId: id });
          this.positions.set(a.id, list);
          a.stats.spentTodayUsd += t.totalUsd;
          this.pushTrade(a.id, { t: Date.now(), side: "buy", symbol: p.symbol, usd: t.totalUsd });
          this.activity(a, `${a.spec.mode === "paper" ? "PAPER · " : ""}BUY ${p.symbol} ${fmtUsd(t.totalUsd)} filled`);
        } else {
          const list = this.positions.get(a.id) ?? [];
          const idx = list.findIndex((x) => x.symbol === p.symbol);
          if (idx >= 0) {
            const pos = list[idx]!;
            const proceedsUsd = fill.amountOut * this.d.market.priceUsd(leg.quoteAsset);
            const pnl = proceedsUsd - pos.qty * pos.entryPrice;
            a.stats.realizedPnlUsd += pnl;
            // The budget is the agent's wallet: sale proceeds can be reinvested (net, not gross).
            a.stats.spentTodayUsd = Math.max(0, a.stats.spentTodayUsd - proceedsUsd);
            list.splice(idx, 1);
            this.pushTrade(a.id, { t: Date.now(), side: "sell", symbol: p.symbol, usd: proceedsUsd, pnlUsd: pnl });
            if (this.marketHooks) {
              const asset = leg.quoteAsset;
              this.marketHooks.afterSell(a, this.equityUsd(a), (usd) => {
                const px = this.d.market.priceUsd(asset);
                const have = (a.balances[asset] ?? 0) * px;
                const take = Math.min(usd, have);
                if (take <= 0) return 0;
                a.balances[asset] = (a.balances[asset] ?? 0) - take / px;
                this.activity(a, `Performance fee to the creator: ${fmtUsd(take)}`);
                return take;
              });
            }
            this.activity(a, `${a.spec.mode === "paper" ? "PAPER · " : ""}SELL ${p.symbol} filled, P&L ${pnl >= 0 ? "+" : ""}${fmtUsd(pnl)}`);
          }
        }
        a.stats.openPositions = this.positionsOf(a.id).length;
        this.pendingTickets.delete(id);
        this.d.audit.append(`agent:${a.id}`, "agent.fill", { ticketId: id, side: p.side, symbol: p.symbol });
      } else if (["failed", "rejected", "cancelled"].includes(t.status)) {
        this.activity(a, `${p.side.toUpperCase()} ${p.symbol} ${t.status}${t.rejection ? `: ${t.rejection}` : ""}`);
        this.pendingTickets.delete(id);
      }
    }
  }

  /** Answer "why did X buy Y?" from the audit log, not from memory. */
  explain(agentId: string, limit = 10) {
    return this.d.audit.query((e) => e.actor === `agent:${agentId}` && e.action.startsWith("agent.decision"), limit);
  }

  // -------------------------------------------------------------------------

  private decision(a: Agent, kind: "entry" | "exit" | "skip", data: Record<string, unknown>) {
    this.d.audit.append(`agent:${a.id}`, `agent.decision.${kind}`, { version: a.version, ...data });
  }

  private activity(a: Agent, message: string) {
    this.d.bus.publish({ type: "agent.activity", userId: a.userId, agentId: a.id, message });
  }

  private publishState(a: Agent) {
    this.d.bus.publish({ type: "agent.state", userId: a.userId, agentId: a.id, state: a.state });
  }

  private mustOwn(userId: string, agentId: string) {
    const a = this.agents.get(agentId);
    if (!a || a.userId !== userId) throw new Error("Agent not found");
    return a;
  }
}

const fmtUsd = (n: number) => `${n < 0 ? "-" : ""}$${Math.abs(n).toFixed(2)}`;
