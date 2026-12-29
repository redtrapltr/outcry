/**
 * Transport-neutral API. The Fastify server and the in-browser build both
 * call `handle()`, so the hosted demo and the real server share one code path.
 */
import { z } from "zod";
import type { Outcry } from "../app.js";
import { Jacket } from "../core/types.js";
import type { ModelRouter } from "../llm/router.js";
import type { Orchestrator } from "../orchestrator/orchestrator.js";
import type { LivePilot } from "../live/pilot.js";
import { MIN_COLLATERAL_USD, PERP_ASSETS, PaperPerps, STOCK_MAX_LEVERAGE, maxLeverageFromEnv, paperAsset, perpAsset, type LivePerps, type PerpAsset } from "../live/perps.js";
import { Growth, PLANS } from "../live/growth.js";
import type { AuthService, RequestMeta } from "./auth.js";
import { blueprint } from "../orchestrator/tools-exec.js";
import { redactAgent } from "../market/listings.js";
import { DirtyMap } from "../core/dirtymap.js";
import { FUEL_PACKS, fuelPack } from "../live/fuel.js";
import { MIN_CLAIM_USD } from "../live/growth.js";

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export interface ApiResult {
  status: number;
  json: unknown;
}

export function llmStatus(router: ModelRouter) {
  return (["T0", "T1", "T2"] as const).map((t) => {
    const p = router.providerFor(t);
    return { tier: t, model: p.offline ? "offline intent engine" : p.model, live: !p.offline };
  });
}

const SessionBody = z.object({
  badge: z.string().min(1).max(4).default("YOU"),
  jacket: Jacket.default("memes"),
  residence: z.string().length(2).default("CH"),
  /** Referral: the @handle whose link brought this user. */
  ref: z.string().max(20).optional(),
});

export interface HandlerOptions {
  /** Passkey accounts (server only). */
  auth?: AuthService;
  /** Extra fields for /api/health (e.g. persistence status). */
  extraHealth?: () => Record<string, unknown>;
  /** "real" when live prices / launches feed the paper market. */
  marketMode?: () => "real" | "simulated";
  /** Real-money pilot (Turnkey wallets + Jupiter), when configured. */
  live?: LivePilot;
  /** Pre-IPO and freshly listed tokenized shares. */
  privateMarkets?: import("../live/private.js").PrivateMarkets;
  earlyRounds?: import("../live/early.js").EarlyRounds;
  /** Leverage with real money (Jupiter Perps), when live trading is configured. */
  perps?: LivePerps;
  /** Real-money stock leverage (Phoenix), when live trading is configured. */
  stockPerps?: import("../live/stockperps.js").LiveStockPerps;
  /** Card on-ramp (MoonPay) into the user's real wallet. */
  onramp?: import("../live/onramp.js").AnyOnramp;
  /** WOODENG buyback (Outcry's share of crypto fees), when switched on. */
  buyback?: import("../live/buyback.js").Buyback;
  /** Every configured card provider, cheapest first (overrides `onramp`). */
  onramps?: import("../live/onramp.js").AnyOnramp[];
  /** Real pump.fun launches (PumpPortal + Jito), when live trading is configured. */
  launcher?: import("../live/launch.js").RealLauncher;
  /** Telegram alerts, when a bot is configured. */
  telegram?: import("../live/telegram.js").TelegramAlerts;
}

