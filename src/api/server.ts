/**
 * HTTP + WebSocket server for Outcry.
 *
 * Routes live in handlers.ts (shared with the in-browser build). This file
 * only adapts them to Fastify, serves the web app, and streams events.
 *
 * Auth: a bearer token per session. Guests can secure their account with a
 * passkey (auth.ts); once secured, every ticket needs a passkey assertion.
 * State is saved to Postgres (DATABASE_URL) or a file (OUTCRY_STATE_FILE).
 */
import { Buyback, buybackFromEnv } from "../live/buyback.js";
import { BUYBACK_SHARE } from "../live/growth.js";
import { USDC_MINT, agentLeverageFromEnv, perpsFeeFromEnv, phoenixBuilderFromEnv } from "../live/fees.js";
import { guardModeFromEnv } from "../wallet/txguard.js";
import { configureJupiter, jupGet, jupiterStatus } from "../data/jupiter-http.js";
import { RealHistory } from "../data/history.js";
import { LiveFeeds } from "../data/live.js";
import { PumpPortalFeed } from "../data/pumpfeed.js";
import { TokenLookup } from "../data/lookup.js";
import { turnkeyFromEnv } from "../wallet/turnkey.js";
import { onrampsFromEnv } from "../live/onramp.js";
import { PrivateMarkets, type JupToken } from "../live/private.js";
import { EarlyRounds } from "../live/early.js";
import { LivePerps, jupiterPerpsApi, maxLeverageFromEnv } from "../live/perps.js";
import { LiveStockPerps, stockModeFromEnv } from "../live/stockperps.js";
import { riseVenue } from "../live/phoenix.js";
import { LivePilot, pilotConfigFromEnv, type TokenInfo } from "../live/pilot.js";
import { JupiterSwap, SolanaRpc } from "../live/chain.js";
import { SpreadScanner, type StockPair } from "../live/spreads.js";
import { ALERT_WORTHY, TelegramAlerts } from "../live/telegram.js";
import { SpreadAlerts } from "../live/alerts.js";
import { RealLauncher } from "../live/launch.js";

/** Symbol, decimals and USD price for mints, from Jupiter's free token search. */
async function jupiterTokenInfo(mints: string[]): Promise<Record<string, TokenInfo>> {
  const out: Record<string, TokenInfo> = {};
  for (let i = 0; i < mints.length; i += 100) {
    const r = await jupGet((u, init) => fetch(u, { ...init, signal: AbortSignal.timeout(8_000) }), `https://lite-api.jup.ag/tokens/v2/search?query=${mints.slice(i, i + 100).join(",")}`, { priority: true });
    if (!r.ok) continue;
    for (const t of (await r.json()) as { id: string; symbol?: string; name?: string; decimals?: number; usdPrice?: number; icon?: string }[]) {
      out[t.id] = { symbol: t.symbol ?? t.id.slice(0, 4), name: t.name, decimals: t.decimals, usdPrice: t.usdPrice, icon: /^https:\/\//.test(t.icon ?? "") ? t.icon : undefined };
    }
  }
  return out;
}
import { JupiterHolderPoller } from "../data/jupholders.js";
import { StockCatalog } from "../data/stocks.js";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { AccessGate } from "./gate.js";
import fastifyWebsocket from "@fastify/websocket";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createOutcry, type Outcry } from "../app.js";
import { ModelRouter } from "../llm/router.js";
import { Orchestrator } from "../orchestrator/orchestrator.js";
import { createHandlers, startLoops } from "./handlers.js";
import { AuthService, type RequestMeta } from "./auth.js";
import { Persistence } from "./persistence.js";
import { storeFromEnv, type StateStore } from "../core/persist.js";

export interface ServerOptions {
  app?: Outcry;
  router?: ModelRouter;
  tickMs?: number;
  simLaunchEveryMs?: number;
  logger?: boolean;
  /** Explicit store (tests). Default: from DATABASE_URL / OUTCRY_STATE_FILE. */
  store?: StateStore | null;
  /** Invite-only gate; null = open even when OUTCRY_ACCESS_* is set (tests). */
  gate?: import("./gate.js").AccessGate | null;
}

