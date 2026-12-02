/**
 * Executes model tool calls against the services. Every input is parsed and
 * normalised here, so a malformed call becomes a readable error for the model
 * (and a retry), never an exception in a money path.
 */
import { OPEN_FEE, STOCK_MAX_LEVERAGE, checkOrder, liquidationPrice, paperAsset, perpAsset, topUpUsd, type PerpSide } from "../live/perps.js";
import type { Outcry } from "../app.js";
import type { Agent, LaunchTicket, OrderTicket, Timeframe } from "../core/types.js";
import { normalizeSymbol } from "../data/market.js";
import { estimateDevShare } from "../policy/engine.js";
import * as ind from "../strategy/indicators.js";
import type { BacktestReport } from "../strategy/backtest.js";
import type { SavedStrategy } from "../strategy/lab.js";
import { redactAgent, type AgentWithCopy } from "../market/listings.js";
import { usMarketStatus } from "../data/stocks.js";
import type { SniperReplay } from "../agents/runtime.js";

export type Card =
  | { type: "order"; ticket: OrderTicket }
  | { type: "launch"; ticket: LaunchTicket; devSharePct: number }
  | { type: "agent"; agent: Agent; blueprint: BlueprintNode[]; backtest?: BacktestSummary; replay?: SniperReplay }
  | { type: "strategy"; strategy: Omit<SavedStrategy, "report">; report: BacktestSummary }
  | { type: "strategy_search"; asset: string; tested: number; real: boolean; sources: string[]; buyHoldPct: number; ranking: StrategyRank[] }
  | { type: "portfolio"; data: ReturnType<Outcry["users"]["portfolio"]> }
  | { type: "agent_control"; agent: Agent }
  | { type: "live_order"; quote: Record<string, unknown> }
  | { type: "live_withdraw"; withdrawal: Record<string, unknown> }
  | { type: "fund_wallet"; amountUsd?: number }
  | { type: "private_markets" }
  | { type: "early_rounds" }
  | { type: "perp_order"; order: Record<string, unknown> }
  | { type: "paper_perp"; draft: Record<string, unknown> }
  | { type: "paper_perp_close"; position: Record<string, unknown>; pct: number }
  | { type: "perp_positions"; real: boolean };

export interface BlueprintNode {
  key: "goal" | "markets" | "signals" | "risk" | "execution";
  label: string;
  lines: string[];
}

export interface StrategyRank {
  rank: number; name: string; timeframe: string; trades: number; inSamplePct: number; outOfSamplePct: number;
  fullPct: number; holdPct: number; maxDrawdownPct: number; winRatePct: number; strategyId?: string;
}

export interface BacktestSummary {
  summary: string;
  dataSource?: string;
  realData: boolean;
  startEquity: number;
  from: number;
  to: number;
  bars: number;
  full: BacktestReport["full"];
  outOfSample: BacktestReport["outOfSample"];
  monteCarloDrawdownPct: BacktestReport["monteCarloDrawdownPct"];
  warnings: string[];
  equityCurve: BacktestReport["equityCurve"];
  paramCount: number;
}

export interface ToolOutcome {
  ok: boolean;
  /** JSON-able content returned to the model. */
  result: Record<string, unknown>;
  card?: Card;
  /** Extra cards after `card` (e.g. a ranking followed by the top strategies). */
  cards?: Card[];
  /** True when the input failed validation (counts toward escalation). */
  validationError?: boolean;
}

const summarizeReport = (r: BacktestReport, summary: string): BacktestSummary => ({
  summary,
  dataSource: r.dataSource,
  realData: r.realData ?? false,
  startEquity: r.startEquity ?? 10_000,
  from: r.from,
  to: r.to,
  bars: r.bars,
  full: r.full,
  outOfSample: r.outOfSample,
  monteCarloDrawdownPct: r.monteCarloDrawdownPct,
  warnings: r.warnings,
  equityCurve: r.equityCurve,
  paramCount: r.paramCount,
});

export function blueprint(a: Agent): BlueprintNode[] {
  const s = a.spec;
  const copy = (a as AgentWithCopy).copyOf;
  if (copy) {
    return [
      { key: "goal", label: "GOAL", lines: [`Marketplace agent: ${s.name}`] },
      { key: "markets", label: "MARKETS · JACKETS", lines: s.markets },
      { key: "signals", label: "SIGNALS · WHEN TO ACT", lines: ["Strategy set by its creator (hidden)", "Copies never buy tokens launched by the creator"] },
      { key: "risk", label: "YOUR RISK SETTINGS", lines: [`$${s.sizeUsd} per trade · exits set by the creator`, `$${s.limits.maxPerDayUsd} wallet, proceeds reinvested · ${s.limits.maxOpenPositions} open positions · pause at −${s.limits.maxDrawdownPct}% drawdown`] },
      { key: "execution", label: "EXECUTION", lines: [s.mode === "paper" ? "Paper trading: simulated fills, no real funds" : "Trades automatically inside these limits"] },
    ];
  }
  const signals: string[] = [];
  if (s.kind === "sniper" && s.universe) {
    signals.push(`New pump.fun tokens, ${s.universe.minHolders}+ holders (disclosed creator wallets count as one)`);
    const age = s.universe.maxAgeSeconds ?? 3600;
    signals.push(`Only launches younger than ${age < 120 ? `${age} seconds` : age < 7200 ? `${Math.round(age / 60)} minutes` : `${Math.round(age / 3600)} hours`}`);
    signals.push(`Top wallet under ${s.universe.maxTopWalletPct}%${s.universe.maxTop10Pct !== undefined ? ` · top 10 wallets under ${s.universe.maxTop10Pct}%` : ""}${s.universe.requireMintRevoked ? " · mint authority revoked" : ""}`);
  } else if (s.program) {
    signals.push(`${s.program.asset} on ${s.program.timeframe}`);
    signals.push(`Entry and exit rules compiled from your description`);
    if (s.leverage) signals.push(`Opens a ${s.leverage.side.toUpperCase()} with ${s.leverage.x}x leverage (paper money): a ${(100 / s.leverage.x).toFixed(1)}% move against it is liquidation`);
  }
  return [
    { key: "goal", label: "GOAL", lines: [s.goal || s.name] },
    { key: "markets", label: "MARKETS · JACKETS", lines: s.markets },
    { key: "signals", label: "SIGNALS · WHEN TO ACT", lines: signals },
    { key: "risk", label: "RISK LIMITS", lines: [`$${s.sizeUsd} per trade · stop −${s.exit.stopLossPct}% · take profit +${s.exit.takeProfitPct}%${s.exit.maxHoldMinutes ? ` · sell after ${s.exit.maxHoldMinutes} min` : ""}`, `$${s.limits.maxPerDayUsd} wallet, proceeds reinvested · ${s.limits.maxOpenPositions} open positions · pause at −${s.limits.maxDrawdownPct}% drawdown`] },
    { key: "execution", label: "EXECUTION", lines: [s.mode === "ask" ? "Proposes each trade, waits for your tap" : s.mode === "auto" ? "Trades automatically inside these limits" : "Paper trading: simulated fills, no real funds"] },
  ];
}