export function createHandlers(app: Outcry, orch: Orchestrator, router: ModelRouter, newToken: () => string, opts: HandlerOptions = {}) {
  const tokens = new Map<string, string>();
  const auth = opts.auth;
  /** What the user saw in each chat (text + cards), keyed `${userId}:${sessionId}`. Persisted. */
  type Line = { role: "user" | "ai"; text: string; at: string; cards?: unknown[]; meta?: unknown; screen?: "real" | "practice" };
  const transcripts = new DirtyMap<Line[]>();
  /** Public recap snapshots (shareable links). No user ids or wallet addresses inside. Persisted. */
  const recaps = new Map<string, Record<string, unknown>>();
  const recapData = (agentId: string) => {
    const a = app.agents.get(agentId)!;
    const perf = app.agents.perf(agentId)!;
    const h = perf.history;
    const step = Math.max(1, Math.ceil(h.length / 400));
    const history = h.filter((_, i) => i % step === 0 || i === h.length - 1);
    return {
      name: a.spec.name,
      kind: a.spec.kind,
      mode: a.spec.mode === "paper" ? "paper" : "live",
      startUsd: perf.startUsd,
      endUsd: perf.equityUsd,
      from: history[0]?.t ?? Date.now(),
      to: history.at(-1)?.t ?? Date.now(),
      history,
      trades: perf.trades.slice(-200).map((t) => ({ t: t.t, side: t.side, symbol: t.symbol, usd: t.usd, ...(t.pnlUsd !== undefined ? { pnlUsd: t.pnlUsd } : {}) })),
    };
  };
  const pushLine = (key: string, line: Line) => {
    const l = transcripts.get(key) ?? [];
    l.push(line);
    if (l.length > 300) l.splice(0, l.length - 300);
    transcripts.set(key, l);
  };
  /** Cards are shown with their CURRENT state (a signed ticket shows as filled, a deleted agent disappears). */
  const freshCards = (uid: string, cards: unknown[] = []) =>
    cards.flatMap((c) => {
      const card = c as Record<string, unknown> & { type: string };
      if (card.type === "order" || card.type === "launch") {
        const t = app.desk.tickets.get((card.ticket as { id: string }).id);
        return t && t.userId === uid ? [{ ...card, ticket: t }] : [];
      }
      if (card.type === "agent") {
        const a = app.agents.get((card.agent as { id: string }).id);
        return a && a.userId === uid && a.state !== "killed" ? [{ ...card, agent: redactAgent(a), blueprint: blueprint(a), replay: undefined }] : [];
      }
      if (card.type === "agent_control") return [];
      return [card];
    });

  const own = <T extends { userId: string }>(x: T | undefined, uid: string, what: string): T => {
    if (!x || x.userId !== uid) throw new HttpError(404, `${what} not found`);
    return x;
  };

  type Handler = (ctx: { uid: string; params: Record<string, string>; query: Record<string, string>; body: unknown; meta: RequestMeta; token?: string }) => unknown | Promise<unknown>;
  const needAuth = () => {
    if (!auth) throw new HttpError(501, "Accounts need the Outcry server (not available in the offline demo)");
    return auth;
  };
  const routes: { method: string; pattern: RegExp; keys: string[]; auth: boolean; fn: Handler }[] = [];
  const route = (method: string, path: string, fn: Handler, auth = true) => {
    const keys: string[] = [];
    const pattern = new RegExp("^" + path.replace(/:(\w+)/g, (_, k) => (keys.push(k), "([^/]+)")) + "$");
    routes.push({ method, pattern, keys, auth, fn });
  };

  const isAdminEarly = (uid: string) => {
    const h = app.users.get(uid).handle;
    const list = String((typeof process !== "undefined" ? process.env.OUTCRY_ADMINS?.trim() || "redtrap" : "") ?? "").split(/[\s,]+/).map((x) => x.replace(/^@/, "").toLowerCase());
    return !!h && list.includes(h);
  };
  // --- session & account ---------------------------------------------------
  route("POST", "/api/session", ({ body }) => {
    const b = SessionBody.parse(body ?? {});
    const user = app.users.create(b);
    if (b.ref) {
      const by = app.users.byHandle(b.ref);
      if (by && app.growth.setReferrer(user.id, by.id)) app.audit.append(`user:${user.id}`, "growth.referred", { by: by.id });
    }
    const token = newToken();
    tokens.set(token, user.id);
    return { token, user, llm: llmStatus(router), market: opts.marketMode?.() ?? "simulated" };
  }, false);
  route("GET", "/api/me", ({ uid }) => ({ isAdmin: isAdminEarly(uid), telegram: { available: !!opts.telegram, linked: !!opts.telegram?.isLinked(uid) }, user: app.users.get(uid), portfolio: (() => { const pf = app.users.portfolio(uid); const leverageUsd = paperPerps.view(uid).reduce((t, x) => t + x.valueUsd, 0); return { ...pf, walletUsd: pf.walletUsd + leverageUsd, leverageUsd }; })(), usage: router.spendOf(uid), fuel: router.fuel(uid), llm: llmStatus(router), market: opts.marketMode?.() ?? "simulated" }));

  // --- chat -------------------------------------------------------------------
  route("POST", "/api/chat", async ({ uid, body }) => {
    const b = z.object({ sessionId: z.string().max(64).default("main"), text: z.string().min(1).max(4_000), screen: z.enum(["real", "practice"]).optional() }).parse(body);
    const key = `${uid}:${b.sessionId}`;
    pushLine(key, { role: "user", text: b.text, at: new Date().toISOString(), ...(b.screen ? { screen: b.screen } : {}) });
    const r = await orch.handle(uid, b.sessionId, b.text, { screen: b.screen });
    pushLine(key, { role: "ai", text: r.reply, at: new Date().toISOString(), cards: r.cards, meta: r.meta });
    return { ...r, fuel: router.fuel(uid) };
  });
  route("GET", "/api/chat/:sessionId/history", ({ uid, params }) => {
    const lines = transcripts.get(`${uid}:${params.sessionId}`) ?? [];
    return { sessionId: params.sessionId, lines: lines.map((l) => (l.cards ? { ...l, cards: freshCards(uid, l.cards) } : l)) };
  });
  route("DELETE", "/api/chat/:sessionId", ({ uid, params }) => {
    transcripts.delete(`${uid}:${params.sessionId}`);
    orch.dropSession(uid, params.sessionId!);
    return { ok: true };
  });
  route("PATCH", "/api/chat/:sessionId", ({ uid, params, body }) => {
    const b = z.object({ title: z.string().trim().min(1).max(60) }).parse(body);
    const l = transcripts.get(`${uid}:${params.sessionId}`);
    if (!l) throw new HttpError(404, "Chat not found");
    (l as (Line & { title?: string })[])[0]!.title = b.title;
    transcripts.touch(`${uid}:${params.sessionId}`);
    return { ok: true };
  });
  route("GET", "/api/chat", ({ uid }) =>
    [...transcripts.entries()]
      .filter(([k]) => k.startsWith(`${uid}:`))
      .map(([k, l]) => ({ sessionId: k.slice(uid.length + 1), title: (l[0] as Line & { title?: string } | undefined)?.title ?? l.find((x) => x.role === "user")?.text.slice(0, 60) ?? "Chat", at: l.at(-1)?.at, messages: l.length }))
      .sort((a, b) => String(b.at).localeCompare(String(a.at))));

  // --- tickets ------------------------------------------------------------------
  route("GET", "/api/tickets", ({ uid }) => app.desk.listForUser(uid));
  route("GET", "/api/tickets/:id", ({ uid, params }) => own(app.desk.tickets.get(params.id!), uid, "Ticket"));
  route("POST", "/api/tickets/:id/challenge", async ({ uid, params, meta }) => {
    const t = own(app.desk.tickets.get(params.id!), uid, "Ticket");
    return needAuth().approvalOptions(uid, t.id, JSON.stringify({ kind: t.kind, status: t.status }), meta);
  });
  route("POST", "/api/tickets/:id/approve", async ({ uid, params, body, meta }) => {
    const b = z.object({ passkeyAssertion: z.string().min(1).optional(), passkeyResponse: z.unknown().optional(), secondConfirmation: z.boolean().optional(), disclosureAccepted: z.boolean().optional() }).parse(body);
    const t = own(app.desk.tickets.get(params.id!), uid, "Ticket");
    if (auth?.hasPasskey(uid)) {
      // Secured account: a passkey assertion bound to this ticket is required.
      if (!b.passkeyResponse) throw new HttpError(401, "Confirm with your passkey to sign");
      await auth.verifyApproval(uid, t.id, b.passkeyResponse, meta);
      b.passkeyAssertion = `webauthn:${t.id}`;
    } else if (app.config.mode === "live") {
      throw new HttpError(403, "Secure your account with a passkey before live trading");
    }
    if (!b.passkeyAssertion) throw new HttpError(400, "Approval missing");
    if (t.kind === "launch") return app.launches.approve(t.id, { userApproval: b.passkeyAssertion, disclosureAccepted: b.disclosureAccepted });
    return app.desk.approve(t.id, { userApproval: b.passkeyAssertion, secondConfirmation: b.secondConfirmation });
  });
  route("POST", "/api/tickets/:id/cancel", ({ uid, params }) => app.desk.cancel(params.id!, uid));
  route("PATCH", "/api/launch/:id", ({ uid, params, body }) => {
    const b = z.object({
      wallets: z.number().int().optional(), solPerWallet: z.number().optional(), name: z.string().optional(), ticker: z.string().optional(),
      imageDataUrl: z.string().max(1_500_000).regex(/^data:image\/(png|jpeg|webp|gif);base64,/, "image must be PNG, JPEG, WebP or GIF").optional(),
      description: z.string().max(500).optional(),
      twitter: z.string().max(200).optional(), telegram: z.string().max(200).optional(), website: z.string().max(200).optional(),
    }).parse(body);
    return app.launches.revise(uid, params.id!, b);
  });

  // --- agents ----------------------------------------------------------------------
  route("GET", "/api/agents", ({ uid }) => app.agents.listForUser(uid).map((a) => ({ agent: redactAgent(a), positions: app.agents.positionsOf(a.id), blueprint: blueprint(a), perf: app.agents.perf(a.id), listing: app.marketplace.listingFor(a.id)?.id ?? null, update: app.marketplace.updateFor(a.id) ?? null })));
  route("POST", "/api/agents/:id/update-strategy", ({ uid, params }) => {
    const a = app.marketplace.applyUpdate(uid, params.id!);
    return { agent: redactAgent(a), blueprint: blueprint(a) };
  });
  route("PATCH", "/api/me", ({ uid, body }) => {
    const b = z.object({ handle: z.string().max(17).optional(), bio: z.string().max(400).optional(), onboardingDismissed: z.boolean().optional() }).parse(body);
    if (b.onboardingDismissed !== undefined) app.users.get(uid).onboardingDismissed = b.onboardingDismissed;
    if (b.handle !== undefined) app.users.setHandle(uid, b.handle);
    if (b.bio !== undefined) app.users.setBio(uid, b.bio);
    return { user: app.users.get(uid) };
  });
  route("GET", "/api/agents/:id/perf", ({ uid, params }) => {
    own(app.agents.get(params.id!), uid, "Agent");
    return app.agents.perf(params.id!);
  });
  route("POST", "/api/agents", ({ uid, body }) => {
    const b = z.object({ fromStrategyId: z.string(), sizeUsd: z.number().positive().default(50), name: z.string().max(18).optional() }).parse(body);
    const s = own(app.lab.get(b.fromStrategyId), uid, "Strategy");
    const stop = JSON.stringify(s.program.exit).match(/"stop_loss_pct":(\d+(?:\.\d+)?)/)?.[1];
    const res = app.agents.propose(uid, {
      name: (b.name ?? s.program.name).toUpperCase().slice(0, 18),
      goal: s.description,
      markets: [app.market.asset(s.program.asset)?.kind === "tokenized_stock" ? "stocks" : "strategies"],
      kind: "rules",
      program: s.program,
      sizeUsd: b.sizeUsd,
      exit: { stopLossPct: Number(stop ?? 10), takeProfitPct: 100 },
      limits: { maxPerTradeUsd: b.sizeUsd, maxPerDayUsd: b.sizeUsd * 3, maxOpenPositions: 1, maxDrawdownPct: 25 },
      mode: "paper",
    });
    return { agent: res.agent, blueprint: blueprint(res.agent), backtestSummary: res.agent.lastBacktest };
  });
  route("PATCH", "/api/agents/:id", ({ uid, params, body }) => {
    const res = app.agents.revise(uid, params.id!, (body ?? {}) as object);
    const hidden = app.marketplace.isCopy(res.agent.id);
    return { agent: redactAgent(res.agent), blueprint: blueprint(res.agent), backtestSummary: hidden ? undefined : res.agent.lastBacktest, replay: hidden ? undefined : res.replay };
  });
  route("POST", "/api/agents/:id/deploy", ({ uid, params, body }) => {
    const b = z.object({ mode: z.enum(["paper", "ask", "auto"]), passkeyAssertion: z.string().optional(), riskAcknowledged: z.boolean().optional() }).parse(body);
    const a = app.agents.deploy(uid, params.id!, { mode: b.mode, userApproval: b.passkeyAssertion, riskAcknowledged: b.riskAcknowledged });
    return { agent: redactAgent(a), blueprint: blueprint(a) };
  });
  route("DELETE", "/api/agents/:id", ({ uid, params }) => {
    own(app.agents.get(params.id!), uid, "Agent");
    app.agents.remove(uid, params.id!);
    return { ok: true, deleted: params.id };
  });
  route("GET", "/api/agents/:id/recap", ({ uid, params }) => {
    own(app.agents.get(params.id!), uid, "Agent");
    return recapData(params.id!);
  });
  route("POST", "/api/agents/:id/recap", ({ uid, params }) => {
    own(app.agents.get(params.id!), uid, "Agent");
    const data = recapData(params.id!);
    const id = newToken().replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
    recaps.set(id, { ...data, createdAt: new Date().toISOString() });
    if (recaps.size > 5_000) recaps.delete(recaps.keys().next().value!);
    app.audit.append(`user:${uid}`, "agent.recap_shared", { agentId: params.id, recapId: id });
    return { id, path: `/recap.html?id=${id}` };
  });
  // --- marketplace ------------------------------------------------------------------
  route("GET", "/api/market", () => app.marketplace.list(), false);
  route("GET", "/api/leaderboard", ({ query }) => {
    const q = z.object({ sort: z.enum(["score", "return", "copied", "new"]).optional() }).parse(query);
    return app.marketplace.leaderboard(q.sort ?? "score");
  }, false);
  route("GET", "/api/creators/:handle", ({ params }) => {
    const p = app.marketplace.creatorProfile(params.handle!);
    if (!p) throw new HttpError(404, "No creator with that @handle");
    return p;
  }, false);
  route("GET", "/api/market/mine", ({ uid }) => app.marketplace.mineFor(uid));
  route("POST", "/api/market", ({ uid, body }) => {
    const b = z.object({
      agentId: z.string(),
      title: z.string().max(18).optional(),
      description: z.string().max(280).optional(),
      creatorFeePct: z.number().min(0).max(2).optional(),
      performanceFeePct: z.number().min(0).max(50).optional(),
      unlockUsd: z.number().min(0).optional(),
      monthlyUsd: z.number().min(0).optional(),
    }).parse(body);
    const l = app.marketplace.publish(uid, b.agentId, { ...b, creatorFeeBps: b.creatorFeePct !== undefined ? Math.round(b.creatorFeePct * 100) : undefined });
    return app.marketplace.publicView(l);
  });
  route("POST", "/api/market/:id/unlist", ({ uid, params }) => app.marketplace.publicView(app.marketplace.unlist(uid, params.id!)));
  route("POST", "/api/market/:id/activate", ({ uid, body, params }) => {
    const b = z.object({ budgetUsd: z.number().positive(), sizeUsd: z.number().positive().optional(), name: z.string().max(18).optional() }).parse(body);
    const r = app.marketplace.activate(uid, params.id!, b);
    return { agent: redactAgent(r.agent), blueprint: blueprint(r.agent), subscription: r.subscription };
  });
  route("GET", "/api/market/:id/recap", ({ params }) => {
    const l = app.marketplace.listings.get(params.id!);
    if (!l || l.status !== "listed") throw new HttpError(404, "Listing not found");
    const d = recapData(l.agentId);
    // Results only: token names are masked so the strategy can't be copied from the recap.
    return { ...d, name: l.title, trades: d.trades.map((t) => ({ ...t, symbol: "•••" })) };
  }, false);

  route("GET", "/api/recap/:id", ({ params }) => {
    const r = recaps.get(params.id!);
    if (!r) throw new HttpError(404, "This recap doesn't exist or has expired");
    return r;
  }, false);
  route("POST", "/api/agents/:id/control", ({ uid, params, body }) => {
    const b = z.object({ action: z.enum(["pause", "resume", "kill"]) }).parse(body);
    return redactAgent(app.agents.control(uid, params.id!, b.action));
  });
  route("GET", "/api/agents/:id/explain", ({ uid, params }) => {
    own(app.agents.get(params.id!), uid, "Agent");
    return app.agents.explain(params.id!, 50);
  });
  route("POST", "/api/panic", ({ uid }) => {
    app.agents.panic(uid);
    return { ok: true };
  });

  // --- strategies ----------------------------------------------------------------------
  route("POST", "/api/strategies", async ({ uid, body }) => {
    const b = (body ?? {}) as { program?: unknown; lookbackDays?: number };
    const res = b.program ? await app.lab.compileAndTest(uid, b.program, undefined, { days: b.lookbackDays }) : await app.lab.compileAndTest(uid, body);
    if (!res.ok) throw new HttpError(400, res.error);
    return res.strategy;
  });

  // --- accounts (passkeys) ------------------------------------------------------
  route("GET", "/api/auth/status", ({ uid }) => ({ secured: auth?.hasPasskey(uid) ?? false, passkeys: auth?.listFor(uid) ?? [], available: !!auth }));
  route("POST", "/api/auth/register/options", ({ uid, meta }) => {
    const u = app.users.get(uid);
    return needAuth().registerOptions(uid, u?.badge ?? "YOU", meta);
  });
  route("POST", "/api/auth/register/verify", async ({ uid, body, meta }) => {
    const b = z.object({ response: z.unknown(), label: z.string().max(40).optional() }).parse(body);
    await needAuth().registerVerify(uid, b.response, meta, b.label);
    app.audit.append(`user:${uid}`, "account.passkey_added", {});
    return { ok: true, secured: true };
  });
  route("POST", "/api/auth/login/options", ({ meta }) => needAuth().loginOptions(meta), false);
  route("POST", "/api/auth/login/verify", async ({ body, meta }) => {
    const b = z.object({ loginId: z.string(), response: z.object({ id: z.string() }).passthrough() }).parse(body);
    const userId = await needAuth().loginVerify(b.loginId, b.response, meta);
    const token = newToken();
    tokens.set(token, userId);
    app.audit.append(`user:${userId}`, "account.signed_in", {});
    return { token, user: app.users.get(userId), llm: llmStatus(router) };
  }, false);
  route("POST", "/api/auth/logout", ({ token }) => {
    if (token) tokens.delete(token);
    return { ok: true };
  });

  // --- live trading pilot (real money) -----------------------------------------------
  const live = () => {
    if (!opts.live) throw new HttpError(501, "Live trading isn't set up on this server yet (Turnkey keys missing)");
    return opts.live;
  };
  const secured = (uid: string) => !!auth?.hasPasskey(uid);
  route("GET", "/api/live", async ({ uid }) => {
    if (!opts.live) return { enabled: false, eligible: false, reason: "Live trading isn't set up on this server yet", wallet: null, onramp: null };
    await opts.live.recoverWallet(uid);
    const st = opts.live.status(uid, secured(uid));
    let portfolio = null, portfolioError: string | null = null;
    if (st.wallet) {
      try { portfolio = await opts.live.portfolio(uid); } catch (e) { portfolioError = (e as Error).message; }
    }
    const reclaimable = st.wallet ? await opts.live.reclaimable(uid).catch(() => null) : null;
    return { ...st, onramp: ramps()[0]?.status() ?? null, onramps: ramps().map((r) => r.status()), portfolio, portfolioError, reclaimable, trades: opts.live.history(uid).slice(0, 30), withdrawals: opts.live.withdrawalHistory(uid).slice(0, 20) };
  });
  // --- leverage (perps): paper always, real money through Jupiter Perps -------------
  const maxLeverage = maxLeverageFromEnv(typeof process !== "undefined" ? process.env : {});
  const perpPrice = (a: string) => { try { return app.market.priceUsd(a); } catch { return undefined; } };
  const isStock = (t: string) => app.market.asset(t)?.kind === "tokenized_stock";
  const maxFor = (a: string) => (perpAsset(a) ? maxLeverage : Math.min(STOCK_MAX_LEVERAGE, maxLeverage));
  const REASON = { take_profit: "hit your take profit", stop_loss: "hit your stop loss", liquidated: "was liquidated: the collateral is gone", closed: "was closed" } as const;
  const paperPerps = new PaperPerps((uid) => app.users.get(uid).balances, perpPrice, app.growth.paperPerps, app.growth.paperPerpsClosed, maxFor, (uid, c) => {
    if (c.reason === "closed") return;
    app.bus.publish({ type: "agent.activity", userId: uid, agentId: "", message: `Paper ${c.asset} ${c.side} ${c.leverage}x ${REASON[c.reason]} at $${c.exitPriceUsd.toFixed(2)} (${c.pnlUsd >= 0 ? "+" : "−"}$${Math.abs(c.pnlUsd).toFixed(2)}).` });
  });
  orch.tools.paperPerps = paperPerps;
  orch.tools.maxLeverage = maxLeverage;
  orch.tools.isStock = isStock;
  const perpSide = z.enum(["long", "short"]);
  const perpFields = { side: perpSide, collateralUsd: z.number().positive().max(1e7), leverage: z.number().min(1.1).max(250), tp: z.number().positive().optional(), sl: z.number().positive().optional() };
  const perpOrder = z.object({ asset: z.string().transform((s, c) => perpAsset(s) ?? (c.addIssue({ code: "custom", message: paperAsset(s, isStock) ? "Real-money leverage on stocks isn't available yet: it works with paper money for now. Real leverage: SOL, BTC, ETH." : "Real-money leverage is available on SOL, BTC and ETH" }), z.NEVER)), ...perpFields });
  const paperOrder = z.object({ asset: z.string().transform((s, c) => paperAsset(s, isStock) ?? (c.addIssue({ code: "custom", message: "Leverage works on SOL, BTC, ETH and stocks like NVDA or TSLA" }), z.NEVER)), ...perpFields });
  const realPerps = () => {
    if (!opts.perps) throw new HttpError(501, "Real-money leverage isn't switched on on this server yet. Paper leverage works.");
    return opts.perps;
  };
  route("GET", "/api/perps", async ({ uid }) => {
    let real: Record<string, unknown> | null = null;
    if (opts.perps) {
      let positions: unknown[] = [], error: string | null = null;
      try { positions = await opts.perps.positions(uid); } catch (e) { error = (e as Error).message; }
      let stock: Record<string, unknown> | null = null;
      const sp = opts.stockPerps;
      if (sp?.allowed(uid)) {
        stock = { allowed: true, freeUsd: 0, error: null };
        try {
          const [pos, free, mk] = await Promise.all([sp.positions(uid), sp.freeUsd(uid), sp.stockMarkets()]);
          positions = [...positions, ...pos];
          Object.assign(stock, { freeUsd: free, markets: mk.map((m) => ({ ticker: m.ticker, name: m.name, maxLeverage: m.maxLeverage, priceUsd: m.priceUsd })) });
        } catch (e) { stock.error = (e as Error).message; }
      }
      real = { positions, error, stock, trades: [...(app.growth.perpTrades.get(uid) ?? [])].reverse().slice(0, 20) };
    }
    return {
      maxLeverage, stockMaxLeverage: Math.min(STOCK_MAX_LEVERAGE, maxLeverage), minCollateralUsd: MIN_COLLATERAL_USD,
      markets: (Object.keys(PERP_ASSETS) as PerpAsset[]).map((a) => ({ asset: a, name: PERP_ASSETS[a].name, priceUsd: perpPrice(a) ?? null })),
      acknowledged: !!app.users.get(uid).leverageAck,
      paper: { cashUsd: app.users.get(uid).balances.USDC ?? 0, positions: paperPerps.view(uid), closed: [...(app.growth.paperPerpsClosed.get(uid) ?? [])].reverse().slice(0, 20) },
      real,
    };
  });
  route("POST", "/api/perps/paper/open", ({ uid, body }) => paperPerps.openPosition(uid, paperOrder.parse(body)));
  route("POST", "/api/perps/paper/:id/close", ({ uid, params, body }) => {
    const b = z.object({ pct: z.number().min(1).max(100).optional() }).parse(body ?? {});
    return paperPerps.closePosition(uid, params.id!, b.pct ?? 100);
  });
  const stocksReal = () => {
    if (!opts.stockPerps) throw new HttpError(501, "Real-money leverage on stocks isn't switched on on this server yet. It works with paper money.");
    return opts.stockPerps;
  };
  route("POST", "/api/perps/open", async ({ uid, body }) => {
    const b = paperOrder.parse(body);
    const ack = { needsAck: !app.users.get(uid).leverageAck };
    if (perpAsset(b.asset)) return { ...(await realPerps().quoteOpen(uid, secured(uid), { ...b, asset: perpAsset(b.asset)! })), ...ack, allowedLeverage: maxLeverage };
    const sp = stocksReal();
    const q = await sp.quoteOpen(uid, secured(uid), b);
    return { ...q, ...ack, allowedLeverage: (await sp.market(q.asset)).maxLeverage };
  });
  route("POST", "/api/perps/stock/withdraw", ({ uid }) => stocksReal().quoteWithdraw(uid, secured(uid)));
  route("POST", "/api/perps/close", ({ uid, body }) => {
    const b = z.object({ positionPubkey: z.string().max(96).optional(), asset: z.string().optional(), side: perpSide.optional(), pct: z.number().min(1).max(100).optional() }).parse(body ?? {});
    if (b.positionPubkey?.startsWith("phx:") || (b.asset && !perpAsset(b.asset))) return stocksReal().quoteClose(uid, secured(uid), { positionPubkey: b.positionPubkey, asset: b.asset ? paperAsset(b.asset, isStock) ?? b.asset : undefined, side: b.side, pct: b.pct });
    return realPerps().quoteClose(uid, secured(uid), { positionPubkey: b.positionPubkey, asset: b.asset ? perpAsset(b.asset) : undefined, side: b.side, pct: b.pct });
  });
  route("POST", "/api/perps/order/:id/challenge", async ({ uid, params, meta }) => {
    if (params.id!.startsWith("sq_")) {
      const st = stocksReal().ticketFor(uid, params.id!);
      return needAuth().approvalOptions(uid, st.id, JSON.stringify({ kind: st.kind, asset: st.asset, side: st.side, sizeUsd: st.sizeUsd }), meta);
    }
    const t = realPerps().ticketFor(uid, params.id!);
    return needAuth().approvalOptions(uid, t.id, JSON.stringify({ kind: t.kind, asset: t.asset, side: t.side, sizeUsd: t.sizeUsd }), meta);
  });
  // Stock leverage runs in steps (account setup, deposit, order / close, move back).
  route("POST", "/api/perps/order/:id/step", async ({ uid, params, body, meta }) => {
    const b = z.object({ passkeyResponse: z.unknown(), stamp: z.string().max(10_000).optional(), ack: z.boolean().optional() }).parse(body ?? {});
    const sp = stocksReal();
    const t = sp.ticketFor(uid, params.id!);
    const u = app.users.get(uid);
    if (t.kind === "open" && !t.started && !u.leverageAck) {
      if (!b.ack) throw new HttpError(400, "Tick the box to confirm you understand you can lose everything you put in");
      u.leverageAck = new Date().toISOString();
      app.audit.append(`user:${uid}`, "perps.ack", {});
    }
    if (t.selfCustody) return sp.step(uid, secured(uid), t.id, { stamp: b.stamp });
    if (t.started || t.done) return sp.step(uid, secured(uid), t.id, { approval: `webauthn:${t.id}` });
    if (!b.passkeyResponse) throw new HttpError(401, "Confirm with your passkey to sign");
    await needAuth().verifyApproval(uid, t.id, b.passkeyResponse, meta);
    return sp.step(uid, secured(uid), t.id, { approval: `webauthn:${t.id}` });
  });
  route("POST", "/api/perps/order/:id/execute", async ({ uid, params, body, meta }) => {
    const b = z.object({ passkeyResponse: z.unknown(), stamp: z.string().max(10_000).optional(), ack: z.boolean().optional() }).parse(body ?? {});
    const p = realPerps();
    const t = p.ticketFor(uid, params.id!);
    const u = app.users.get(uid);
    if (t.kind === "open" && !u.leverageAck) {
      if (!b.ack) throw new HttpError(400, "Tick the box to confirm you understand you can lose everything you put in");
      u.leverageAck = new Date().toISOString();
      app.audit.append(`user:${uid}`, "perps.ack", {});
    }
    if (t.turnkey) {
      if (!b.stamp) throw new HttpError(401, "Sign with your wallet passkey");
      return p.execute(uid, secured(uid), t.id, "turnkey-passkey", b.stamp);
    }
    if (!b.passkeyResponse) throw new HttpError(401, "Confirm with your passkey to sign");
    await needAuth().verifyApproval(uid, t.id, b.passkeyResponse, meta);
    return p.execute(uid, secured(uid), t.id, `webauthn:${t.id}`);
  });

  // Waitlist for real money; admins (OUTCRY_ADMINS handles) approve.
  const admins = () => String((typeof process !== "undefined" ? process.env.OUTCRY_ADMINS?.trim() || "redtrap" : "") ?? "").split(/[\s,]+/).map((h) => h.replace(/^@/, "").toLowerCase()).filter(Boolean);
  const isAdmin = (uid: string) => { const h = app.users.get(uid).handle; return !!h && admins().includes(h); };
  // Paid plans, paid in USDC from the real wallet to Outcry's treasury (signed like a withdrawal).
  const treasury = () => (typeof process !== "undefined" ? process.env.OUTCRY_TREASURY_ADDRESS?.trim() : undefined) || undefined;
  const pendingPlans = new Map<string, { userId: string; plan: "pro" | "sniper"; months: 1 | 12; usd: number; used?: boolean }>();
  route("GET", "/api/plans", ({ uid }) => {
    const sub = app.growth.subs.get(uid);
    const cur = app.growth.planOf(uid);
    return { plans: Object.values(PLANS), current: cur.id, until: sub && sub.until > Date.now() ? new Date(sub.until).toISOString() : null, payable: !!treasury() && !!opts.live };
  });
  route("POST", "/api/plans/subscribe", async ({ uid, body }) => {
    const b = z.object({ plan: z.enum(["pro", "sniper"]), months: z.union([z.literal(1), z.literal(12)]).default(1) }).parse(body);
    const to = treasury();
    if (!to) throw new HttpError(501, "Payments aren't set up yet (OUTCRY_TREASURY_ADDRESS)");
    const usd = Growth.priceFor(b.plan, b.months);
    const w = await live().prepareWithdrawal(uid, secured(uid), { to, token: "USDC", amount: usd });
    pendingPlans.set(w.id, { userId: uid, plan: b.plan, months: b.months, usd });
    return { withdrawal: w, usd, plan: PLANS[b.plan] };
  });
  // --- onboarding: finishing the floor pass tops up the AI fuel once ------------
  const onboardingReward = () => Math.max(0, Math.min(5, Number(process.env.OUTCRY_ONBOARDING_FUEL_USD ?? 0.25)));
  route("POST", "/api/onboarding/claim", ({ uid }) => {
    const u = app.users.get(uid);
    if (u.onboardingRewardUsd !== undefined) return { ok: true, already: true, rewardUsd: u.onboardingRewardUsd, fuel: router.fuel(uid) };
    const missing = [
      !u.handle && "pick your trader name",
      !secured(uid) && "lock your account with a passkey",
      !app.users.portfolio(uid).positions.length && "make a practice trade",
      !app.agents.listForUser(uid).length && "build an AI trader",
    ].filter(Boolean);
    if (missing.length) throw new HttpError(409, `Almost there: ${missing.join(", ")}`);
    const usd = router.hasModels ? onboardingReward() : 0;
    if (usd > 0) router.addCredit(uid, usd);
    u.onboardingRewardUsd = usd;
    app.audit.append(`user:${uid}`, "onboarding.completed", { rewardUsd: usd });
    return { ok: true, rewardUsd: usd, fuel: router.fuel(uid) };
  });

  // --- AI fuel: refill the AI when the free daily tank runs dry -----------------
  const pendingFuel = app.growth.fuelOrders;
  route("GET", "/api/fuel", async ({ uid }) => {
    const refilled = settleFuel(uid).length;
    const f = router.fuel(uid);
    const st = opts.live?.status(uid, secured(uid));
    return {
      ...f,
      packs: FUEL_PACKS.map((p) => ({ ...p, messages: Math.floor(p.creditUsd / f.avgTurnUsd) })),
      payable: !!treasury() && !!opts.live,
      wallet: !!st?.wallet,
      eligible: !!st?.eligible,
      refilled,
    };
  });
  route("POST", "/api/fuel/buy", async ({ uid, body }) => {
    const b = z.object({ pack: z.string() }).parse(body);
    const pack = fuelPack(b.pack);
    if (!pack) throw new HttpError(404, "Unknown fuel pack");
    const to = treasury();
    if (!to) throw new HttpError(501, "Refuelling isn't switched on yet (OUTCRY_TREASURY_ADDRESS)");
    const p = live();
    const port = await p.portfolio(uid);
    if (!port) throw new HttpError(409, "Create your real wallet and add funds first");
    const usdc = port.tokens.find((t) => t.mint === "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")?.amount ?? 0;
    let w;
    if (usdc >= pack.usd) {
      w = await p.prepareWithdrawal(uid, secured(uid), { to, token: "USDC", amount: pack.usd });
      pendingFuel.set(w.id, { userId: uid, pack: pack.id, mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", amount: pack.usd, at: new Date().toISOString() });
    } else {
      const solPrice = port.sol > 0 ? port.solUsd / port.sol : 0;
      if (!(solPrice > 0)) throw new HttpError(409, `Add at least $${pack.usd} of SOL or USDC to your real wallet first`);
      const sol = Math.ceil((pack.usd / solPrice) * 1e6) / 1e6;
      w = await p.prepareWithdrawal(uid, secured(uid), { to, token: "SOL", amount: sol });
      pendingFuel.set(w.id, { userId: uid, pack: pack.id, mint: null, amount: sol, at: new Date().toISOString() });
    }
    return { withdrawal: w, pack, payWith: usdc >= pack.usd ? "USDC" : "SOL" };
  });
  /** Credit every paid, confirmed fuel order of this user (also catches payments whose page was closed). */
  const settleFuel = (uid: string) => {
    if (!opts.live) return [];
    const done: string[] = [];
    for (const [id, pf] of pendingFuel) {
      if (pf.userId !== uid || pf.used) continue;
      const paid = opts.live.withdrawalHistory(uid).find((w) => w.id === id);
      if (!paid) continue;
      if (paid.status === "failed") { pendingFuel.delete(id); continue; }
      if (paid.status !== "confirmed" || paid.to !== treasury() || (paid.mint ?? null) !== pf.mint || paid.amount + 1e-6 < pf.amount) continue;
      pf.used = true;
      pendingFuel.set(id, pf);
      const pack = fuelPack(pf.pack)!;
      router.addCredit(uid, pack.creditUsd);
      app.audit.append(`user:${uid}`, "fuel.refilled", { pack: pack.id, usd: pack.usd, creditUsd: pack.creditUsd, signature: paid.signature });
      done.push(id);
    }
    return done;
  };
  route("POST", "/api/fuel/confirm", ({ uid, body }) => {
    const b = z.object({ withdrawalId: z.string() }).parse(body);
    const pf = pendingFuel.get(b.withdrawalId);
    if (!pf || pf.userId !== uid) throw new HttpError(404, "Payment not found");
    if (!pf.used && !settleFuel(uid).includes(b.withdrawalId)) throw new HttpError(402, "Payment not confirmed on-chain yet");
    return { pack: fuelPack(pf.pack), fuel: router.fuel(uid) };
  });
  route("POST", "/api/plans/confirm", ({ uid, body }) => {
    const b = z.object({ withdrawalId: z.string() }).parse(body);
    const pp = pendingPlans.get(b.withdrawalId);
    if (!pp || pp.userId !== uid || pp.used) throw new HttpError(404, "Payment not found");
    const paid = live().withdrawalHistory(uid).find((w) => w.id === b.withdrawalId);
    if (!paid || paid.status !== "confirmed" || paid.to !== treasury() || paid.mint !== "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" || paid.amount + 1e-6 < pp.usd) throw new HttpError(402, "Payment not confirmed on-chain");
    pp.used = true;
    const sub = app.growth.activate(uid, pp.plan, pp.months, pp.usd, paid.signature);
    app.audit.append(`user:${uid}`, "plan.activated", { plan: pp.plan, months: pp.months, usd: pp.usd, signature: paid.signature });
    return { plan: sub.plan, until: new Date(sub.until).toISOString() };
  });
  // Real pump.fun launches from a launch ticket.
  const launcher = () => {
    if (!opts.launcher) throw new HttpError(501, "Real launches aren't set up on this server");
    return opts.launcher;
  };
  route("POST", "/api/launch/:id/real", async ({ uid, params, body }) => {
    const b = z.object({ disclosureAccepted: z.boolean() }).parse(body ?? {});
    const t = own(app.desk.tickets.get(params.id!), uid, "Ticket");
    if (t.kind !== "launch") throw new HttpError(400, "Not a launch ticket");
    if (!b.disclosureAccepted) throw new HttpError(400, "Accept the creator-wallet disclosure to launch");
    const p = live();
    const blocked = p.blockedReason(uid, secured(uid));
    if (blocked) throw new HttpError(403, blocked);
    return launcher().prepare(uid, t.id, t.request, t.disclosure, (to, label) => p.prepareMultiFunding(uid, secured(uid), to, label));
  });
  route("POST", "/api/launch/real/:id/send", async ({ uid, params }) => launcher().build(uid, params.id!));
  route("POST", "/api/launch/real/:id/stamp", async ({ uid, params, body }) => {
    const b = z.object({ body: z.string().max(20_000), stamp: z.string().max(10_000) }).parse(body);
    return launcher().sendWithStamp(uid, params.id!, b.body, b.stamp);
  });
  route("GET", "/api/launch/real", ({ uid }) => (opts.launcher ? opts.launcher.listFor(uid) : []));
  route("GET", "/api/launch/real/:id/wallets", ({ uid, params }) => launcher().walletsOf(uid, params.id!));
  route("POST", "/api/launch/real/:id/manage", async ({ uid, params, body }) => {
    const b = z.object({ action: z.enum(["sell", "consolidate", "recover"]) }).parse(body);
    const p = live();
    const blocked = p.blockedReason(uid, secured(uid));
    if (blocked) throw new HttpError(403, blocked);
    return launcher().manage(uid, params.id!, b.action);
  });
  route("POST", "/api/alerts/spreads", ({ uid, body }) => {
    const b = z.object({ minPct: z.number().min(0.1).max(20).optional(), sizeUsd: z.number().min(10).max(10_000).optional(), off: z.boolean().optional() }).parse(body ?? {});
    if (b.off) { app.growth.spreadAlerts.delete(uid); return { on: false }; }
    if (app.growth.planOf(uid).id === "free") throw new HttpError(402, "Spread alerts are a Pro perk");
    if (!opts.telegram?.isLinked(uid)) throw new HttpError(400, "Connect Telegram alerts first (🔔 in the sidebar)");
    const s = { minPct: b.minPct ?? 1, sizeUsd: b.sizeUsd ?? 100, since: new Date().toISOString() };
    app.growth.spreadAlerts.set(uid, s);
    return { on: true, ...s };
  });
  route("POST", "/api/telegram/link", ({ uid }) => {
    if (!opts.telegram) throw new HttpError(501, "Telegram alerts aren't set up on this server yet");
    return { url: opts.telegram.linkFor(uid) };
  });
  route("DELETE", "/api/telegram", ({ uid }) => {
    opts.telegram?.unlink(uid);
    return { ok: true };
  });
  route("POST", "/api/live/access", ({ uid, body }) => {
    const b = z.object({ note: z.string().max(280).default("") }).parse(body ?? {});
    const u = app.users.get(uid);
    if (!u.handle) throw new HttpError(400, "Choose your @handle first");
    const r = app.growth.requestAccess(uid, u.handle, b.note);
    app.audit.append(`user:${uid}`, "growth.access_requested", {});
    return r;
  });
  route("GET", "/api/admin/access", ({ uid }) => {
    if (!isAdmin(uid)) throw new HttpError(403, "Admins only");
    return app.growth.pending().map((r) => ({ ...r, secured: secured(r.userId), volume30dUsd: app.growth.volume30d(r.userId) }));
  });
  route("POST", "/api/admin/access/:userId", ({ uid, params, body }) => {
    if (!isAdmin(uid)) throw new HttpError(403, "Admins only");
    const b = z.object({ approve: z.boolean() }).parse(body);
    const r = app.growth.decide(params.userId!, b.approve, uid);
    app.audit.append(`user:${uid}`, b.approve ? "growth.access_approved" : "growth.access_denied", { userId: params.userId });
    app.bus.publish({ type: "agent.activity", userId: params.userId!, agentId: "", message: b.approve ? "You're approved for real-money trading. Open Real wallet to start." : "Your real-money access request wasn't approved yet." });
    return r;
  });
  // --- private markets: pre-IPO tokens and freshly listed tokenized shares ------------
  route("GET", "/api/private", async ({ uid }) => {
    const pm = opts.privateMarkets;
    const list = pm ? await pm.list() : [];
    const u = app.users.get(uid);
    // Pre-IPO tokens this user holds that can now become public shares.
    let conversions: { companyId: string; name: string; fromMint: string; toMint: string; toSymbol: string; amount: number; usd: number | null }[] = [];
    if (pm && opts.live) {
      const port = await opts.live.portfolio(uid).catch(() => null);
      conversions = (port?.tokens ?? []).flatMap((t) => { const c = pm.conversionFor(t.mint); return c && t.amount > 0 ? [{ ...c, amount: t.amount, usd: t.usd }] : []; });
    }
    return {
      acknowledged: !!u.privateMarketsAck,
      watching: u.ipoWatch ?? [],
      conversions,
      markets: list.map((m) => ({ id: m.company.id, name: m.company.name, kind: m.isPublic ? "listed" : "pre-ipo", blurb: m.isPublic && m.company.kind === "pre-ipo" ? `${m.company.name} is public now.` : m.company.blurb, listed: m.company.listed ?? (m.isPublic ? { date: null, venue: null, ticker: m.publicSymbol } : null), mint: m.mint, symbol: m.symbol, icon: m.icon, priceUsd: m.priceUsd, change24hPct: m.change24hPct, liquidityUsd: m.liquidityUsd, holders: m.holders, note: pm!.noteFor(m.mint), events: (app.growth.ipoEvents.get(m.company.id) ?? []).slice(0, 3) })),
    };
  });
  route("GET", "/api/early", async () => ({ rounds: opts.earlyRounds ? await opts.earlyRounds.list() : [] }));
  // Admin: re-link a real wallet to an account (e.g. the account was recreated). Read-only on Turnkey; audited.
  // --- WOODENG buyback and the revenue split ---------------------------------
  // Public: anyone can check what the buyback has bought (and the wallet on-chain).
  route("GET", "/api/buyback", () => ({
    on: !!opts.buyback,
    split: { cryptoFees: "50% referrer (or team if nobody referred the trader), 50% WOODENG buyback", stockFees: "50% referrer, 50% team (100% team if nobody referred the trader)" },
    ...(opts.buyback ? opts.buyback.stats() : { mint: null, wallet: null }),
  }), false);
  route("GET", "/api/admin/revenue", ({ uid }) => {
    if (!isAdmin(uid)) throw new HttpError(403, "Admins only");
    const r = app.growth.revenue;
    return { ...r, buybackToSendUsd: Math.max(0, r.buybackOwedUsd - r.buybackFundedUsd), buyback: opts.buyback?.stats() ?? null };
  });
  route("POST", "/api/admin/buyback/funded", ({ uid, body }) => {
    if (!isAdmin(uid)) throw new HttpError(403, "Admins only");
    const b = z.object({ usd: z.number().positive().max(1_000_000) }).parse(body);
    app.growth.recordBuybackFunding(b.usd);
    app.audit.append(`user:${uid}`, "admin.buyback_funded", { usd: b.usd });
    return app.growth.revenue;
  });
  route("POST", "/api/admin/buyback/run", async ({ uid }) => {
    if (!isAdmin(uid)) throw new HttpError(403, "Admins only");
    if (!opts.buyback) throw new HttpError(501, "The buyback is off (set OUTCRY_BUYBACK=on)");
    const buy = await opts.buyback.run();
    return { buy, stats: opts.buyback.stats() };
  });
  route("POST", "/api/admin/wallets/relink", async ({ uid, body }) => {
    if (!isAdmin(uid)) throw new HttpError(403, "Admins only");
    if (!opts.live) throw new HttpError(501, "Live trading isn't set up on this server");
    const b = z.object({ handle: z.string().min(1).max(40), address: z.string().min(32).max(44) }).parse(body);
    const target = app.users.ids().find((id) => app.users.get(id).handle?.toLowerCase() === b.handle.replace(/^@/, "").toLowerCase());
    if (!target) throw new HttpError(404, `No account with the handle @${b.handle.replace(/^@/, "")}`);
    const w = await opts.live.wallets.relinkByAddress(target, b.address);
    app.audit.append(`user:${uid}`, "admin.wallet_relinked", { target, address: w.address, custody: w.custody });
    return { linked: true, handle: app.users.get(target).handle, address: w.address, custody: w.custody ?? "server" };
  });
  route("POST", "/api/admin/early", ({ uid, body }) => {
    if (!isAdmin(uid)) throw new HttpError(403, "Admins only");
    const b = z.object({ name: z.string().min(2).max(60), url: z.string().url().max(300).refine((u) => u.startsWith("https://"), "Use an https link"), blurb: z.string().max(220).optional(), goalUsd: z.number().positive().max(1e10).optional(), endsAt: z.string().datetime().optional() }).parse(body);
    const id = `manual:${Date.now().toString(36)}`;
    app.growth.earlyRounds.set(id, { id, ...b, addedBy: app.users.get(uid).handle ?? uid, at: new Date().toISOString() });
    return { id };
  });
  route("DELETE", "/api/admin/early/:id", ({ uid, params }) => {
    if (!isAdmin(uid)) throw new HttpError(403, "Admins only");
    app.growth.earlyRounds.delete(params.id!);
    return { ok: true };
  });
  route("POST", "/api/private/watch", ({ uid, body }) => {
    const b = z.object({ id: z.string().max(40), on: z.boolean() }).parse(body);
    const u = app.users.get(uid);
    const set = new Set(u.ipoWatch ?? []);
    if (b.on) set.add(b.id); else set.delete(b.id);
    u.ipoWatch = [...set].slice(0, 50);
    return { watching: u.ipoWatch };
  });
  route("POST", "/api/private/convert", async ({ uid, body }) => {
    const b = z.object({ fromMint: z.string(), pct: z.number().min(1).max(100).default(100) }).parse(body);
    const c = opts.privateMarkets?.conversionFor(b.fromMint);
    if (!c) throw new HttpError(404, "This token can't be converted yet");
    return live().quoteConvert(uid, secured(uid), { fromMint: c.fromMint, toMint: c.toMint, pct: b.pct });
  });
  route("POST", "/api/admin/private/:id/news", ({ uid, params, body }) => {
    if (!isAdmin(uid)) throw new HttpError(403, "Admins only");
    const b = z.object({ text: z.string().min(5).max(280) }).parse(body);
    const m = opts.privateMarkets?.get(params.id!);
    if (!m) throw new HttpError(404, "Unknown company");
    opts.privateMarkets!.emit({ companyId: params.id!, name: m.company.name, kind: "news", text: `${m.company.name}: ${b.text.trim()}` });
    return { ok: true };
  });
  route("POST", "/api/private/ack", ({ uid }) => {
    app.users.get(uid).privateMarketsAck = new Date().toISOString();
    app.audit.append(`user:${uid}`, "private_markets.acknowledged", {});
    return { ok: true };
  });

  // --- rewards: referrals + fee rebates, cashed out to the user's own wallet --------------
  route("GET", "/api/rewards", ({ uid }) => {
    const u = app.users.get(uid);
    return {
      handle: u.handle ?? null,
      ...app.growth.referralStats(uid),
      claimable: app.growth.claimable(uid),
      minClaimUsd: MIN_CLAIM_USD,
      tier: app.growth.tierFor(uid),
      claims: app.growth.claimsOf(uid).slice(0, 10).map((c) => ({ id: c.id, usd: c.usd, at: c.at, status: c.status, signature: c.signature ?? null })),
      hasWallet: !!opts.live?.status(uid, secured(uid)).wallet,
    };
  });
  route("POST", "/api/rewards/claim", ({ uid }) => {
    const w = opts.live?.status(uid, secured(uid)).wallet;
    if (!w) throw new HttpError(409, "Open your real wallet first: rewards are paid into it");
    let c;
    try { c = app.growth.claim(uid, app.users.get(uid).handle, w.address); } catch (e) { throw new HttpError(400, (e as Error).message); }
    app.audit.append(`user:${uid}`, "rewards.claimed", { id: c.id, usd: c.usd });
    return c;
  });
  route("GET", "/api/admin/claims", ({ uid }) => {
    if (!isAdmin(uid)) throw new HttpError(403, "Admins only");
    return app.growth.pendingClaims();
  });
  route("POST", "/api/admin/claims/:id/paid", ({ uid, params, body }) => {
    if (!isAdmin(uid)) throw new HttpError(403, "Admins only");
    const b = z.object({ signature: z.string().min(32).max(120) }).parse(body);
    const c = app.growth.markClaimPaid(params.id!, b.signature.trim());
    app.audit.append(`user:${uid}`, "rewards.paid", { id: c.id, usd: c.usd, signature: c.signature });
    app.bus.publish({ type: "agent.activity", userId: c.userId, agentId: "", message: `Your rewards payout of $${c.usd.toFixed(2)} was sent to your real wallet.` });
    return c;
  });
  route("POST", "/api/live/wallet", ({ uid }) => live().createWallet(uid, secured(uid)));
  route("POST", "/api/live/quote", ({ uid, body }) => {
    const b = z.object({ side: z.enum(["buy", "sell"]), token: z.string().min(2).max(64), usd: z.number().positive().optional(), pct: z.number().min(1).max(100).optional() }).parse(body);
    return live().quote(uid, secured(uid), b);
  });
  route("POST", "/api/live/quote/:id/challenge", async ({ uid, params, meta }) => {
    const q = live().quoteFor(uid, params.id!);
    return needAuth().approvalOptions(uid, q.id, JSON.stringify({ side: q.side, mint: q.mint, inAmount: q.inAmount }), meta);
  });
  route("POST", "/api/live/quote/:id/execute", async ({ uid, params, body, meta }) => {
    const b = z.object({ passkeyResponse: z.unknown() }).parse(body ?? {});
    const p = live();
    const q = p.quoteFor(uid, params.id!);
    if (!b.passkeyResponse) throw new HttpError(401, "Confirm with your passkey to sign");
    await needAuth().verifyApproval(uid, q.id, b.passkeyResponse, meta);
    return p.execute(uid, secured(uid), q.id, `webauthn:${q.id}`);
  });

  route("POST", "/api/live/withdraw", ({ uid, body }) => {
    const b = z.object({ to: z.string().min(32).max(64), token: z.string().min(2).max(64), amount: z.number().positive().optional(), max: z.boolean().optional() }).parse(body);
    return live().prepareWithdrawal(uid, secured(uid), b);
  });
  const ramps = () => opts.onramps ?? (opts.onramp ? [opts.onramp] : []);
  // Buy SOL/USDC with a card, Apple Pay or Google Pay, delivered straight to the user's own wallet.
  route("GET", "/api/live/onramp", async ({ uid, query, meta }) => {
    if (!ramps().length) throw new HttpError(501, "Card deposits aren't switched on yet. You can still send SOL from any exchange or wallet.");
    const q = z.object({ amount: z.coerce.number().min(5).max(5000).default(25), fiat: z.enum(["usd", "eur", "chf", "gbp"]).default("usd"), asset: z.enum(["sol", "usdc"]).default("sol"), provider: z.string().optional(), method: z.enum(["card", "bank"]).default("card") }).parse(query);
    const ramp = ramps().find((r) => r.provider === q.provider) ?? ramps()[0]!;
    // MoonPay and Onramper need at least 20; Coinbase takes smaller amounts.
    if (ramp.provider !== "coinbase" && q.amount < 20) throw new HttpError(400, `${ramp.provider === "moonpay" ? "MoonPay" : "Card"} purchases start at 20`);
    const w = live().status(uid, secured(uid)).wallet;
    if (!w) throw new HttpError(409, "Create your real wallet first, then add funds to it.");
    const origin = (process.env.OUTCRY_PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "").replace(/\/$/, "");
    let url: string;
    try {
      url = await ramp.buyUrl({ address: w.address, asset: q.asset, fiat: q.fiat, amount: q.amount, userRef: uid, redirectUrl: origin ? `${origin}/terminal.html?funded=1` : undefined, ip: meta.ip, method: q.method });
    } catch (e) {
      throw new HttpError(502, (e as Error).message);
    }
    app.audit.append(`user:${uid}`, "live.onramp_opened", { provider: ramp.provider, amount: q.amount, fiat: q.fiat, asset: q.asset, method: q.method });
    return { url, provider: ramp.provider, address: w.address };
  });
  // Wallet backup: the browser makes a one-time key; Turnkey encrypts the phrase / key to it.
  // The server only relays the encrypted bundle. Needs the account passkey (or the wallet passkey).
  const exports = new Map<string, { uid: string; kind: "phrase" | "key"; targetPublicKey: string; at: number }>();
  const exportReq = z.object({ kind: z.enum(["phrase", "key"]), targetPublicKey: z.string().regex(/^04[0-9a-f]{128}$/i, "Bad export key") });
  route("POST", "/api/live/export/start", async ({ uid, body, meta }) => {
    const l = live();
    if (!secured(uid)) throw new HttpError(403, "Secure your account with a passkey first");
    const w = l.wallets.get(uid);
    if (!w) throw new HttpError(404, "No real wallet on this account yet");
    const b = exportReq.parse(body);
    const id = `exp_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
    for (const [k, v] of exports) if (Date.now() - v.at > 5 * 60_000) exports.delete(k);
    exports.set(id, { uid, kind: b.kind, targetPublicKey: b.targetPublicKey, at: Date.now() });
    if (w.custody === "passkey") return { id, stamp: { body: l.wallets.exportBody(uid, b.kind, b.targetPublicKey), credentialId: w.credentialId } };
    return { id, approval: await needAuth().approvalOptions(uid, id, JSON.stringify({ export: b.kind, key: b.targetPublicKey.slice(0, 16) }), meta) };
  });
  route("POST", "/api/live/export/finish", async ({ uid, body, meta }) => {
    const l = live();
    const b = z.object({ id: z.string().max(60), passkeyResponse: z.unknown(), stampBody: z.string().max(5_000).optional(), stamp: z.string().max(10_000).optional() }).parse(body);
    const p = exports.get(b.id);
    if (!p || p.uid !== uid || Date.now() - p.at > 5 * 60_000) throw new HttpError(410, "This backup request expired. Start again.");
    exports.delete(b.id);
    let out: { exportBundle: string; organizationId: string };
    if (l.wallets.get(uid)?.custody === "passkey") {
      if (!b.stamp || !b.stampBody) throw new HttpError(401, "Confirm with your wallet passkey");
      if (!b.stampBody.includes(p.targetPublicKey)) throw new HttpError(400, "That request doesn't match this backup");
      out = await l.wallets.submitStampedExport(uid, b.stampBody, b.stamp);
    } else {
      if (!b.passkeyResponse) throw new HttpError(401, "Confirm with your passkey");
      await needAuth().verifyApproval(uid, b.id, b.passkeyResponse, meta);
      out = await l.wallets.exportWithServerKey(uid, p.kind, p.targetPublicKey);
    }
    app.audit.append(`user:${uid}`, "live.wallet_exported", { kind: p.kind });
    return { ...out, kind: p.kind, address: l.wallets.get(uid)!.address };
  });
  // Pay from another wallet (Phantom, Solflare, Backpack): Solana Pay link, or a ready transfer for browser wallets.
  const depositQ = z.object({ asset: z.enum(["usdc", "sol"]).default("usdc"), usd: z.coerce.number().min(1).max(100_000).default(25) });
  route("GET", "/api/live/deposit-link", ({ uid, query }) => live().depositOffer(uid, depositQ.parse(query)));
  route("POST", "/api/live/deposit-tx", ({ uid, body }) => live().depositTx(uid, depositQ.extend({ from: z.string().min(32).max(44) }).parse(body)));
  route("GET", "/api/live/reclaim", ({ uid }) => live().reclaimable(uid));
  route("POST", "/api/live/reclaim", ({ uid }) => live().prepareReclaim(uid, secured(uid)));
  route("POST", "/api/live/withdraw/:id/challenge", async ({ uid, params, meta }) => {
    const wd = live().withdrawalFor(uid, params.id!);
    return needAuth().approvalOptions(uid, wd.id, JSON.stringify({ to: wd.to, asset: wd.asset, amount: wd.amount }), meta);
  });
  route("POST", "/api/live/withdraw/:id/execute", async ({ uid, params, body, meta }) => {
    const b = z.object({ passkeyResponse: z.unknown(), stamp: z.string().max(10_000).optional() }).parse(body ?? {});
    const p = live();
    const wd = p.withdrawalFor(uid, params.id!);
    if (wd.turnkey) {
      // Self-custodial: the wallet passkey's stamp goes to Turnkey, which checks it.
      if (!b.stamp) throw new HttpError(401, "Sign with your wallet passkey");
      return p.executeWithdrawal(uid, secured(uid), wd.id, "turnkey-passkey", b.stamp);
    }
    if (!b.passkeyResponse) throw new HttpError(401, "Confirm with your passkey to send");
    await needAuth().verifyApproval(uid, wd.id, b.passkeyResponse, meta);
    return p.executeWithdrawal(uid, secured(uid), wd.id, `webauthn:${wd.id}`);
  });
  // Real-money agents: own on-chain account, funded by a (passkey-signed) transfer from the real wallet.
  const envMax = typeof process !== "undefined" ? process.env.OUTCRY_LIVE_AGENT_MAX_USD : undefined;
  const maxAgentUsd = envMax ? Number(envMax) : Infinity;
  // Leverage agents with real money: only when switched on, on SOL / BTC / ETH, within the caps.
  const realLeverageOk = (a: { spec: { name: string; leverage?: { x: number }; program?: { asset: string } } }) => {
    if (!a.spec.leverage) return;
    const rp = app.agents.realPerps;
    if (!rp?.enabled()) throw new HttpError(400, "Leverage agents trade paper money for now. Real money comes once real leverage trading is confirmed working.");
    if (!perpAsset(a.spec.program?.asset ?? "")) throw new HttpError(400, "Real-money leverage agents trade SOL, BTC or ETH for now");
    if (a.spec.leverage.x > rp.maxLeverage) throw new HttpError(400, `${a.spec.name} uses ${a.spec.leverage.x}x. Real-money agents are capped at ${rp.maxLeverage}x for now: lower its leverage first.`);
  };
  route("POST", "/api/agents/:id/real/prepare", async ({ uid, params, body }) => {
    const b = z.object({ budgetUsd: z.number().min(5) }).parse(body);
    const a = own(app.agents.get(params.id!), uid, "Agent");
    if (app.marketplace.isCopy(a.id)) throw new HttpError(400, "Real money for copied agents comes later");
    realLeverageOk(a);
    if (a.real) throw new HttpError(400, `${a.spec.name} already trades real money`);
    if (b.budgetUsd > maxAgentUsd) throw new HttpError(400, `Limit: $${maxAgentUsd} per agent`);
    const plan = app.growth.planOf(uid);
    const realNow = app.agents.listForUser(uid).filter((x) => x.real && x.state !== "killed").length;
    if (realNow >= plan.realAgents) throw new HttpError(402, `Your ${plan.name} plan runs ${plan.realAgents} real-money agents at once. Stop one, or upgrade.`);
    const p = live();
    const address = await p.agentAddress(uid, secured(uid), a.id);
    const sol = b.budgetUsd / app.market.priceUsd("SOL");
    const withdrawal = await p.prepareWithdrawal(uid, secured(uid), { to: address, token: "SOL", amount: Number(sol.toFixed(6)) });
    return { address, withdrawal };
  });
  route("POST", "/api/agents/:id/real/start", async ({ uid, params }) => {
    const a = own(app.agents.get(params.id!), uid, "Agent");
    realLeverageOk(a);
    const p = live();
    const address = await p.agentAddress(uid, secured(uid), a.id);
    const sol = await p.agentSolBalance(address);
    if (sol < 0.02) throw new HttpError(400, `The agent wallet holds ${sol.toFixed(4)} SOL: fund it first`);
    return redactAgent(app.agents.goReal(uid, a.id, address, sol));
  });
  route("POST", "/api/agents/:id/real/funding", async ({ uid, params, body }) => {
    const b = z.object({ direction: z.enum(["deposit", "withdraw"]), usd: z.number().positive().optional(), max: z.boolean().optional() }).parse(body);
    const a = own(app.agents.get(params.id!), uid, "Agent");
    if (!a.real) throw new HttpError(400, `${a.spec.name} doesn't trade real money yet: use Go real first`);
    if (!b.max && !b.usd) throw new HttpError(400, "How much?");
    const amountSol = b.usd ? Number((b.usd / app.market.priceUsd("SOL")).toFixed(6)) : undefined;
    return live().prepareAgentFunding(uid, secured(uid), { agentId: a.id, agentName: a.spec.name, address: a.real.address, direction: b.direction, amountSol, max: b.max, openPositions: app.agents.positionsOf(a.id).length });
  });
  route("POST", "/api/agents/:id/real/stop", async ({ uid, params }) => {
    const a = own(app.agents.get(params.id!), uid, "Agent");
    if (!a.real) throw new HttpError(400, `${a.spec.name} isn't trading real money`);
    if (a.state === "live") app.agents.control(uid, a.id, "pause");
    const left = await app.agents.closeAllReal(uid, a.id);
    if (left) throw new HttpError(409, `${left} position(s) couldn't be sold yet; try again in a moment`);
    const r = await live().sweepAgent(uid, a.real.address);
    a.real = undefined;
    app.audit.append(`user:${uid}`, "agent.real_stopped", { agentId: a.id, returnedSol: r.sent });
    return r;
  });
  // Self-custody: enrol a wallet passkey at Turnkey, prove it works, then hand it root.
  route("POST", "/api/live/custody/options", async ({ uid, meta }) => {
    const p = live();
    const u = app.users.get(uid);
    const opts = await needAuth().walletPasskeyOptions(u.handle ? `@${u.handle} wallet` : `${u.badge} wallet`, meta);
    p.rememberCustodyChallenge(uid, opts.challenge);
    return opts;
  });
  route("POST", "/api/live/custody/enroll", async ({ uid, body }) => {
    const b = z.object({ registration: z.object({ id: z.string(), response: z.object({ clientDataJSON: z.string(), attestationObject: z.string(), transports: z.array(z.string()).optional() }) }) }).parse(body);
    return live().enrollPasskey(uid, secured(uid), b.registration);
  });
  route("POST", "/api/live/custody/confirm", async ({ uid, body }) => {
    const b = z.object({ whoamiBody: z.string().max(500), stamp: z.string().max(10_000) }).parse(body);
    return live().confirmCustody(uid, secured(uid), b.whoamiBody, b.stamp);
  });

  // --- public --------------------------------------------------------------------------
  route("GET", "/api/registry", () => app.registry.all(), false);
  route("GET", "/api/registry/:mint", ({ params }) => {
    const e = app.registry.get(params.mint!);
    if (!e) throw new HttpError(404, "Not an Outcry launch");
    return e;
  }, false);
  // Same as /api/health under a second path (some caches pin /api/health).
  route("GET", "/api/status", () => ({ ok: true, at: new Date().toISOString(), mode: app.config.mode, auditIntact: app.audit.verify(), llm: llmStatus(router), ...(opts.extraHealth?.() ?? {}) }), false);
  route("GET", "/api/health", () => ({ ok: true, mode: app.config.mode, auditIntact: app.audit.verify(), llm: llmStatus(router), recentLlmErrors: router.recentErrors, ...(opts.extraHealth?.() ?? {}) }), false);

  return {
    tokens,
    paperPerps,
    transcripts,
    recaps,
    userFor(token: string | undefined) {
      return token ? tokens.get(token) : undefined;
    },
    async handle(method: string, fullPath: string, token: string | undefined, body: unknown, meta: RequestMeta = { origin: "http://localhost", rpId: "localhost" }): Promise<ApiResult> {
      const [path = "", qs = ""] = fullPath.split("?");
      const query = Object.fromEntries(new URLSearchParams(qs));
      const r = routes.find((x) => x.method === method && x.pattern.test(path));
      if (!r) return { status: 404, json: { error: "Not found" } };
      const m = path.match(r.pattern)!;
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1]!)]));
      const uid = token ? tokens.get(token) : undefined;
      if (r.auth && !uid) return { status: 401, json: { error: "Sign in first" } };
      try {
        return { status: 200, json: await r.fn({ uid: uid ?? "", params, query, body, meta, token }) };
      } catch (e) {
        const err = e as Error & { status?: number; name?: string; issues?: { path: (string | number)[]; message: string }[] };
        if (err.name === "ZodError" && err.issues) {
          return { status: 400, json: { error: err.issues.slice(0, 3).map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") } };
        }
        return { status: err.status ?? 400, json: { error: err.message } };
      }
    },
  };
}