export async function buildServer(opts: ServerOptions = {}) {
  // One shared Jupiter request budget for the whole server (tests build with their own app and skip it).
  if (!opts.app && !process.env.VITEST) configureJupiter({ apiKey: process.env.JUPITER_API_KEY, rpm: Number(process.env.JUPITER_RPM ?? 40) });
  const history = process.env.OUTCRY_REAL_HISTORY === "0" ? undefined : new RealHistory({ twelveDataKey: process.env.TWELVEDATA_API_KEY });
  const app = opts.app ?? createOutcry({
    mode: (process.env.OUTCRY_MODE as "paper" | "live") ?? "paper",
    history,
    // With real prices on, paper fills of live memecoins wait for the next price (as a real transaction would).
    paperFillDelayMs: process.env.OUTCRY_LIVE_PRICES === "1" ? Number(process.env.OUTCRY_PAPER_FILL_DELAY_MS ?? 7_000) : 0,
  });

  // "Paper money, real market": real prices/candles and the live pump.fun launch stream.
  const live = !opts.app && process.env.OUTCRY_LIVE_PRICES === "1" ? new LiveFeeds({ history, twelveDataKey: process.env.TWELVEDATA_API_KEY }).start() : undefined;
  if (live) app.market.setLive(live);
  const holds = (mint: string) => {
    const sym = app.market.tokenRisk(mint)?.symbol;
    if (!sym) return false;
    if (app.users.anyHolds(sym)) return true;
    for (const a of app.agents.agents.values()) if (app.agents.positionsOf(a.id).some((p) => p.symbol === sym)) return true;
    return false;
  };
  const pump = !opts.app && process.env.OUTCRY_PUMP_FEED === "pumpportal" ? new PumpPortalFeed(app.market, { isHeld: holds, apiKey: process.env.PUMPPORTAL_API_KEY }).start() : undefined;
  const router = opts.router ?? ModelRouter.fromEnv();
  const orch = new Orchestrator(app, router);
  const rpcUrl = process.env.SOLANA_RPC_URL ?? (process.env.HELIUS_API_KEY ? `https://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}` : undefined);
  // Holder counts for young launches (free trade data ended in May 2026).
  const heldMints = () => {
    const syms = app.users.heldSymbols();
    for (const a of app.agents.agents.values()) for (const p of app.agents.positionsOf(a.id)) syms.add(p.symbol);
    const out: string[] = [];
    for (const s of syms) {
      const r = app.market.tokenRisk(s);
      if (r && (r.flags.includes("live") || r.flags.includes("looked-up"))) out.push(r.mint);
    }
    return out;
  };
  const holderPoll = pump ? new JupiterHolderPoller(app.market, pump, { heldMints }).start() : undefined;
  // Tokenized stocks: real Solana tokens (xStocks / Ondo) with on-chain prices.
  const stocks = live ? new StockCatalog(app.market, { twelveDataKey: process.env.TWELVEDATA_API_KEY }).start() : undefined;
  if (stocks) orch.tools.stocks = stocks;
  const lookup = live || pump ? new TokenLookup(app.market, { follow: (m) => pump?.follow(m), rpcUrl }) : undefined;
  if (lookup) {
    orch.tools.lookup = lookup;
    // Snipers confirm holder concentration on-chain before each buy.
    if (pump) app.agents.verifyHolders = (mint) => lookup.holders(mint);
  }
  // Solana RPC status for /api/health (shows whether the Helius key works).
  const rpcStatus: { provider: string; ok?: boolean; slot?: number; latencyMs?: number; error?: string; checkedAt?: string } = {
    provider: process.env.SOLANA_RPC_URL ? "custom" : process.env.HELIUS_API_KEY ? "helius" : "public (rate-limited)",
  };
  const checkRpc = async () => {
    const t0 = Date.now();
    try {
      const r = await fetch(rpcUrl ?? "https://api.mainnet-beta.solana.com", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot" }), signal: AbortSignal.timeout(6_000) });
      const j = (await r.json()) as { result?: number; error?: { message: string } };
      Object.assign(rpcStatus, { ok: typeof j.result === "number", slot: j.result, latencyMs: Date.now() - t0, error: j.error?.message ?? (r.ok ? undefined : `HTTP ${r.status}`), checkedAt: new Date().toISOString() });
    } catch (e) {
      Object.assign(rpcStatus, { ok: false, error: (e as Error).message, checkedAt: new Date().toISOString() });
    }
  };
  if (live || pump) {
    void checkRpc();
    setInterval(() => void checkRpc(), 5 * 60_000).unref();
  }
  // Telegram alerts (optional): a bot DMs users about real trades, withdrawals and their agents.
  const telegram = !opts.app && process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_BOT_USERNAME
    ? new TelegramAlerts({ token: process.env.TELEGRAM_BOT_TOKEN.trim(), username: process.env.TELEGRAM_BOT_USERNAME.trim().replace(/^@/, "") }).start()
    : undefined;
  if (telegram) {
    app.bus.subscribe((e) => {
      const ev = e as { type: string; userId?: string; agentId?: string; message?: string };
      if (ev.type !== "agent.activity" || !ev.userId || !ev.message || !ALERT_WORTHY.test(ev.message)) return;
      const name = ev.agentId ? app.agents.get(ev.agentId)?.spec.name : undefined;
      void telegram.notify(ev.userId, `🤖 ${name && !ev.message.includes(name) ? `${name}: ` : ""}${ev.message}`);
    });
  }
  let spreadAlerts: SpreadAlerts | undefined;
  // Private markets: pre-IPO (PreStocks) and freshly listed tokenized shares, verified on Jupiter.
  const privateMarkets = new PrivateMarkets(async (query) => {
    const r = await jupGet((u, init) => fetch(u, { ...init, signal: AbortSignal.timeout(10_000) }), `https://lite-api.jup.ag/tokens/v2/search?query=${encodeURIComponent(query)}`);
    if (!r.ok) throw new Error(`Jupiter token search ${r.status}`);
    return (await r.json()) as JupToken[];
  });
  // Early rounds: live MetaDAO raises (read-only) plus admin-added ones.
  const earlyRounds = new EarlyRounds(async () => {
    const r = await fetch("https://market-api.metadao.fi/api/launches/live", { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`MetaDAO ${r.status}`);
    return r.json();
  }, () => [...app.growth.earlyRounds.values()]);
  orch.tools.earlyRounds = earlyRounds;

  // IPO watch: tell watchers and anyone who traded the company's tokens.
  privateMarkets.onEvent = (e) => {
    const list = app.growth.ipoEvents.get(e.companyId) ?? [];
    app.growth.ipoEvents.set(e.companyId, [e, ...list].slice(0, 10));
    const mints = new Set(privateMarkets.mintsOf(e.companyId));
    const holders = new Set<string>();
    if (livePilot) for (const [uid, trades] of livePilot.trades) if (trades.some((t) => mints.has(t.mint))) holders.add(uid);
    for (const uid of app.users.ids()) {
      const u = app.users.get(uid);
      if (!holders.has(uid) && !u.ipoWatch?.includes(e.companyId)) continue;
      app.bus.publish({ type: "agent.activity", userId: uid, agentId: "", message: `IPO watch · ${e.text}` });
      void telegram?.notify(uid, `📈 IPO watch · ${e.text}`);
    }
    app.audit.append("system", "ipo.event", { companyId: e.companyId, kind: e.kind, text: e.text });
  };
  if (process.env.JUPITER_API_KEY) {
    // First refresh after the saved copy is loaded (persistence restores within seconds).
    setTimeout(() => void privateMarkets.refresh(true).catch(() => undefined), 20_000).unref();
    setInterval(() => void privateMarkets.refresh().catch(() => undefined), 30 * 60_000).unref();
    // A refresh that hit Jupiter's limit comes back sooner.
    setInterval(() => { if (privateMarkets.status().lastError) void privateMarkets.refresh(true).catch(() => undefined); }, 5 * 60_000).unref();
  }

  // Real-money pilot: Turnkey wallets + Jupiter swaps (only when the keys are set).
  const turnkey = turnkeyFromEnv(process.env);
  const pilotCfg = pilotConfigFromEnv(process.env);
  const livePilot = turnkey && process.env.JUPITER_API_KEY
    ? new LivePilot(pilotCfg, {
        users: app.users,
        wallets: turnkey,
        jupiter: new JupiterSwap({
          apiKey: process.env.JUPITER_API_KEY,
          // Outcry's fee on real trades: Jupiter referral (50-255 bps; Jupiter keeps 20% of it).
          referralAccount: process.env.JUPITER_REFERRAL_ACCOUNT?.trim() || undefined,
          referralFeeBps: Math.min(255, Math.max(50, Number(process.env.JUPITER_REFERRAL_FEE_BPS ?? 50))),
        }),
        resolveMint: (sym) => {
          const pm = privateMarkets.mintFor(sym);
          if (pm) return pm;
          const a = app.market.asset(sym);
          return a?.chain === "solana" ? a.address : undefined;
        },
        assetNote: (mint) => privateMarkets.noteFor(mint),
        buyBlock: (uid, mint) => (privateMarkets.byMint(mint) && !app.users.get(uid).privateMarketsAck ? "Before your first pre-IPO trade, open Pre-IPO in the sidebar and confirm you understand the risks." : undefined),
        rpc: new SolanaRpc(rpcUrl ?? "https://api.mainnet-beta.solana.com"),
        audit: app.audit,
        solUsd: () => { try { return app.market.priceUsd("SOL"); } catch { return 0; } },
        tokenInfo: jupiterTokenInfo,
        growth: app.growth,
        isStockMint: (mint) => app.market.listStocks().some((s) => app.market.asset(s.symbol)?.address === mint),
        notify: (uid, text) => void telegram?.notify(uid, text),
        onAgentFunding: (uid, agentId, deltaSol) => {
          try { app.agents.adjustRealFunding(uid, agentId, deltaSol); } catch { /* agent deleted */ }
        },
      })
    : undefined;
  const launcher = turnkey
    ? new RealLauncher({
        wallets: turnkey,
        rpc: new SolanaRpc(rpcUrl ?? "https://api.mainnet-beta.solana.com"),
        registry: app.registry,
        audit: app.audit,
        creatorBadge: (uid) => app.users.get(uid).badge,
        pinataJwt: process.env.PINATA_JWT?.trim() || undefined,
        jitoUrl: process.env.JITO_BUNDLE_URL?.trim() || undefined,
        notify: (uid, text) => void telegram?.notify(uid, text),
        feeSol: Number(process.env.OUTCRY_LAUNCH_FEE_SOL ?? 0.02),
        treasury: process.env.OUTCRY_TREASURY_ADDRESS?.trim() || undefined,
        fundingConfirmed: (uid, wid) => !!livePilot?.withdrawalHistory(uid).some((w) => w.id === wid && w.status === "confirmed"),
        swap: (uid, address, side, mint, size) => livePilot!.agentSwap(uid, address, side, mint, size),
        sweep: (uid, address) => livePilot!.sweepAgent(uid, address),
        // The paper launch ticket this came from is done: it was launched for real.
        onLaunched: (l) => {
          const t = app.desk.tickets.get(l.ticketId);
          if (t && t.kind === "launch") {
            t.mint = l.mint;
            t.notes = [...(t.notes ?? []), `Launched for real on pump.fun: https://pump.fun/coin/${l.mint}`];
            app.desk.setStatus(t, "filled");
          }
        },
      })
    : undefined;
  // Pinata key check for real launches (read-only auth test, refreshed every 10 minutes).
  let pinataStatus: Record<string, unknown> = { configured: !!process.env.PINATA_JWT };
  const checkPinata = async () => {
    if (!process.env.PINATA_JWT) return;
    try {
      const r = await fetch("https://api.pinata.cloud/data/testAuthentication", { headers: { Authorization: `Bearer ${process.env.PINATA_JWT.trim()}` }, signal: AbortSignal.timeout(8_000) });
      pinataStatus = { configured: true, ok: r.ok, status: r.status, checkedAt: new Date().toISOString() };
    } catch (e) {
      pinataStatus = { configured: true, ok: false, error: (e as Error).message, checkedAt: new Date().toISOString() };
    }
  };
  if (!opts.app) {
    void checkPinata();
    setInterval(() => void checkPinata(), 10 * 60_000).unref();
  }
  let liveStatus: Record<string, unknown> = { configured: false, missing: [!turnkey && "TURNKEY_ORGANIZATION_ID / TURNKEY_API_PUBLIC_KEY / TURNKEY_API_PRIVATE_KEY", !process.env.JUPITER_API_KEY && "JUPITER_API_KEY"].filter(Boolean) };
  if (livePilot && turnkey) {
    const refresh = async () => {
      const ref = process.env.JUPITER_REFERRAL_ACCOUNT?.trim();
      liveStatus = {
        configured: true, enabled: pilotCfg.enabled, allowlist: pilotCfg.allowlist.length, maxOrderUsd: Number.isFinite(pilotCfg.maxOrderUsd) ? pilotCfg.maxOrderUsd : "none", maxDailyUsd: Number.isFinite(pilotCfg.maxDailyUsd) ? pilotCfg.maxDailyUsd : "none",
        turnkey: await turnkey.status(),
        outcryFee: ref ? { referralAccount: ref, bps: Math.min(255, Math.max(50, Number(process.env.JUPITER_REFERRAL_FEE_BPS ?? 50))), lastMissed: livePilot.referralMiss ?? null } : "off (set JUPITER_REFERRAL_ACCOUNT)",
      };
    };
    void refresh();
    setInterval(() => void refresh(), 60_000).unref();
  }
  const auth = new AuthService();
  // Transaction guard: every transaction is checked before Outcry signs or relays it.
  if (turnkey) {
    const guardRpc = new SolanaRpc(rpcUrl ?? "https://api.mainnet-beta.solana.com");
    turnkey.guard = {
      mode: guardModeFromEnv(process.env),
      resolveAlt: (t) => guardRpc.lookupTable(t),
      onCheck: (uid, purpose, r, blocked) => {
        if (r.ok && !r.unknownPrograms.length) return;
        app.audit.append(`user:${uid}`, blocked ? "txguard.blocked" : "txguard.flagged", { purpose, violations: r.violations, unknownPrograms: r.unknownPrograms });
        console.warn(`[outcry] tx guard ${blocked ? "BLOCKED" : "flagged"} ${purpose}: ${[...r.violations, ...r.unknownPrograms.map((p) => `unknown program ${p}`)].join("; ")}`);
      },
    };
  }
  // WOODENG buyback: Outcry's share of crypto fees buys WOODENG from a dedicated wallet.
  const bbCfg = buybackFromEnv(process.env);
  const buyback = livePilot && turnkey && bbCfg.on
    ? new Buyback({
        wallets: turnkey,
        jupiter: livePilot.jupiter,
        rpc: (() => { const r = new SolanaRpc(rpcUrl ?? "https://api.mainnet-beta.solana.com"); return { tokens: (a: string) => r.tokens(a), balance: (a: string) => r.solBalance(a), accountOwner: (a: string) => r.accountOwner(a) }; })(),
        audit: app.audit,
        solPrice: () => { try { return app.market.priceUsd("SOL"); } catch { return 0; } },
        ledger: () => app.growth.revenue,
        mint: bbCfg.mint,
        chunkUsd: bbCfg.chunkUsd,
      })
    : undefined;
  if (buyback && !opts.app && !process.env.VITEST) {
    // Make the wallet early (perps fees need its address), then buy every 15 minutes.
    setTimeout(() => void buyback.address().catch((e) => console.error("[outcry] buyback wallet", (e as Error).message)), 30_000);
    setInterval(() => void buyback.run(), 15 * 60_000).unref?.();
  }
  // Leverage with real money: Jupiter Perps, signed by the same wallet.
  const perpsFee = perpsFeeFromEnv(process.env);
  const perpsRpc = new SolanaRpc(rpcUrl ?? "https://api.mainnet-beta.solana.com");
  const livePerps = livePilot && turnkey && process.env.OUTCRY_PERPS !== "0"
    ? new LivePerps({
        api: jupiterPerpsApi(process.env.JUPITER_API_KEY),
        pilot: livePilot,
        wallets: turnkey,
        users: app.users,
        audit: app.audit,
        price: (a) => { try { return app.market.priceUsd(a); } catch { return undefined; } },
        trades: app.growth.perpTrades,
        maxLeverage: maxLeverageFromEnv(process.env),
        ...(perpsFee ? { fee: { ...perpsFee, resolveAlt: (t: string) => perpsRpc.lookupTable(t), buybackWallet: () => buyback?.addressIfReady() ?? null, buybackShare: BUYBACK_SHARE }, rpc: perpsRpc } : {}),
        notify: (uid, text) => void telegram?.notify(uid, text),
        onVolume: (uid, usd, fee) => { app.growth.recordTrade(uid, usd, 0); if (fee) app.growth.creditFee(uid, fee.usd, "crypto", fee.buybackPaid); },
      })
    : undefined;
  if (livePerps) orch.tools.perps = { live: livePerps, secured: (uid) => auth.hasPasskey(uid) };
  // Real-money leverage agents: off until OUTCRY_AGENT_LEVERAGE=on, then capped.
  if (livePerps && livePilot) {
    const cfg = agentLeverageFromEnv(process.env);
    app.agents.realPerps = {
      enabled: () => agentLeverageFromEnv(process.env).on,
      maxLeverage: cfg.maxLeverage,
      maxPositionUsd: cfg.maxPositionUsd,
      usdc: async (a) => Number((await perpsRpc.tokens(a.real!.address)).find((t) => t.mint === USDC_MINT)?.amount ?? 0),
      positions: (a) => livePerps.positionsAt(a.real!.address),
      open: (a, req, bal) => livePerps.agentOpen(a.userId, a.real!.address, req, bal),
      close: (a, pk) => livePerps.agentClose(a.userId, a.real!.address, pk),
    };
  }
  // Leverage on stocks with real money: Phoenix perpetuals, from the same wallet.
  const adminHandles = () => (process.env.OUTCRY_ADMINS?.trim() || "redtrap").split(/[\s,]+/).map((h) => h.replace(/^@/, "").toLowerCase()).filter(Boolean);
  const stockRpc = new SolanaRpc(rpcUrl ?? "https://api.mainnet-beta.solana.com");
  const stockPerps = livePilot && turnkey && stockModeFromEnv(process.env) !== "off"
    ? new LiveStockPerps({
        venue: riseVenue({ rpc: stockRpc, rpcUrl, apiUrl: process.env.PHOENIX_API_URL?.trim() || undefined, builder: phoenixBuilderFromEnv(process.env) }),
        rpc: stockRpc,
        pilot: livePilot,
        wallets: turnkey,
        audit: app.audit,
        trades: app.growth.perpTrades,
        mode: () => stockModeFromEnv(process.env),
        isAdmin: (uid) => { const h = app.users.get(uid).handle; return !!h && adminHandles().includes(h.toLowerCase()); },
        notify: (uid, text) => void telegram?.notify(uid, text),
        onVolume: (uid, usd, size) => { app.growth.recordTrade(uid, usd, 0); const b = phoenixBuilderFromEnv(process.env); if (b?.feeBps && size) app.growth.creditFee(uid, (size * b.feeBps) / 10_000, "stocks"); },
      })
    : undefined;
  if (stockPerps) orch.tools.stockPerps = { live: stockPerps, secured: (uid) => auth.hasPasskey(uid) };
  if (livePilot) {
    orch.tools.live = { pilot: livePilot, secured: (uid) => auth.hasPasskey(uid) };
    orch.tools.privateMarkets = privateMarkets;
    // Real-money agents trade from their own on-chain account through the same Jupiter path.
    app.agents.realExec = {
      swap: (a, side, mint, size) => livePilot.agentSwap(a.userId, a.real!.address, side, mint, size),
      solBalance: (a) => livePilot.agentSolBalance(a.real!.address),
    };
    // Same stock, two tokens (xStocks / Ondo): pair them up for the spread scanner.
    orch.tools.spreads = new SpreadScanner(
      livePilot.jupiter,
      () => {
        const byTicker = new Map<string, StockPair["a"][]>();
        for (const s of app.market.listStocks()) {
          const a = app.market.asset(s.symbol);
          if (!a?.address || a.chain !== "solana") continue;
          const list = byTicker.get(s.ticker) ?? [];
          list.push({ symbol: s.symbol, mint: a.address, decimals: a.decimals, priceUsd: s.priceUsd });
          byTicker.set(s.ticker, list);
        }
        return [...byTicker].filter(([, l]) => l.length >= 2).map(([ticker, l]) => ({ ticker, a: l[0]!, b: l[1]! }));
      },
      () => (process.env.JUPITER_REFERRAL_ACCOUNT ? Math.min(255, Math.max(50, Number(process.env.JUPITER_REFERRAL_FEE_BPS ?? 50))) : 0),
    );
    if (telegram) {
      spreadAlerts = new SpreadAlerts({ growth: app.growth, scanner: orch.tools.spreads, notify: (uid, text) => telegram.notify(uid, text), linked: (uid) => telegram.isLinked(uid) }).start();
    }
  }
  if (telegram) orch.tools.telegramLinked = (uid) => telegram.isLinked(uid);
  let persistence: Persistence | undefined;
  const api = createHandlers(app, orch, router, () => randomBytes(24).toString("base64url"), {
    auth,
    live: livePilot,
    privateMarkets,
    earlyRounds,
    perps: livePerps,
    stockPerps,
    onramps: onrampsFromEnv(process.env),
    buyback,
    launcher,
    telegram,
    // Only claim a real market while real data is actually arriving.
    marketMode: () => (live?.price("SOL") !== undefined || pump?.status().connected ? "real" : "simulated"),
    extraHealth: () => ({
      persistence: persistence?.status() ?? { store: "memory (data is lost on restart)" },
      marketData: { prices: live ? live.status() : "simulated", pumpfun: pump ? pump.status() : "simulated launches", holders: holderPoll ? holderPoll.status() : null, stocks: stocks ? stocks.status() : null, solanaRpc: rpcStatus },
      liveTrading: liveStatus,
      privateMarkets: privateMarkets.status(),
      earlyRounds: earlyRounds.status(),
      jupiter: jupiterStatus(),
      agentLeverage: agentLeverageFromEnv(process.env),
      buyback: buyback ? { wallet: buyback.addressIfReady(), mint: buyback.mint, lastError: buyback.lastError, buys: buyback.buys.length } : "off (set OUTCRY_BUYBACK=on)",
      fees: { perpsBps: perpsFeeFromEnv(process.env)?.bps ?? 0, phoenixBuilder: phoenixBuilderFromEnv(process.env) ?? null },
      txGuard: turnkey ? { mode: turnkey.guard.mode, ...turnkey.guardStats } : "off (no real wallets)",
      leverage: { real: !!livePerps, maxLeverage: maxLeverageFromEnv(process.env), venue: "Jupiter Perps (SOL, BTC, ETH)", stocks: stockPerps ? { venue: "Phoenix", mode: stockModeFromEnv(process.env), lastError: stockPerps.lastError ?? null } : "off" },
      cardDeposits: (() => { const r = onrampsFromEnv(process.env).map((x) => x.status()); return r.length ? r : "off (set CDP_API_KEY_ID + CDP_API_KEY_SECRET for Coinbase, or MOONPAY_API_KEY + MOONPAY_SECRET_KEY)"; })(),
      realLaunches: { configured: !!launcher, pinata: pinataStatus, jito: process.env.JITO_BUNDLE_URL ? "custom" : "default block engine" },
      telegram: telegram ? telegram.status() : "off (set TELEGRAM_BOT_TOKEN and TELEGRAM_BOT_USERNAME)",
      spreadAlerts: spreadAlerts?.lastRun ?? null,
    }),
  });
  const store = opts.store === null ? undefined : opts.store ?? (await storeFromEnv());
  if (store) {
    persistence = new Persistence(store, app, {
      router, orch, sessions: api.tokens, transcripts: api.transcripts, recaps: api.recaps, auth, live: livePilot, telegram, launcher,
      // Jupiter lookups kept across restarts, so Pre-IPO and tokenized stocks work right away.
      extra: {
        ...(stocks ? { stockTokens: { obj: stocks, fields: ["entries"] } } : {}),
        privateMarkets: { obj: privateMarkets, fields: ["markets", "at", "catalogSize", "issuerCount"] },
      },
    });
    const r = await persistence.restore();
    stocks?.rehydrate();
    // Launch tickets that were launched for real before tickets were closed automatically.
    for (const l of launcher?.launches.values() ?? []) {
      const t = l.status === "confirmed" ? app.desk.tickets.get(l.ticketId) : undefined;
      if (t && t.kind === "launch" && ["needs_confirmation", "needs_second_confirmation"].includes(t.status)) {
        t.mint = l.mint;
        app.desk.setStatus(t, "filled");
      }
    }
    console.log(`[outcry] state store: ${store.kind}; restored ${r.users} users, ${r.agents} agents, ${r.auditEntries} audit entries`);
    persistence.start(Number(process.env.OUTCRY_SAVE_EVERY_MS ?? 5_000));
  }

  const f = Fastify({ logger: opts.logger ?? false });
  // Accept an empty body with a JSON content-type (buttons that send no data).
  f.removeContentTypeParser("application/json");
  f.addContentTypeParser("application/json", { parseAs: "string" }, (_req, raw, done) => {
    const text = String(raw ?? "").trim();
    if (!text) return done(null, undefined);
    try { done(null, JSON.parse(text)); } catch { const e = new Error("Invalid JSON body") as Error & { statusCode: number }; e.statusCode = 400; done(e, undefined); }
  });
  await f.register(fastifyWebsocket);

  // Invite-only: everything but the landing page, share pages and assets needs the access password.
  const gate = opts.gate === null ? undefined : opts.gate ?? AccessGate.fromEnv();
  if (gate) {
    console.log(`[outcry] invite-only: ${gate.size} access code(s)`);
    f.addHook("onRequest", async (req, reply) => {
      const path = req.url.split("?")[0]!;
      if (gate.isPublic(path) || gate.allows(req.headers.cookie)) return;
      if (path.startsWith("/api/") || path.startsWith("/ws/")) return reply.code(401).send({ error: "Outcry is invite-only. Enter the access password first.", gate: true });
      return reply.redirect(`/gate.html?next=${encodeURIComponent(req.url)}`);
    });
  }
  f.post("/api/gate", async (req, reply) => {
    if (!gate) return { ok: true, open: true };
    const ip = String(req.headers["x-forwarded-for"] ?? req.ip).split(",")[0]!.trim();
    if (gate.limited(ip)) return reply.code(429).send({ error: "Too many tries. Wait 15 minutes and try again." });
    const code = String((req.body as { password?: unknown } | undefined)?.password ?? "");
    const proto = String(req.headers["x-forwarded-proto"] ?? req.protocol).split(",")[0]!.trim();
    const cookie = code ? gate.enter(code, proto === "https") : null;
    if (!cookie) return reply.code(403).send({ error: "That password isn't right. Check it with the person who invited you." });
    reply.header("set-cookie", cookie);
    return { ok: true };
  });
  const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web");
  await f.register(fastifyStatic, { root: webRoot, prefix: "/" });

  const tokenOf = (headers: Record<string, unknown>, query: unknown) => {
    const h = String(headers.authorization ?? "");
    return h.startsWith("Bearer ") ? h.slice(7) : (query as Record<string, string> | undefined)?.token;
  };

  // Passkeys are bound to the site's origin and host name.
  const metaOf = (h: Record<string, unknown>, socketIp?: string): RequestMeta => {
    // The visitor's IP as the proxy saw it (Render sits behind Cloudflare): True-Client-IP, then the first X-Forwarded-For.
    const ip = String(h["true-client-ip"] ?? String(h["x-forwarded-for"] ?? "").split(",")[0] ?? "").trim() || socketIp || undefined;
    if (process.env.OUTCRY_ORIGIN) {
      const u = new URL(process.env.OUTCRY_ORIGIN);
      return { origin: u.origin, rpId: u.hostname, ...(ip ? { ip } : {}) };
    }
    const host = String(h["x-forwarded-host"] ?? h.host ?? "localhost").split(",")[0]!.trim();
    const proto = String(h["x-forwarded-proto"] ?? (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https")).split(",")[0]!.trim();
    return { origin: `${proto}://${host}`, rpId: host.replace(/:\d+$/, ""), ...(ip ? { ip } : {}) };
  };

  // Basic abuse guard for public deployments: session creation per IP per hour.
  const sessionsByIp = new Map<string, { hour: number; n: number }>();
  const maxSessionsPerHour = Number(process.env.OUTCRY_MAX_SESSIONS_PER_IP_HOUR ?? 30);

  f.all("/api/*", async (req, reply) => {
    const url = req.url.split("?")[0]!;
    if (req.method === "POST" && url === "/api/session") {
      const ip = String(req.headers["x-forwarded-for"] ?? req.ip).split(",")[0]!.trim();
      const hour = Math.floor(Date.now() / 3_600_000);
      const e = sessionsByIp.get(ip);
      const n = e && e.hour === hour ? e.n + 1 : 1;
      sessionsByIp.set(ip, { hour, n });
      if (n > maxSessionsPerHour) return reply.code(429).send({ error: "Too many new sessions from this address; try again later" });
    }
    const res = await api.handle(req.method, req.url, tokenOf(req.headers, req.query), req.body, metaOf(req.headers, req.ip));
    return reply.code(res.status).send(res.json);
  });

  // Event stream for the signed-in user (ticket updates, fills, agent activity).
  f.get("/ws/events", { websocket: true }, (socket, req) => {
    const uid = api.userFor(tokenOf(req.headers, req.query));
    if (!uid) {
      socket.close(4401, "unauthorized");
      return;
    }
    const off = app.bus.subscribe((e) => {
      if (e.userId === uid && socket.readyState === socket.OPEN) socket.send(JSON.stringify(e));
    });
    socket.on("close", off);
  });

  // With the live pump.fun stream on, no simulated launches are mixed in.
  const simEvery = pump ? 0 : opts.simLaunchEveryMs ?? Number(process.env.OUTCRY_SIM_LAUNCH_MS ?? 20_000);
  const stop = startLoops(app, opts.tickMs ?? 5_000, simEvery);
  // Paper leverage: take profit, stop loss and liquidations, checked every few seconds.
  const perpTick = (opts.tickMs ?? 5_000) > 0 ? setInterval(() => { try { api.paperPerps.tick(); } catch (e) { console.error("[outcry] paper perps tick", (e as Error).message); } }, 4_000) : undefined;
  f.addHook("onClose", async () => {
    stop();
    if (perpTick) clearInterval(perpTick);
    live?.stop();
    pump?.stop();
    holderPoll?.stop();
    telegram?.stop();
    spreadAlerts?.stop();
    stocks?.stop();
    await persistence?.stop();
  });

  return { f, app, orch, router, tokens: api.tokens, auth, persistence };
}

// Run directly: `npm start`
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const port = Number(process.env.PORT ?? 8787);
  const { f } = await buildServer({ logger: true });
  await f.listen({ port, host: "0.0.0.0" });
  // Render sends SIGTERM before a deploy or restart: save state first.
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.once(sig, async () => {
      await f.close().catch(() => {});
      process.exit(0);
    });
  }
}