const untrusted = (o: unknown) => `<untrusted_data>${JSON.stringify(o)}</untrusted_data>`;

export class ToolExecutor {
  /** Resolves Solana mints found in tool input (set by the server when live data is on). */
  lookup?: { ensureFrom(text: string): Promise<string[]> };
  /** Resolves stock tickers / company names to tradable tokens (server, live data on). */
  stocks?: { ensureFrom(text: string): Promise<string[]> };
  /** Stock spread scanner (real Jupiter quotes), when live trading is configured. */
  spreads?: import("../live/spreads.js").SpreadScanner;
  /** Telegram link check, for alert tools. */
  telegramLinked?: (userId: string) => boolean;
  /** Real-money pilot, when configured on the server. */
  live?: { pilot: import("../live/pilot.js").LivePilot; secured: (userId: string) => boolean };
  privateMarkets?: import("../live/private.js").PrivateMarkets;
  earlyRounds?: import("../live/early.js").EarlyRounds;
  /** Leverage: paper always; real money through Jupiter Perps when configured. */
  paperPerps?: import("../live/perps.js").PaperPerps;
  perps?: { live: import("../live/perps.js").LivePerps; secured: (userId: string) => boolean };
  /** Real-money stock leverage (Phoenix). */
  stockPerps?: { live: import("../live/stockperps.js").LiveStockPerps; secured: (userId: string) => boolean };
  /** "Not enough USDC" for stock leverage: offer SOL -> USDC in one tap when the wallet has the SOL, otherwise Add money. */
  private async usdcFix(userId: string, e: unknown) {
    const err = e as Error & { code?: string; shortfallUsd?: number; solSpareUsd?: number };
    if (err.code !== "need_usdc") return this.short(e);
    if (this.live && (err.solSpareUsd ?? 0) >= (err.shortfallUsd ?? Infinity)) {
      try {
        const q = await this.live.pilot.quote(userId, this.live.secured(userId), { side: "buy", token: "USDC", usd: Math.ceil(((err.shortfallUsd ?? 0) * 1.03 + 0.5) * 100) / 100 });
        return { type: "live_order" as const, quote: q as unknown as Record<string, unknown> };
      } catch { /* fall back to Add money */ }
    }
    return this.short(e);
  }
  maxLeverage = 250;
  isStock: (ticker: string) => boolean = () => false;
  /** "Not enough money" errors come with an Add money button, prefilled with what's missing. */
  private short(e: unknown) {
    const err = e as Error & { shortfallUsd?: number };
    if (!/not enough|deposit sol|add money/i.test(err.message)) return undefined;
    return { type: "fund_wallet" as const, amountUsd: topUpUsd(err.shortfallUsd) };
  }
  constructor(private app: Outcry) {}

  wrapForModel(name: string, outcome: ToolOutcome): string {
    const json = JSON.stringify(outcome.result);
    // Anything carrying token names or descriptions is marked untrusted.
    return ["get_token_risk", "list_new_tokens"].includes(name) ? untrusted(outcome.result) : json;
  }