/**
 * Background loops: agent ticks, and simulated pump.fun launches in paper
 * mode so sniper agents have something to trade. Returns a stop function.
 */
export function startLoops(app: Outcry, tickMs: number, simLaunchEveryMs: number): () => void {
  const timers: ReturnType<typeof setInterval>[] = [];
  if (tickMs > 0) timers.push(setInterval(() => void app.agents.tick(), tickMs));
  if (tickMs > 0) timers.push(setInterval(() => app.marketplace.bill(), 60_000));
  if (simLaunchEveryMs > 0 && app.config.mode === "paper") {
    const names = ["CALL", "BID", "OFFR", "RING", "BELL", "TICK", "LOUD", "YELP", "HOLR", "ROAR"];
    let i = 0;
    timers.push(
      setInterval(() => {
        const bad = i % 4 === 3;
        const sym = `${names[i % names.length]}${Math.floor(i / names.length) || ""}`;
        const holders = 180 + ((i * 53) % 400);
        const top10Pct = 11 + ((i * 37) % 26); // 11–36%: some pass a 20% top-10 rule, some don't
        app.market.spawnMeme(sym, bad ? { mintRevoked: false, topWalletPct: 38, top10Pct: 61 } : { holders, holdersCollapsed: holders, top10Pct });
        i++;
      }, simLaunchEveryMs),
    );
  }
  return () => timers.forEach(clearInterval);
}