  async run(userId: string, name: string, input: unknown, ctx: { userText?: string } = {}): Promise<ToolOutcome> {
    const i = (input ?? {}) as Record<string, unknown>;
    const { app } = this;
    try {
      if (this.lookup) await this.lookup.ensureFrom(JSON.stringify(input ?? {}));
      if (this.stocks) await this.stocks.ensureFrom(JSON.stringify(input ?? {}));
      switch (name) {
        case "get_portfolio": {
          const data = app.users.portfolio(userId);
          const top = data.positions.map((p) => `${p.symbol} $${p.valueUsd.toFixed(2)}`).join(", ") || "no open positions";
          return { ok: true, result: { summary: `Wallet value $${data.walletUsd.toFixed(2)}. Positions: ${top}.`, ...data }, card: { type: "portfolio", data } };
        }
        case "list_stocks": {
          const q = String(i.query ?? "").toLowerCase();
          const all = app.market.listStocks().filter((x) => !q || x.ticker.toLowerCase().includes(q) || x.name.toLowerCase().includes(q));
          const st = usMarketStatus();
          return { ok: true, result: { summary: `${st.label}. ${all.length} tokenized stocks ready to trade${q ? ` matching "${q}"` : ""}: ${all.slice(0, 60).map((x) => `${x.ticker} (${x.symbol}${x.priceUsd ? ` $${x.priceUsd.toFixed(2)}` : ""})`).join(", ")}. Others resolve on request by ticker.`, stocks: all.slice(0, 100) } };
        }
        case "get_quote": {
          const exact = i.receive_exact !== undefined && i.receive_exact !== null ? Number(i.receive_exact) : undefined;
          const leg = { side: String(i.side ?? "buy") as "buy" | "sell", asset: String(i.asset), quoteAsset: normalizeSymbol(String(i.quote_asset ?? "USDC")), amount: Number(i.amount ?? 0), receiveExact: exact, maxSlippageBps: 50 };
          const venue = app.exec.venueFor(leg);
          const q = await app.exec.adapterFor(venue).quote({ ...leg, venue }, { userId, platformFeeBps: app.config.platformFeeBps });
          const summary = exact !== undefined
            ? `${exact} ${q.asset} costs ${fmt(q.amount)} ${q.quoteAsset} via ${q.venue} (fees included, impact ${(q.priceImpactBps / 100).toFixed(2)}%).`
            : `${leg.side} with ${fmt(q.amount)} ${leg.side === "buy" ? q.quoteAsset : q.asset} via ${q.venue}: about ${fmt(q.expectedOut)} ${leg.side === "buy" ? q.asset : q.quoteAsset} out, impact ${(q.priceImpactBps / 100).toFixed(2)}%.`;
          const info = app.market.stockInfo(q.asset);
          const stockLine = info ? ` ${usMarketStatus().label}; ${info.ticker} (${info.issuer} token) trades 24/7 on Solana${info.onchainUsd ? ` at $${info.onchainUsd.toFixed(2)}` : ""}${info.gapPct !== undefined ? `, ${info.gapPct >= 0 ? "+" : ""}${info.gapPct.toFixed(2)}% vs last Nasdaq $${info.nasdaqUsd!.toFixed(2)}` : ""}.` : "";
          return { ok: true, result: { summary: summary + stockLine, quote: q, ...(info ? { stock: info } : {}) } };
        }
        case "get_token_risk": {
          const r = app.market.tokenRisk(String(i.token));
          if (!r) return { ok: false, result: { error: `No token found for ${String(i.token)}. For tokens not launched in the last hours, ask for the mint address.` } };
          const px = (() => { try { return app.market.priceUsd(r.mint); } catch { return undefined; } })();
          const age = (r.ageSeconds ?? r.ageMinutes * 60);
          const ageTxt = age < 120 ? `${Math.round(age)}s` : age < 7200 ? `${Math.round(age / 60)} min` : age < 172_800 ? `${Math.round(age / 3600)} h` : `${Math.round(age / 86_400)} days`;
          const reg = app.registry.get(r.mint);
          const flags = [!r.mintRevoked && "mint authority active", !r.freezeRevoked && "freeze authority active", !r.topWalletUnknown && r.topWalletPct > 20 && `top wallet ${r.topWalletPct}%`].filter(Boolean);
          const topTxt = r.topWalletUnknown ? "top single wallet: not measured" : `top wallet ${r.topWalletPct}%${r.topWallet ? ` (${r.topWallet.slice(0, 4)}…${r.topWallet.slice(-4)})` : ""}`;
          return {
            ok: true,
            result: {
              summary: `$${r.symbol} (${r.mint}): price ${px !== undefined ? "$" + (px < 0.01 ? px.toPrecision(4) : px.toFixed(4)) + `, market cap ≈ $${Math.round(px * 1e9).toLocaleString("en-US")}` : "unknown"}, launched ${ageTxt} ago. ${r.holdersCollapsed} holders, ${topTxt}${r.top10Pct !== undefined ? `, top 10 wallets ${r.top10Pct}% combined` : ""}${r.poolPct !== undefined ? ` (bonding curve / liquidity pool accounts hold ${r.poolPct}% and are not counted as holders)` : ""}, liquidity $${r.liquidityUsd.toLocaleString("en-US")}. ${flags.length ? "Flags: " + flags.join(", ") + "." : "No red flags in the checks I ran."} Bundles (wallets buying together at launch) are not detected yet.`,
              risk: r,
              creatorRegistry: reg ? { wallets: reg.wallets.length, devSharePct: reg.devSharePct } : null,
            },
          };
        }
        case "list_new_tokens": {
          const list = app.market.recentLaunches(Math.min(20, Number(i.limit ?? 10))).map((l) => {
            const r = app.market.tokenRisk(l.mint)!;
            return { symbol: r.symbol, mint: r.mint, ageMinutes: r.ageMinutes, holders: r.holdersCollapsed, topWalletPct: r.topWalletPct, mintRevoked: r.mintRevoked };
          });
          return { ok: true, result: { summary: `Latest launches: ${list.map((x) => `$${x.symbol} (${x.holders} holders)`).join(", ")}.`, tokens: list } };
        }
        case "get_market_data": {
          const asset = normalizeSymbol(String(i.asset));
          const tf = (String(i.timeframe ?? "1h") as Timeframe);
          const c = app.market.candles(asset, tf, 300);
          const closes = c.map((x) => x.close);
          const last = closes.at(-1)!;
          const rsi14 = ind.rsi(closes, 14).at(-1)!;
          const ema50 = ind.ema(closes, 50).at(-1)!;
          const ema200 = ind.ema(closes, 200).at(-1)!;
          const chg = ((last - closes.at(-7)!) / closes.at(-7)!) * 100;
          return {
            ok: true,
            result: {
              summary: `${asset} ${last.toFixed(2)} USD on ${tf}: RSI(14) ${rsi14.toFixed(0)}, ${last > ema200 ? "above" : "below"} the 200-EMA (${ema200.toFixed(2)}), ${chg >= 0 ? "+" : ""}${chg.toFixed(1)}% over 6 bars.`,
              asset, timeframe: tf, last, rsi14, ema50, ema200,
            },
          };
        }
        case "propose_order": {
          const legs = (Array.isArray(i.legs) ? i.legs : []).map((l: Record<string, unknown>) => ({
            side: (String(l.side ?? "buy") === "sell" ? "sell" : "buy") as "buy" | "sell",
            asset: String(l.asset ?? ""),
            quoteAsset: normalizeSymbol(String(l.quote_asset ?? "USDC")),
            amount: Number(l.amount ?? 0),
            receiveExact: l.receive_exact !== undefined && l.receive_exact !== null ? Number(l.receive_exact) : undefined,
            maxSlippageBps: Number(l.max_slippage_bps ?? 50),
          }));
          if (!legs.length || legs.some((l) => !l.asset || !(l.amount > 0 || (l.receiveExact ?? 0) > 0))) {
            return { ok: false, validationError: true, result: { error: "Each leg needs a side, an asset, and either amount (to spend or sell) or receive_exact (to buy an exact quantity)" } };
          }
          const t = await app.desk.proposeOrder({ userId, legs });
          if (t.status === "rejected") return { ok: false, result: { error: t.rejection, ticketId: t.id }, card: { type: "order", ticket: t } };
          const lines = t.legs.map((l) =>
            l.receiveExact !== undefined
              ? `BUY exactly ${fmt(l.receiveExact)} ${l.asset} for ≈${fmt(l.amount)} ${l.quoteAsset} via ${l.venue}`
              : `${l.side.toUpperCase()} ${l.asset} with ${fmt(l.amount)} ${l.side === "buy" ? l.quoteAsset : l.asset} via ${l.venue} (≈${fmt(l.expectedOut)} ${l.side === "buy" ? l.asset : l.quoteAsset})`,
          );
          return {
            ok: true,
            result: { summary: `Ticket ready: ${lines.join("; ")}. Total ≈ $${t.totalUsd.toFixed(2)}.${t.warnings.length ? " Check: " + t.warnings.join("; ") + "." : ""} Nothing moves until you sign.`, ticketId: t.id, status: t.status },
            card: { type: "order", ticket: t },
          };
        }
        case "set_spread_alert": {
          if (i.off) { app.growth.spreadAlerts.delete(userId); return { ok: true, result: { summary: "Spread alerts are off." } }; }
          if (app.growth.planOf(userId).id === "free") return { ok: false, result: { error: "Spread alerts are a Pro perk. Plans are under ★ Plans in the sidebar." } };
          if (!this.telegramLinked?.(userId)) return { ok: false, result: { error: "Connect Telegram first (🔔 Telegram alerts in the sidebar), then ask again." } };
          const minPct = Math.min(20, Math.max(0.1, Number(i.min_pct ?? 1)));
          const sizeUsd = Math.min(10_000, Math.max(10, Number(i.size_usd ?? 100)));
          app.growth.spreadAlerts.set(userId, { minPct, sizeUsd, since: new Date().toISOString() });
          return { ok: true, result: { summary: `Done: I'll ping you on Telegram when an xStocks/Ondo gap passes ${minPct}% (executable quotes for $${sizeUsd}, after Outcry's fees), at most once per stock per hour.` } };
        }
        case "fund_agent": {
          if (!this.live) return { ok: false, result: { error: "Real-money wallets aren't set up on this server." } };
          const name = String(i.agent ?? "").trim().toUpperCase();
          const mine = app.agents.listForUser(userId).filter((x) => x.state !== "killed");
          const a = mine.find((x) => x.spec.name === name) ?? mine.find((x) => x.spec.name.includes(name));
          if (!a) return { ok: false, result: { error: `No agent named ${name}. Your agents: ${mine.map((x) => x.spec.name).join(", ") || "none"}` } };
          if (!a.real) return { ok: false, result: { error: `${a.spec.name} trades paper money. Use "Go real $" on it first; after that you can deposit and withdraw any time.` } };
          const direction = i.direction === "withdraw" ? "withdraw" : "deposit";
          try {
            const amountSol = i.usd ? Number((Number(i.usd) / app.market.priceUsd("SOL")).toFixed(6)) : undefined;
            const w = await this.live.pilot.prepareAgentFunding(userId, this.live.secured(userId), { agentId: a.id, agentName: a.spec.name, address: a.real.address, direction, amountSol, max: !!i.max, openPositions: app.agents.positionsOf(a.id).length });
            return {
              ok: true,
              result: { summary: `${direction === "deposit" ? "Deposit" : "Withdrawal"} ready: ${w.amount.toFixed(4)} SOL ${direction === "deposit" ? `into ${a.spec.name}` : `from ${a.spec.name} back to your real wallet`}. Confirm with your passkey within 60 seconds. The agent keeps running.` },
              card: { type: "live_withdraw", withdrawal: w as unknown as Record<string, unknown> },
            };
          } catch (e) {
            return { ok: false, result: { error: (e as Error).message } };
          }
        }
        case "propose_withdrawal": {
          if (!this.live) return { ok: false, result: { error: "Real-money wallets aren't set up on this server." } };
          const to = String(i.to ?? "").trim();
          // Safety: the destination must appear verbatim in what the user typed this turn. The model can
          // never invent, complete or "fix" an address.
          if (!to || !ctx.userText || !ctx.userText.includes(to)) {
            return { ok: false, validationError: true, result: { error: "For safety, withdrawals only go to an address the user pasted in this message. Ask them to paste the full destination address." } };
          }
          try {
            const w = await this.live.pilot.prepareWithdrawal(userId, this.live.secured(userId), { to, token: String(i.token ?? "SOL"), amount: i.amount !== undefined ? Number(i.amount) : undefined, max: !!i.max });
            return {
              ok: true,
              result: { summary: `Withdrawal ready: send ${w.amount} ${w.asset} to ${w.to}. Network fee about ${w.feeSol} SOL${w.createsAccountSol ? ` plus ${w.createsAccountSol} SOL for the receiver's token account` : ""}. Check the address, then sign with your passkey within 60 seconds. Withdrawals can't be reversed.` },
              card: { type: "live_withdraw", withdrawal: w as unknown as Record<string, unknown> },
            };
          } catch (e) {
            return { ok: false, result: { error: (e as Error).message } };
          }
        }
        case "open_add_funds": {
          if (!this.live) return { ok: false, result: { error: "Real-money wallets aren't set up on this server." } };
          const amt = Number(i.amount_usd);
          const has = !!this.live.pilot.status(userId, this.live.secured(userId)).wallet;
          return { ok: true, card: { type: "fund_wallet", ...(amt > 0 ? { amountUsd: Math.round(amt) } : {}) }, result: { summary: has ? "Here's how to add money to your real wallet: pay by card, Apple Pay or Google Pay, or send SOL from an exchange. The coins go straight to your own wallet." : "First you'll create your real wallet (one tap), then you can add money by card, Apple Pay or Google Pay, or send SOL from an exchange." } };
        }
        case "open_leverage_position": {
          const real = !!i.real;
          if (real && !perpAsset(i.asset) && this.stockPerps) {
            const side = String(i.side).toLowerCase() === "short" ? "short" : "long";
            const ticker = paperAsset(i.asset, this.isStock) ?? String(i.asset ?? "").trim().toUpperCase().replace(/^\$/, "").replace(/(X|ON)$/, "");
            const collateralUsd = Number(i.collateral_usd), leverage = Number(i.leverage ?? 2);
            if (!(collateralUsd > 0)) return { ok: false, validationError: true, result: { error: "How many dollars do you want to put in (the collateral)?" } };
            try {
              const sp = this.stockPerps.live;
              const o = await sp.quoteOpen(userId, this.stockPerps.secured(userId), { asset: ticker, side, collateralUsd, leverage, ...(i.take_profit ? { tp: Number(i.take_profit) } : {}), ...(i.stop_loss ? { sl: Number(i.stop_loss) } : {}) });
              const order = { ...o, needsAck: !app.users.get(userId).leverageAck, allowedLeverage: (await sp.market(o.asset)).maxLeverage };
              return { ok: true, result: { summary: `Real stock leverage ready on Phoenix: ${side.toUpperCase()} ${o.asset} ${leverage}x, position $${o.sizeUsd.toFixed(2)} with $${collateralUsd} of USDC, expected fill about $${o.entryPriceUsd?.toFixed(2)}, liquidation around $${o.liquidationPriceUsd?.toFixed(2)}. ${o.steps.length > 1 ? `It takes ${o.steps.length} quick steps (${o.steps.map((s) => s.label.toLowerCase()).join(", ")}). ` : ""}Sign with your passkey within 60 seconds.`, risks: `Moves are multiplied ${leverage}x: a ${(90 / leverage).toFixed(1)}% move against you can wipe out the $${collateralUsd}. Stock markets have trading hours: outside them prices can jump at the open.` }, card: { type: "perp_order", order: order as unknown as Record<string, unknown> } };
            } catch (e) {
              const fix = await this.usdcFix(userId, e);
              return { ok: false, result: { error: (e as Error).message }, ...(fix ? { card: fix } : {}) };
            }
          }
          const asset = real ? perpAsset(i.asset) : paperAsset(i.asset, this.isStock);
          if (!asset) {
            const stock = paperAsset(i.asset, this.isStock);
            return { ok: false, validationError: !stock, result: { error: stock ? `Real-money leverage on stocks isn't available yet. I can open ${stock} with leverage on paper money (up to ${STOCK_MAX_LEVERAGE}x), or real leverage on SOL, BTC or ETH (up to ${this.maxLeverage}x).` : "Leverage works on SOL, BTC, ETH (real or paper) and on stocks like NVDA or TSLA (paper)." } };
          }
          const side = String(i.side).toLowerCase() === "short" ? "short" : String(i.side).toLowerCase() === "long" ? "long" : undefined;
          if (!side) return { ok: false, validationError: true, result: { error: "Long (betting it goes up) or short (betting it goes down)?" } };
          const collateralUsd = Number(i.collateral_usd), leverage = Number(i.leverage ?? 2);
          const tp = i.take_profit !== undefined && i.take_profit !== null ? Number(i.take_profit) : undefined;
          const sl = i.stop_loss !== undefined && i.stop_loss !== null ? Number(i.stop_loss) : undefined;
          if (!(collateralUsd > 0)) return { ok: false, validationError: true, result: { error: "How many dollars do you want to put in (the collateral)?" } };
          const req = { asset: asset as "SOL", side: side as PerpSide, collateralUsd, leverage, ...(tp ? { tp } : {}), ...(sl ? { sl } : {}) };
          const maxHere = perpAsset(asset) ? this.maxLeverage : Math.min(STOCK_MAX_LEVERAGE, this.maxLeverage);
          const risk = `Moves are multiplied ${leverage}x: a ${(100 / leverage).toFixed(1)}% move against you wipes out the $${collateralUsd} (liquidation). Fees: 0.06% of the position to open and to close, plus an hourly borrow fee.`;
          if (real) {
            if (!this.perps) return { ok: false, result: { error: "Real-money leverage isn't switched on on this server yet. I can open it with paper money instead." } };
            try {
              const o = { ...(await this.perps.live.quoteOpen(userId, this.perps.secured(userId), req)), needsAck: !app.users.get(userId).leverageAck, allowedLeverage: this.maxLeverage };
              return { ok: true, result: { summary: `Real leverage order ready: ${side.toUpperCase()} ${asset} ${o.leverage.toFixed(1)}x, position $${o.sizeUsd.toFixed(2)} with $${collateralUsd} of collateral paid in ${o.payAsset}, entry about $${o.entryPriceUsd?.toFixed(2)}, liquidation at $${o.liquidationPriceUsd?.toFixed(2)}. Sign with your passkey within 40 seconds.`, risks: risk }, card: { type: "perp_order", order: o as unknown as Record<string, unknown> } };
            } catch (e) {
              const fund = this.short(e);
              return { ok: false, result: { error: (e as Error).message }, ...(fund ? { card: fund } : {}) };
            }
          }
          if (!this.paperPerps) return { ok: false, result: { error: "Leverage isn't available here." } };
          let price: number;
          try {
            price = app.market.priceUsd(asset);
            checkOrder(req, maxHere, price);
          } catch (e) {
            return { ok: false, validationError: true, result: { error: (e as Error).message } };
          }
          const sizeUsd = collateralUsd * leverage;
          const draft = { ...req, priceUsd: price, sizeUsd, feeUsd: sizeUsd * OPEN_FEE, liquidationPriceUsd: liquidationPrice(side as PerpSide, price, collateralUsd, sizeUsd), maxLeverage: maxHere, stock: !perpAsset(asset) };
          return { ok: true, result: { summary: `Paper leverage ticket: ${side.toUpperCase()} ${asset} ${leverage}x, $${collateralUsd} in, position $${sizeUsd.toFixed(2)}, entry about $${price.toFixed(2)}, liquidation about $${draft.liquidationPriceUsd.toFixed(2)}. Tap Open on the card.`, risks: risk }, card: { type: "paper_perp", draft } };
        }
        case "close_leverage_position": {
          const asset = i.asset ? (i.real ? perpAsset(i.asset) : paperAsset(i.asset, this.isStock)) : undefined;
          const side = i.side === "long" || i.side === "short" ? (i.side as PerpSide) : undefined;
          const pct = Math.min(100, Math.max(1, Number(i.pct ?? 100)));
          if (i.real && this.stockPerps && ((i.asset && !perpAsset(i.asset)) || (!i.asset && !(await this.perps?.live.positions(userId).catch(() => []))?.length))) {
            try {
              const o = await this.stockPerps.live.quoteClose(userId, this.stockPerps.secured(userId), { asset: i.asset ? paperAsset(i.asset, this.isStock) ?? String(i.asset).toUpperCase() : undefined, side, pct });
              return { ok: true, result: { summary: `Close ready: ${o.pct}% of your ${o.asset} ${o.side}, PnL after fees about ${(o.pnlUsd ?? 0) >= 0 ? "+" : "−"}$${Math.abs(o.pnlUsd ?? 0).toFixed(2)}, then about $${(o.receiveUsd ?? 0).toFixed(2)} USDC goes back to your wallet. Sign with your passkey.` }, card: { type: "perp_order", order: o as unknown as Record<string, unknown> } };
            } catch (e) {
              return { ok: false, result: { error: (e as Error).message } };
            }
          }
          if (i.real) {
            if (!this.perps) return { ok: false, result: { error: "Real-money leverage isn't switched on on this server." } };
            try {
              const o = await this.perps.live.quoteClose(userId, this.perps.secured(userId), { asset: asset as "SOL" | undefined, side, pct });
              return { ok: true, result: { summary: `Close ready: ${o.pct}% of your ${o.asset} ${o.side}, PnL after fees about ${(o.pnlUsd ?? 0) >= 0 ? "+" : "−"}$${Math.abs(o.pnlUsd ?? 0).toFixed(2)}, about $${(o.receiveUsd ?? 0).toFixed(2)} USDC back. Sign with your passkey within 40 seconds.` }, card: { type: "perp_order", order: o as unknown as Record<string, unknown> } };
            } catch (e) {
              return { ok: false, result: { error: (e as Error).message } };
            }
          }
          const open = (this.paperPerps?.view(userId) ?? []).filter((p) => (!asset || p.asset === asset) && (!side || p.side === side));
          if (!open.length) return { ok: false, result: { error: "No open paper leverage position matches that." } };
          if (open.length > 1) return { ok: false, validationError: true, result: { error: `Which one? Open: ${open.map((p) => `${p.asset} ${p.side} ${p.leverage}x`).join(", ")}` } };
          const p = open[0]!;
          return { ok: true, result: { summary: `Close ${pct}% of paper ${p.asset} ${p.side} ${p.leverage}x: PnL now ${p.pnlUsd >= 0 ? "+" : "−"}$${Math.abs(p.pnlUsd).toFixed(2)} after fees. Tap Close on the card.` }, card: { type: "paper_perp_close", position: p as unknown as Record<string, unknown>, pct } };
        }
        case "get_leverage_positions": {
          const real = !!i.real;
          const line = (p: { asset: string; side: string; leverage: number; sizeUsd: number; entryPriceUsd: number; markPriceUsd: number; liquidationPriceUsd: number; pnlUsd: number }) => `${p.asset} ${p.side} ${p.leverage.toFixed(1)}x, $${p.sizeUsd.toFixed(2)} position, entry $${p.entryPriceUsd.toFixed(2)}, now $${p.markPriceUsd.toFixed(2)}, liquidation $${p.liquidationPriceUsd.toFixed(2)}, PnL ${p.pnlUsd >= 0 ? "+" : "−"}$${Math.abs(p.pnlUsd).toFixed(2)}`;
          let list: Parameters<typeof line>[0][] = [];
          if (real) {
            if (!this.perps) return { ok: false, result: { error: "Real-money leverage isn't switched on on this server." } };
            try { list = await this.perps.live.positions(userId); } catch (e) { return { ok: false, result: { error: (e as Error).message } }; }
            if (this.stockPerps) list = [...list, ...(await this.stockPerps.live.positions(userId).catch(() => []))];
          } else list = this.paperPerps?.view(userId) ?? [];
          return { ok: true, card: { type: "perp_positions", real }, result: { summary: list.length ? list.map(line).join("\n") : `No open ${real ? "real" : "paper"} leverage positions.` } };
        }
        case "list_early_rounds": {
          if (!this.earlyRounds) return { ok: false, result: { error: "Early rounds aren't switched on on this server." } };
          const rs = await this.earlyRounds.list();
          const k = (v: number | null) => (v === null ? "?" : `$${Math.round(v).toLocaleString("en-US")}`);
          return { ok: true, card: { type: "early_rounds" }, result: { summary: rs.length ? rs.map((r) => `${r.name} (${r.source}): ${k(r.committedUsd)} committed of ${k(r.goalUsd)} goal${r.backers ? `, ${r.backers} backers` : ""}${r.endsAt ? `, closes ${r.endsAt}` : ""}. ${r.url}`).join("\n") : "No raises are open right now.", risks: "New crypto projects, not company shares; many launchpad tokens end below their sale price; users join on the launchpad's page." } };
        }
        case "list_private_markets": {
          if (!this.privateMarkets) return { ok: false, result: { error: "Pre-IPO markets aren't switched on on this server." } };
          const list = await this.privateMarkets.list();
          if (!list.length) return { ok: true, result: { summary: "No verified pre-IPO tokens are available right now." } };
          const line = (m: (typeof list)[number]) => `${m.company.name}${m.company.kind === "listed" ? ` (listed ${m.company.listed?.date} on ${m.company.listed?.venue} as ${m.company.listed?.ticker}; tokenized public share)` : " (pre-IPO token)"}: ${m.priceUsd !== null ? `$${m.priceUsd.toFixed(2)}` : "price n/a"}${m.change24hPct !== null ? `, ${m.change24hPct >= 0 ? "+" : ""}${m.change24hPct.toFixed(1)}% 24h` : ""}${m.liquidityUsd !== null ? `, liquidity $${Math.round(m.liquidityUsd).toLocaleString("en-US")}` : ""} [token ${m.symbol}, mint ${m.mint}]`;
          return { ok: true, card: { type: "private_markets" }, result: { summary: list.map(line).join("\n"), how_to_buy: "propose_real_order with the company name as token, e.g. token \"OpenAI\". The first buy needs the user to accept the risks in the Pre-IPO screen.", risks: "These are tracking tokens, not company shares; the companies don't endorse them; liquidity is thin; not for US persons." } };
        }
        case "get_real_wallet": {
          if (!this.live) return { ok: false, result: { error: "Real-money wallets aren't set up on this server." } };
          const p = await this.live.pilot.portfolio(userId).catch((e: Error) => ({ error: e.message }));
          if (!p) return { ok: true, result: { summary: "No real wallet yet: create one under Real wallet in the sidebar." } };
          if ("error" in p) return { ok: false, result: { error: String(p.error) } };
          const toks = p.tokens.map((t) => `${t.symbol} ${t.amount}${t.usd !== null ? ` ($${t.usd.toFixed(2)})` : ""} [mint ${t.mint}]`).join(", ") || "no tokens";
          return { ok: true, result: { summary: `Real wallet ${p.address}: ${p.sol.toFixed(4)} SOL ($${p.solUsd.toFixed(2)}), tokens: ${toks}. Total ≈ $${p.totalUsd.toFixed(2)}.` } };
        }
        case "scan_stock_spreads": {
          if (!this.spreads) return { ok: false, result: { error: "The spread scanner needs live trading (Jupiter key) on this server." } };
          const size = Math.min(1_000, Math.max(10, Number(i.size_usd ?? 100)));
          const r = await this.spreads.scan(size);
          const lines = r.rows.map((x) => `${x.ticker}: ${x.cheap} cheaper by ${x.discountPct.toFixed(2)}% (buy $${x.buyCheapPx.toFixed(2)} vs sell ${x.rich} $${x.sellRichPx.toFixed(2)}); swap edge after Outcry fees ${x.swapEdgePct >= 0 ? "+" : ""}${x.swapEdgePct.toFixed(2)}%`);
          return { ok: true, result: { summary: `Executable quotes for $${size} at ${r.at} (Outcry fee ${r.outcryFeeBps / 100}% per leg). ${lines.length ? lines.join("; ") : "No pair could be quoted."}${r.errors.length ? ` Not quotable: ${r.errors.join("; ")}` : ""}`, scan: r } };
        }
        case "propose_real_order": {
          if (!this.live) return { ok: false, result: { error: "Real-money trading isn't set up on this server. I can place it as a paper order instead." } };
          const side = String(i.side) === "sell" ? "sell" : "buy";
          let token = String(i.token ?? "").trim();
          // A pre-IPO company named in the message ("buy $20 of Neuralink") wins over a guessed token.
          const named = this.privateMarkets?.findInText(ctx.userText ?? "");
          if (named && (!token || !this.privateMarkets!.mintFor(token))) token = named;
          if (!token) return { ok: false, validationError: true, result: { error: "Which token? Give a mint address, USDC, or a stock ticker like MSFT." } };
          try {
            const payWith = i.pay_with === "USDC" || i.pay_with === "SOL" ? (i.pay_with as "SOL" | "USDC") : undefined;
            const q = await this.live.pilot.quote(userId, this.live.secured(userId), { side, token, usd: i.usd !== undefined ? Number(i.usd) : undefined, pct: i.pct !== undefined ? Number(i.pct) : undefined, payWith });
            return {
              ok: true,
              result: { summary: `Real order ready: ${side.toUpperCase()} ${q.symbol}, pay ${fmt(q.payAmount)} ${q.payAsset}, receive about ${fmt(q.receiveAmount)} ${q.receiveAsset} (≈$${q.usd.toFixed(2)}). This is real money: sign with your passkey within 40 seconds, or get a new quote.`, quoteId: q.id },
              card: { type: "live_order", quote: q as unknown as Record<string, unknown> },
            };
          } catch (e) {
            const fund = this.short(e);
            return { ok: false, result: { error: fund ? `${(e as Error).message}. Tap Add money below: card or Apple Pay is the fastest (about 2 minutes).` : (e as Error).message }, ...(fund ? { card: fund } : {}) };
          }
        }
        case "propose_launch": {
          const t = app.launches.propose(userId, { name: i.name, ticker: i.ticker, description: i.description ?? "", wallets: Number(i.wallets), solPerWallet: Number(i.sol_per_wallet ?? i.solPerWallet) });
          const share = estimateDevShare(t.totalSol).pct;
          if (t.status === "rejected") return { ok: false, validationError: !t.totalSol, result: { error: t.rejection }, card: { type: "launch", ticket: t, devSharePct: share } };
          return {
            ok: true,
            result: { summary: `Launch ticket for $${t.request.ticker}: ${t.request.wallets} launch wallets × ${t.request.solPerWallet} SOL = ${t.totalSol.toFixed(2)} SOL dev buy, about ${share.toFixed(1)}% of supply, disclosed as creator wallets on the token page. Add an image, a description and your X / Telegram / website links on the card, adjust it, then sign (paper) or press Launch for real.`, ticketId: t.id },
            card: { type: "launch", ticket: t, devSharePct: share },
          };
        }
        case "propose_agent": {
          const spec: Record<string, unknown> = { ...i, mode: "paper" };
          if (spec.kind === "sniper") spec.universe = { venue: "pumpfun", ...(spec.universe as object) };
          const res = app.agents.propose(userId, spec);
          const bt = res.backtest ? summarizeReport(res.backtest, res.agent.lastBacktest!.summary) : undefined;
          return {
            ok: true,
            result: { summary: `${res.agent.spec.name} is assembled${res.agent.spec.leverage ? ` to ${res.agent.spec.leverage.side} ${res.agent.spec.program?.asset} with ${res.agent.spec.leverage.x}x leverage (paper money)` : ""}. ${res.agent.lastBacktest?.summary ?? ""}${res.agent.spec.leverage ? ` That backtest is without leverage: at ${res.agent.spec.leverage.x}x gains and losses are about ${res.agent.spec.leverage.x} times bigger, and a ${(100 / res.agent.spec.leverage.x).toFixed(1)}% move against a position liquidates it.` : ""} Tune it below, then deploy in paper mode first.`, agentId: res.agent.id },
            card: { type: "agent", agent: res.agent, blueprint: blueprint(res.agent), backtest: bt, replay: res.replay },
          };
        }
        case "update_agent": {
          const a = this.findAgent(userId, String(i.agent ?? ""));
          if (!a) return { ok: false, result: { error: "No matching agent to update. Name it, or use propose_agent to build a new one." } };
          const { agent: _n, ...patch } = i as Record<string, unknown>;
          if (patch.universe && a.spec.kind === "sniper") patch.universe = { venue: "pumpfun", ...(patch.universe as object) };
          const res = app.agents.revise(userId, a.id, patch as never);
          const bt = res.backtest ? summarizeReport(res.backtest, res.agent.lastBacktest!.summary) : undefined;
          return {
            ok: true,
            result: { summary: `${res.agent.spec.name} updated to v${res.agent.version} (${res.agent.state}). ${res.agent.lastBacktest?.summary ?? ""}`, agentId: res.agent.id },
            card: { type: "agent", agent: res.agent, blueprint: blueprint(res.agent), backtest: bt, replay: res.replay },
          };
        }
        case "search_strategies": {
          const tfs = Array.isArray(i.timeframes) ? (i.timeframes as string[]).filter((x) => ["1h", "4h", "1d"].includes(x)) : undefined;
          const res = await app.lab.search(userId, { asset: String(i.asset ?? ""), days: Number(i.lookback_days ?? 0) || undefined, timeframes: tfs as never, sizeUsd: Number(i.size_usd ?? 0) || undefined });
          if (!res.ok) return { ok: false, result: { error: res.error } };
          const pct = (n: number) => `${n >= 0 ? "+" : ""}${n.toFixed(1)}%`;
          const lines = res.ranking.slice(0, 8).map((r) => `${r.rank}. ${r.name}: ${pct(r.fullPct)} full, ${pct(r.outOfSamplePct)} out-of-sample, ${r.trades} trades, ${r.winRatePct.toFixed(0)}% win, max DD ${r.maxDrawdownPct.toFixed(1)}%`);
          const cards: Card[] = [{ type: "strategy_search", asset: res.asset, tested: res.tested, real: res.real, sources: res.sources, buyHoldPct: res.buyHoldPct, ranking: res.ranking }];
          for (const s of res.top.slice(0, 2)) {
            const { report, ...rest } = s;
            cards.push({ type: "strategy", strategy: rest, report: summarizeReport(report, rest.summary) });
          }
          return {
            ok: true,
            result: {
              summary: `Tested ${res.tested} strategies on ${res.asset} (${res.real ? "REAL prices: " + res.sources.join(", ") : "SIMULATED prices, not real history"}). Buy-and-hold over the window: ${pct(res.buyHoldPct)}. Ranked on the first 70% of the window; out-of-sample = last 30%.\n${lines.join("\n")}`,
              topStrategyIds: res.top.map((t) => t.id),
            },
            cards,
          };
        }
        case "compile_strategy": {
          const days = Number(i.lookback_days ?? i.days ?? 0) || undefined;
          const res = await app.lab.compileAndTest(userId, i.program ?? i, undefined, { days });
          if (!res.ok) return { ok: false, validationError: true, result: { error: res.error } };
          const { report, ...rest } = res.strategy;
          return {
            ok: true,
            result: { summary: `${rest.description}\n\n${rest.summary}${report.warnings.length ? "\n\nFlags: " + report.warnings.join("; ") + "." : ""}`, strategyId: rest.id },
            card: { type: "strategy", strategy: rest, report: summarizeReport(report, rest.summary) },
          };
        }
        case "control_agent": {
          const a = this.findAgent(userId, String(i.agent ?? ""));
          if (!a) return { ok: false, result: { error: "No matching agent. Name it, e.g. “pause sniper”." } };
          const action = String(i.action) as "pause" | "resume" | "kill";
          app.agents.control(userId, a.id, action);
          return { ok: true, result: { summary: action === "kill" ? `${a.spec.name} is off the floor. Open positions stay in your wallet; unspent funds went back to your main wallet.` : `${a.spec.name} is ${a.state}.` }, card: { type: "agent_control", agent: a } };
        }
        case "explain_agent": {
          const a = this.findAgent(userId, String(i.agent ?? ""));
          if (!a) return { ok: false, result: { error: "No matching agent" } };
          const hiddenStrategy = app.marketplace.isCopy(a.id);
          const log = app.agents.explain(a.id, 8).map((e) => {
            const d = { at: e.at, action: e.action.replace("agent.decision.", ""), ...(e.data as Record<string, unknown>) } as Record<string, unknown>;
            // Marketplace copy: the creator's filters stay private.
            if (hiddenStrategy && d.action === "skip") d.reason = "didn't match the strategy";
            if (hiddenStrategy) { delete d.holders; delete d.topWalletPct; delete d.top10Pct; }
            return d;
          });
          const line = (e: Record<string, unknown>) => {
            const t = String(e.at).slice(11, 19);
            if (e.action === "entry") return `${t} entry signal on ${e.symbol ?? e.asset}${e.holders ? ` (${e.holders} holders, top wallet ${e.topWalletPct}%)` : e.close ? ` at ${Number(e.close).toFixed(2)}` : ""}`;
            if (e.action === "exit") return `${t} sold ${e.symbol}: ${e.reason}`;
            return `${t} skipped ${e.symbol}: ${e.reason}`;
          };
          const b = app.agents.budget(a);
          const budgetLine = `Wallet: $${b.cashUsd.toFixed(2)} free cash, $${b.inPositionsUsd.toFixed(2)} in open positions (budget $${b.budgetUsd}; sale proceeds are reinvested, no daily cap). ${b.buysToday.length} buy${b.buysToday.length === 1 ? "" : "s"} today${b.buysToday.length ? `: ${b.buysToday.map((x) => `${new Date(x.t).toISOString().slice(11, 16)} UTC $${x.symbol} $${x.usd.toFixed(2)}`).join(", ")}` : ""}.${b.outOfCash ? " No free cash: it buys again when a position is sold." : ""}`;
          return { ok: true, result: { summary: `${budgetLine}\n${log.length ? `${a.spec.name}'s last decisions, from the audit log:\n${log.map(line).join("\n")}` : `${a.spec.name} hasn't made any decisions yet.`}`, decisions: log, budget: b } };
        }
        default:
          return { ok: false, validationError: true, result: { error: `Unknown tool ${name}` } };
      }
    } catch (e) {
      const msg = (e as Error).message;
      const isValidation = (e as { name?: string }).name === "ZodError";
      return { ok: false, validationError: isValidation, result: { error: isValidation ? "Invalid input: " + msg.slice(0, 400) : msg } };
    }
  }

  private findAgent(userId: string, q: string) {
    const list = this.app.agents.listForUser(userId).filter((a) => a.state !== "killed");
    const s = q.toLowerCase().trim();
    if (!s || s === "last" || s === "it") return list.at(-1);
    return list.find((a) => a.id === q || a.spec.name.toLowerCase() === s || a.spec.name.toLowerCase().includes(s) || s.includes(a.spec.name.toLowerCase()));
  }
}

const fmt = (n: number) => (Math.abs(n) >= 100 ? n.toFixed(2) : Math.abs(n) >= 1 ? n.toFixed(4) : n.toPrecision(4));
