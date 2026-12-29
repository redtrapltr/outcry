/**
 * Live trading pilot: real SOL, real swaps, real Turnkey wallets.
 *
 * Guard rails, all enforced here before anything is signed:
 *  - OUTCRY_LIVE_TRADING=1 and the user's @handle on OUTCRY_LIVE_ALLOWLIST
 *  - the account is secured with a passkey, and every swap is approved with it
 *    (checked by the API layer against this quote's id)
 *  - per-buy cap and daily buy cap in USD; sells are never capped (they reduce risk)
 *  - a quote expires after 40 seconds; each quote can be executed once
 *  - a SOL reserve is kept for network fees and token-account rent
 */
import { newId, nowIso, type AuditLog } from "../core/infra.js";
import type { UserStore } from "../core/users.js";
import type { TurnkeyWallets } from "../wallet/turnkey.js";
import { SOL_MINT, USDC_MINT, type JupiterSwap, type SolanaRpc } from "./chain.js";
import { ATA_RENT_SOL, TOKEN_PROGRAMS, WITHDRAW_FEE_SOL, buildCloseAccounts, buildMultiTransfer, buildSolTransfer, buildTokenTransfer, checkDestination } from "./withdraw.js";

export interface Withdrawal {
  id: string;
  userId: string;
  at: string;
  asset: string;
  mint: string | null;
  amount: number;
  to: string;
  status: "pending" | "confirmed" | "failed";
  signature?: string;
  error?: string;
  /** Unsigned transaction (kept server-side until approved). */
  tx?: string;
  expiresAt?: number;
  feeSol: number;
  createsAccountSol: number;
  /** Self-custodial wallets: the request the owner's passkey stamps (sent to Turnkey as is). */
  turnkey?: { body: string; credentialId?: string };
  /** Sender when it isn't the main account (an agent's account, for agent withdrawals). */
  from?: string;
  /** Set when this moves money into or out of a real-money agent. */
  agent?: { id: string; direction: "deposit" | "withdraw" };
}

export interface PilotConfig {
  enabled: boolean;
  allowlist: string[];
  maxOrderUsd: number;
  maxDailyUsd: number;
  /** SOL kept back for fees and rent. */
  reserveSol: number;
  /** Max budget for one real-money agent. */
  maxAgentUsd?: number;
  /** Stop creating new real wallets past this many (e.g. your Turnkey plan's wallet limit). */
  maxWallets?: number;
}

export interface TokenInfo {
  symbol: string;
  name?: string;
  usdPrice?: number;
  decimals?: number;
  /** Logo URL (from Jupiter's token list). */
  icon?: string;
}

export interface PilotDeps {
  /** Risk note for a mint (pre-IPO / tokenized shares), shown on its ticket. */
  assetNote?: (mint: string) => string | undefined;
  /** A reason this user may not buy this mint yet (e.g. pre-IPO risks not accepted). */
  buyBlock?: (userId: string, mint: string) => string | undefined;
  users: UserStore;
  wallets: TurnkeyWallets;
  jupiter: JupiterSwap;
  rpc: SolanaRpc;
  audit: AuditLog;
  solUsd: () => number;
  /** A deposit to / withdrawal from a real agent was confirmed (SOL; negative = withdrawn). */
  onAgentFunding?: (userId: string, agentId: string, deltaSol: number) => void;
  /** Push a short alert to the user (Telegram), if they linked it. */
  notify?: (userId: string, text: string) => void;
  /** Volume tiers, referrals and the live-access waitlist. */
  growth?: import("./growth.js").Growth;
  /** Tokenized stocks (xStocks / Ondo): their fees split 50% referrer / 50% team, no buyback. */
  isStockMint?: (mint: string) => boolean;
  /** Mint address for a symbol the market knows (tokenized stocks, tracked memes). */
  resolveMint?: (symbol: string) => string | undefined;
  /** Symbol and USD price for mints (Jupiter token search). */
  tokenInfo: (mints: string[]) => Promise<Record<string, TokenInfo>>;
}

export interface LiveQuote {
  id: string;
  userId: string;
  side: "buy" | "sell";
  mint: string;
  symbol: string;
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  /** Human amounts. */
  payAmount: number;
  payAsset: string;
  receiveAmount: number;
  receiveAsset: string;
  usd: number;
  feeBps?: number;
  /** Outcry's fee on this swap (Jupiter referral), 0 when not collected. */
  outcryFeeBps: number;
  /** What the trade settles against. */
  base: "SOL" | "USDC";
  /** Plain-language risk note for special assets (pre-IPO and tokenized shares). */
  note?: string;
  router?: string;
  requestId: string;
  transaction: string;
  expiresAt: number;
  used?: boolean;
}

export interface LiveTrade {
  id: string;
  userId: string;
  at: string;
  side: "buy" | "sell";
  mint: string;
  symbol: string;
  usd: number;
  paid: string;
  received: string;
  status: "confirmed" | "failed";
  signature?: string;
  error?: string;
  /** What the trade really cost, read back from the chain. */
  costs?: {
    networkFeeUsd: number;
    /** One-time deposit for a new token account (refundable when the account is closed). */
    rentUsd: number;
    /** Market value received minus market value paid, before network fee and rent: Jupiter's fee and slippage. */
    swapEdgeUsd: number;
    outcryFeeUsd: number;
    totalCostUsd: number;
  };
}

const QUOTE_TTL_MS = 40_000;
const short = (m: string) => `${m.slice(0, 4)}…${m.slice(-4)}`;
const isMint = (s: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);

export class LivePilot {
  readonly trades = new Map<string, LiveTrade[]>();
  readonly withdrawals = new Map<string, Withdrawal[]>();
  private pendingWithdrawals = new Map<string, Withdrawal>();
  private quotes = new Map<string, LiveQuote>();
  private busy = new Set<string>();

  constructor(private cfg: PilotConfig, private d: PilotDeps) {}

  get jupiter() {
    return this.d.jupiter;
  }

  /** The Turnkey wallet store (persisted alongside the trades). */
  get wallets() {
    return this.d.wallets;
  }

  /** Why this user can't trade live, or undefined when they can. */
  blockedReason(userId: string, hasPasskey: boolean): string | undefined {
    if (!this.cfg.enabled) return "Live trading is switched off on this server";
    const h = this.d.users.get(userId).handle;
    if (!h) return "Choose your @handle first";
    if (!this.cfg.allowlist.includes("*") && !this.cfg.allowlist.includes(h) && !this.d.growth?.isApproved(userId)) return `@${h} isn't on the live trading pilot list yet`;
    if (!hasPasskey) return "Secure your account with a passkey first: every real trade is signed with it";
    return undefined;
  }

  /** What's missing before this user can use real money, as a code the UI can act on. */
  blockedCode(userId: string, hasPasskey: boolean): "off" | "handle" | "access" | "passkey" | null {
    if (!this.cfg.enabled) return "off";
    const h = this.d.users.get(userId).handle;
    if (!h) return "handle";
    if (!this.cfg.allowlist.includes("*") && !this.cfg.allowlist.includes(h) && !this.d.growth?.isApproved(userId)) return "access";
    if (!hasPasskey) return "passkey";
    return null;
  }

  status(userId: string, hasPasskey: boolean) {
    const reason = this.blockedReason(userId, hasPasskey);
    const w = this.d.wallets.get(userId);
    return {
      enabled: this.cfg.enabled,
      eligible: !reason,
      reason: reason ?? null,
      reasonCode: this.blockedCode(userId, hasPasskey),
      wallet: w ? { address: w.address, createdAt: w.createdAt } : null,
      limits: { maxOrderUsd: Number.isFinite(this.cfg.maxOrderUsd) ? this.cfg.maxOrderUsd : null, maxDailyUsd: Number.isFinite(this.cfg.maxDailyUsd) ? this.cfg.maxDailyUsd : null, spentTodayUsd: this.spentToday(userId), reserveSol: this.cfg.reserveSol, maxAgentUsd: this.cfg.maxAgentUsd ?? null },
      custody: w?.custody ?? (w ? "server" : null),
      tier: this.d.growth?.tierFor(userId) ?? null,
      referrals: this.d.growth?.referralStats(userId) ?? null,
      access: this.d.growth?.access.get(userId)?.status ?? null,
      // An enrolment that wasn't confirmed yet can be finished with the same passkey.
      custodyResume: w?.custody === "enrolled" ? { whoamiBody: JSON.stringify({ organizationId: w.subOrgId }), credentialId: w.credentialId } : null,
    };
  }

  private must(userId: string, hasPasskey: boolean) {
    const r = this.blockedReason(userId, hasPasskey);
    if (r) throw Object.assign(new Error(r), { status: 403 });
  }

  async createWallet(userId: string, hasPasskey: boolean) {
    this.must(userId, hasPasskey);
    if (this.cfg.maxWallets !== undefined && !this.d.wallets.get(userId) && this.d.wallets.wallets.size >= this.cfg.maxWallets) {
      this.d.growth?.requestAccess(userId, undefined, "Real wallets were full when I tried");
      throw Object.assign(new Error("Real-money spots are full right now. You're on the list and we'll let you in as soon as one opens; paper trading works meanwhile."), { status: 503 });
    }
    const w = await this.d.wallets.ensure(userId);
    this.d.audit.append(`user:${userId}`, "live.wallet_created", { address: w.address, subOrgId: w.subOrgId });
    return { address: w.address, createdAt: w.createdAt };
  }

  /** Real balances, priced in USD. */
  async portfolio(userId: string) {
    const w = this.d.wallets.get(userId);
    if (!w) return null;
    let tokenError: string | null = null;
    const [sol, toks] = await Promise.all([
      this.d.rpc.solBalance(w.address),
      this.d.rpc.tokens(w.address).catch((e: Error) => ((tokenError = e.message.slice(0, 160)), [])),
    ]);
    const info = await this.d.tokenInfo([SOL_MINT, ...toks.map((t) => t.mint)]).catch(() => ({} as Record<string, TokenInfo>));
    const solUsd = this.d.solUsd();
    const tokens = toks.map((t) => {
      const i = info[t.mint];
      if (i?.symbol) this.symbolCache.set(t.mint, i.symbol);
      return { mint: t.mint, symbol: i?.symbol ?? short(t.mint), name: i?.name ?? null, icon: i?.icon ?? null, amount: t.amount, usd: i?.usdPrice !== undefined ? t.amount * i.usdPrice : null };
    }).sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0));
    const totalUsd = sol * solUsd + tokens.reduce((s, t) => s + (t.usd ?? 0), 0);
    return { address: w.address, sol, solUsd: sol * solUsd, solIcon: info[SOL_MINT]?.icon ?? null, tokens, tokenError, totalUsd, explorer: `https://solscan.io/account/${w.address}` };
  }

  spentToday(userId: string) {
    const day = new Date().toISOString().slice(0, 10);
    return (this.trades.get(userId) ?? []).filter((t) => t.side === "buy" && t.status === "confirmed" && t.at.startsWith(day)).reduce((s, t) => s + t.usd, 0);
  }

  /**
   * Price a real swap. Buy: spend `usd` worth of SOL on `token`. Sell: sell
   * `pct` percent of the token back to SOL.
   */
  async quote(userId: string, hasPasskey: boolean, req: { side: "buy" | "sell"; token: string; usd?: number; pct?: number; payWith?: "SOL" | "USDC" }): Promise<Omit<LiveQuote, "transaction" | "requestId" | "userId">> {
    this.must(userId, hasPasskey);
    const w = this.d.wallets.get(userId);
    if (!w) throw new Error("Create your real wallet first");
    const raw = req.token.trim();
    let mint = raw.toUpperCase() === "USDC" ? USDC_MINT : raw.replace(/^\$/, "").toUpperCase() === "SOL" ? SOL_MINT : raw;
    if (!isMint(mint)) {
      const m = this.d.resolveMint?.(raw.replace(/^\$/, ""));
      if (m && isMint(m) && !m.startsWith("sim")) mint = m;
    }
    if (!isMint(mint)) {
      // A token the wallet already holds (e.g. one you just launched): match it by its ticker.
      const held = await this.d.rpc.tokens(w.address).catch(() => []);
      if (held.length) {
        const info = await this.d.tokenInfo(held.map((t) => t.mint)).catch(() => ({} as Record<string, TokenInfo>));
        const R = raw.replace(/^\$/, "").toUpperCase();
        const hit = held.filter((t) => (info[t.mint]?.symbol ?? this.symbolCache.get(t.mint) ?? "").toUpperCase() === R);
        if (hit.length > 1) throw new Error(`You hold several tokens called ${R}: paste the mint address of the one you mean`);
        if (hit[0]) mint = hit[0].mint;
      }
    }
    if (!isMint(mint)) throw new Error(`I don't know a real Solana token for "${raw}". Paste its mint address, or use USDC or a stock ticker like MSFT`);
    if (req.side === "buy") {
      const why = this.d.buyBlock?.(userId, mint);
      if (why) throw new Error(why);
    }
    if (mint === SOL_MINT) {
      // Buying SOL itself means paying in USDC (trades are otherwise priced against SOL).
      if (req.side === "sell") throw new Error('To turn SOL into dollars, buy USDC instead, e.g. "buy $10 of USDC"');
      req = { ...req, payWith: "USDC" };
    }
    const solUsd = this.d.solUsd();
    if (!(solUsd > 0)) throw new Error("No SOL price right now, try again in a few seconds");
    const info = (await this.d.tokenInfo([mint]).catch(() => ({} as Record<string, TokenInfo>)))[mint];
    const symbol = info?.symbol ?? short(mint);

    // Trades settle against SOL by default. Some tokens (e.g. Ondo stocks) only route against USDC,
    // so when the SOL route fails we try USDC, or the user can ask to pay with USDC directly.
    const bases: ("SOL" | "USDC")[] = mint === USDC_MINT ? ["SOL"] : req.payWith === "USDC" ? ["USDC"] : req.payWith === "SOL" ? ["SOL"] : ["SOL", "USDC"];
    let built: Awaited<ReturnType<LivePilot["buildOrder"]>> | undefined;
    const errors: string[] = [];
    for (const base of bases) {
      try {
        built = await this.buildOrder(userId, w.address, req, mint, symbol, base, solUsd);
        break;
      } catch (e) {
        errors.push(`${base}: ${(e as Error).message}`);
      }
    }
    if (!built) throw new Error(errors.length === 1 ? errors[0]!.replace(/^(SOL|USDC): /, "") : `No route worked. ${errors.join(" | ")}`);
    const { order, usd, inputMint, outputMint, payAmount, payAsset, base } = built;
    const baseDecimals = base === "SOL" ? 9 : 6;
    const receiveDecimals = req.side === "buy" ? (info?.decimals ?? (await this.decimalsOf(mint))) : baseDecimals;
    const q: LiveQuote = {
      id: newId("lq"),
      userId,
      side: req.side,
      mint,
      symbol,
      inputMint,
      outputMint,
      inAmount: order.inAmount,
      outAmount: order.outAmount,
      payAmount,
      payAsset,
      receiveAmount: Number(order.outAmount) / 10 ** receiveDecimals,
      receiveAsset: req.side === "buy" ? symbol : base,
      base,
      usd,
      feeBps: order.feeBps,
      outcryFeeBps: this.referralBps(order),
      router: order.router,
      requestId: order.requestId,
      transaction: order.transaction!,
      expiresAt: Date.now() + QUOTE_TTL_MS,
      ...(this.d.assetNote?.(mint) ? { note: this.d.assetNote(mint) } : {}),
    };
    this.quotes.set(q.id, q);
    for (const [k, v] of this.quotes) if (v.expiresAt < Date.now() - 60_000) this.quotes.delete(k);
    const { transaction: _t, requestId: _r, userId: _u, ...pub } = q;
    return pub;
  }

  /**
   * Swap one token straight into another, e.g. a pre-IPO token into the company's
   * tokenized public shares after its IPO. Executes like any other quote.
   */
  /**
   * "Pay from your wallet app": a Solana Pay link (phones scan / tap it in Phantom,
   * Solflare, Backpack) and, for browser-extension wallets, a ready transfer from
   * their address to this user's Outcry wallet. No card, no checks: it's their crypto.
   */
  /** If this user's wallet link is missing, find the wallet again in Turnkey (read-only, rate limited). */
  async recoverWallet(userId: string, force = false) {
    if (this.d.wallets.get(userId)) return this.d.wallets.get(userId);
    try {
      const w = await this.d.wallets.recover(userId, force);
      if (w) this.d.audit.append(`user:${userId}`, "live.wallet_relinked", { address: w.address, custody: w.custody });
      return w;
    } catch (e) {
      console.error("[outcry] wallet recovery", (e as Error).message);
      return undefined;
    }
  }

  depositOffer(userId: string, req: { asset: "usdc" | "sol"; usd: number }) {
    const w = this.d.wallets.get(userId);
    if (!w) throw new Error("Create your real wallet first");
    const solUsd = this.d.solUsd();
    if (req.asset === "sol" && !(solUsd > 0)) throw new Error("No SOL price right now, try USDC");
    const amount = req.asset === "usdc" ? Math.round(req.usd * 100) / 100 : Math.round((req.usd / solUsd) * 1e6) / 1e6;
    const p = new URLSearchParams({ amount: String(amount), label: "Outcry", message: `Add money to your Outcry wallet` });
    if (req.asset === "usdc") p.set("spl-token", USDC_MINT);
    return { to: w.address, asset: req.asset, amount, usd: req.usd, link: `solana:${w.address}?${p.toString()}` };
  }

  async depositTx(userId: string, req: { from: string; asset: "usdc" | "sol"; usd: number }) {
    const offer = this.depositOffer(userId, req);
    checkDestination(req.from);
    if (req.from === offer.to) throw new Error("That's your Outcry wallet itself: connect the wallet you're paying from");
    const { blockhash } = await this.d.rpc.latestBlockhash();
    const tx = req.asset === "usdc"
      ? buildTokenTransfer({ from: req.from, to: offer.to, mint: USDC_MINT, decimals: 6, amountRaw: BigInt(Math.round(offer.amount * 1e6)), tokenProgram: TOKEN_PROGRAMS[0]!, blockhash })
      : buildSolTransfer({ from: req.from, to: offer.to, lamports: BigInt(Math.round(offer.amount * 1e9)), blockhash });
    this.d.audit.append(`user:${userId}`, "live.deposit_from_wallet", { from: req.from, asset: req.asset, amount: offer.amount });
    return { ...offer, tx };
  }

  async quoteConvert(userId: string, hasPasskey: boolean, req: { fromMint: string; toMint: string; pct?: number }): Promise<Omit<LiveQuote, "transaction" | "requestId" | "userId">> {
    this.must(userId, hasPasskey);
    const w = this.d.wallets.get(userId);
    if (!w) throw new Error("Create your real wallet first");
    if (!isMint(req.fromMint) || !isMint(req.toMint) || req.fromMint === req.toMint) throw new Error("Pick two different tokens to convert between");
    const pct = Math.min(100, Math.max(1, Number(req.pct ?? 100)));
    const held = (await this.d.rpc.tokens(w.address)).find((t) => t.mint === req.fromMint);
    if (!held || BigInt(held.raw) <= 0n) throw new Error("You don't hold that token");
    if ((await this.d.rpc.solBalance(w.address)) < 0.001) throw new Error("You need a little SOL for the network fee");
    const amount = pct >= 100 ? BigInt(held.raw) : (BigInt(held.raw) * BigInt(Math.round(pct * 100))) / 10_000n;
    if (amount <= 0n) throw new Error("Nothing to convert");
    const info = await this.d.tokenInfo([req.fromMint, req.toMint]).catch(() => ({} as Record<string, TokenInfo>));
    const from = info[req.fromMint], to = info[req.toMint];
    const order = await this.d.jupiter.order({ inputMint: req.fromMint, outputMint: req.toMint, amount, taker: w.address });
    if (!order.transaction) throw new Error("No route between these two tokens right now");
    const payAmount = Number(amount) / 10 ** held.decimals;
    const toDecimals = to?.decimals ?? (await this.decimalsOf(req.toMint));
    const receiveAmount = Number(order.outAmount) / 10 ** toDecimals;
    const usd = from?.usdPrice ? payAmount * from.usdPrice : to?.usdPrice ? receiveAmount * to.usdPrice : 0;
    const q: LiveQuote = {
      id: `lq_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      userId,
      side: "buy",
      mint: req.toMint,
      symbol: to?.symbol ?? short(req.toMint),
      inputMint: req.fromMint,
      outputMint: req.toMint,
      inAmount: amount.toString(),
      outAmount: order.outAmount,
      payAmount,
      payAsset: from?.symbol ?? short(req.fromMint),
      receiveAmount,
      receiveAsset: to?.symbol ?? short(req.toMint),
      base: "USDC",
      usd,
      feeBps: order.feeBps,
      outcryFeeBps: this.referralBps(order),
      router: order.router,
      requestId: order.requestId,
      transaction: order.transaction,
      expiresAt: Date.now() + QUOTE_TTL_MS,
      ...(this.d.assetNote?.(req.toMint) ? { note: this.d.assetNote(req.toMint) } : {}),
    };
    this.quotes.set(q.id, q);
    const { transaction: _t, requestId: _r, userId: _u, ...pub } = q;
    return pub;
  }

  /** Build one Jupiter order against a base asset (SOL or USDC), with the pilot's checks. */
  private async buildOrder(userId: string, address: string, req: { side: "buy" | "sell"; usd?: number; pct?: number }, mint: string, symbol: string, base: "SOL" | "USDC", solUsd: number) {
    const baseMint = base === "SOL" ? SOL_MINT : USDC_MINT;
    const sol = await this.d.rpc.solBalance(address);
    if (req.side === "buy") {
      const usd = Number(req.usd);
      if (!(usd > 0)) throw new Error("How many dollars should go into this buy?");
      if (usd > this.cfg.maxOrderUsd + 1e-9) throw new Error(`Limit: $${this.cfg.maxOrderUsd} per buy`);
      const spent = this.spentToday(userId);
      if (spent + usd > this.cfg.maxDailyUsd + 1e-9) throw new Error(`Limit: $${this.cfg.maxDailyUsd} of buys per day ($${spent.toFixed(2)} used)`);
      let amount: bigint, payAmount: number;
      if (base === "SOL") {
        payAmount = usd / solUsd;
        if (sol - payAmount < this.cfg.reserveSol) throw new Error(`Not enough SOL: you have ${sol.toFixed(4)} SOL and ${this.cfg.reserveSol} SOL stays back for fees. Deposit SOL to ${address}`);
        amount = BigInt(Math.floor(payAmount * 1e9));
      } else {
        const usdc = (await this.d.rpc.tokens(address)).find((t) => t.mint === USDC_MINT)?.amount ?? 0;
        if (usdc + 1e-9 < usd) throw new Error(`Not enough USDC: you have ${usdc.toFixed(2)}`);
        if (sol < 0.003) throw new Error(`Keep at least 0.003 SOL for network fees (have ${sol.toFixed(4)})`);
        payAmount = usd;
        amount = BigInt(Math.floor(usd * 1e6));
      }
      const order = await this.d.jupiter.order({ inputMint: baseMint, outputMint: mint, amount, taker: address });
      return { order, usd, inputMint: baseMint, outputMint: mint, payAmount, payAsset: base as string, base };
    }
    const pct = Math.min(100, Math.max(1, Number(req.pct ?? 100)));
    const held = (await this.d.rpc.tokens(address)).find((t) => t.mint === mint);
    if (!held) throw new Error(`You don't hold ${symbol}`);
    const amount = pct >= 100 ? BigInt(held.raw) : (BigInt(held.raw) * BigInt(Math.round(pct * 100))) / 10_000n;
    if (amount <= 0n) throw new Error("Nothing to sell");
    if (sol < 0.001) throw new Error(`You need a little SOL for the network fee (have ${sol.toFixed(4)})`);
    const order = await this.d.jupiter.order({ inputMint: mint, outputMint: baseMint, amount, taker: address });
    const usd = base === "SOL" ? (Number(order.outAmount) / 1e9) * solUsd : Number(order.outAmount) / 1e6;
    return { order, usd, inputMint: mint, outputMint: baseMint, payAmount: Number(amount) / 10 ** held.decimals, payAsset: symbol, base };
  }

  /** Last time Jupiter skipped our referral fee (usually: no fee token account for that mint yet). */
  referralMiss?: { at: string; feeMint?: string };

  private referralBps(order: { platformFee?: { feeBps?: number; feeMint?: string }; feeMint?: string; referralAccount?: string }) {
    const want = this.d.jupiter.cfg.referralAccount ? this.d.jupiter.cfg.referralFeeBps ?? 0 : 0;
    if (!want) return 0;
    const got = order.platformFee?.feeBps ?? 0;
    if (got !== want) {
      this.referralMiss = { at: nowIso(), feeMint: order.platformFee?.feeMint ?? order.feeMint };
      return 0;
    }
    return want;
  }

  private async decimalsOf(mint: string) {
    const i = (await this.d.tokenInfo([mint]).catch(() => ({} as Record<string, TokenInfo>)))[mint];
    return i?.decimals ?? 6;
  }

  quoteFor(userId: string, quoteId: string) {
    const q = this.quotes.get(quoteId);
    if (!q || q.userId !== userId) throw Object.assign(new Error("Quote not found"), { status: 404 });
    return q;
  }

  /** Sign with Turnkey and send through Jupiter. Call only after the passkey check. */
  async execute(userId: string, hasPasskey: boolean, quoteId: string, approval: string): Promise<LiveTrade> {
    this.must(userId, hasPasskey);
    if (!approval) throw new Error("Approve with your passkey");
    const q = this.quoteFor(userId, quoteId);
    if (q.used) throw new Error("This quote was already used");
    if (Date.now() > q.expiresAt) throw new Error("Quote expired, get a new one");
    if (this.busy.has(userId)) throw new Error("Another trade is still being sent");
    if (q.side === "buy" && this.spentToday(userId) + q.usd > this.cfg.maxDailyUsd + 1e-9) throw new Error(`Limit: $${this.cfg.maxDailyUsd} of buys per day`);
    q.used = true;
    this.busy.add(userId);
    const t: LiveTrade = {
      id: newId("lt"),
      userId,
      at: nowIso(),
      side: q.side,
      mint: q.mint,
      symbol: q.symbol,
      usd: q.usd,
      paid: `${q.payAmount.toPrecision(6)} ${q.payAsset}`,
      received: `${q.receiveAmount.toPrecision(6)} ${q.receiveAsset}`,
      status: "failed",
    };
    try {
      const signed = await this.d.wallets.signSolana(userId, q.transaction, undefined, { purpose: "swap" });
      const r = await this.d.jupiter.execute(signed, q.requestId);
      t.signature = r.signature;
      if (r.status === "Success") {
        t.status = "confirmed";
        if (r.totalOutputAmount) {
          const dec = q.side === "buy" ? q.receiveAmount / (Number(q.outAmount) || 1) : 1e-9;
          t.received = `${(Number(r.totalOutputAmount) * dec).toPrecision(6)} ${q.receiveAsset}`;
        }
        if (r.signature) t.costs = await this.costsOf(r.signature, userId, q).catch(() => undefined);
        const stock = !!this.d.isStockMint && (this.d.isStockMint(q.inputMint) || this.d.isStockMint(q.outputMint));
        this.d.growth?.recordTrade(userId, q.usd, q.outcryFeeBps, Date.now(), stock ? "stocks" : "crypto");
      } else {
        t.error = r.error ?? `Jupiter code ${r.code}`;
      }
    } catch (e) {
      t.error = (e as Error).message.slice(0, 300);
    } finally {
      this.busy.delete(userId);
    }
    const list = this.trades.get(userId) ?? [];
    list.push(t);
    if (list.length > 500) list.splice(0, list.length - 500);
    this.trades.set(userId, list);
    this.d.notify?.(userId, t.status === "confirmed" ? `✅ ${t.side === "buy" ? "BOUGHT" : "SOLD"} ${t.symbol} · $${t.usd.toFixed(2)}${t.signature ? `\nhttps://solscan.io/tx/${t.signature}` : ""}` : `⚠️ ${t.side.toUpperCase()} ${t.symbol} failed: ${t.error ?? "unknown"}`);
    this.d.audit.append(`user:${userId}`, t.status === "confirmed" ? "live.swap_confirmed" : "live.swap_failed", { quoteId, side: t.side, mint: t.mint, usd: t.usd, signature: t.signature, error: t.error, approval });
    return t;
  }

  /** Read the confirmed transaction back and price every part of its cost in USD. */
  private async costsOf(signature: string, userId: string, q: LiveQuote): Promise<LiveTrade["costs"]> {
    const w = this.d.wallets.get(userId)!;
    const c = await this.d.rpc.txCosts(signature, w.address, [q.mint, USDC_MINT]);
    if (!c) return undefined;
    const sol = this.d.solUsd();
    const tokUsd = q.mint === USDC_MINT ? 1 : (await this.d.tokenInfo([q.mint]).catch(() => ({} as Record<string, TokenInfo>)))[q.mint]?.usdPrice;
    if (!(sol > 0) || tokUsd === undefined) return undefined;
    // Value that went into / came out of the swap on the base side.
    const baseUsd = q.base === "SOL" ? Math.abs(c.solChange + c.feeSol + c.rentSol) * sol : Math.abs(c.tokenChanges[USDC_MINT] ?? 0);
    const tokenUsd = Math.abs(c.tokenChanges[q.mint] ?? 0) * tokUsd;
    const paidUsd = q.side === "buy" ? baseUsd : tokenUsd;
    const gotUsd = q.side === "buy" ? tokenUsd : baseUsd;
    const networkFeeUsd = c.feeSol * sol, rentUsd = c.rentSol * sol;
    // The value gap includes Outcry's fee; report the fee on its own line and the rest as price vs market.
    const outcryFeeUsd = (q.usd * q.outcryFeeBps) / 10_000;
    const swapEdgeUsd = gotUsd - paidUsd + outcryFeeUsd;
    return { networkFeeUsd, rentUsd, swapEdgeUsd, outcryFeeUsd, totalCostUsd: networkFeeUsd + outcryFeeUsd + Math.max(0, -swapEdgeUsd) };
  }

  /**
   * Prepare a withdrawal: SOL or a token you hold, to any regular wallet address.
   * `amount` in token units, or max=true for everything (SOL keeps just the network fee).
   */
  async prepareWithdrawal(userId: string, hasPasskey: boolean, req: { to: string; token: string; amount?: number; max?: boolean }) {
    this.must(userId, hasPasskey);
    const w = this.d.wallets.get(userId);
    if (!w) throw new Error("You don't have a real wallet yet");
    const to = checkDestination(req.to).toBase58();
    if (to === w.address) throw new Error("That's this wallet's own address");
    const [sol, toks] = await Promise.all([this.d.rpc.solBalance(w.address), this.d.rpc.tokens(w.address)]);
    const { blockhash } = await this.d.rpc.latestBlockhash();
    const raw = req.token.trim();
    const isSol = /^sol$/i.test(raw) || raw === SOL_MINT;
    let tx: string, asset: string, mint: string | null, amount: number, createsAccountSol = 0;
    if (isSol) {
      const max = Math.max(0, sol - WITHDRAW_FEE_SOL - 0.000001);
      amount = req.max ? max : Number(req.amount);
      if (!(amount > 0)) throw new Error("How much SOL?");
      if (amount > max + 1e-12) throw new Error(`You can send at most ${max.toFixed(6)} SOL (balance ${sol.toFixed(6)} minus the network fee)`);
      tx = buildSolTransfer({ from: w.address, to, lamports: BigInt(Math.floor(amount * 1e9)), blockhash });
      asset = "SOL"; mint = null;
    } else {
      const m = raw.toUpperCase() === "USDC" ? USDC_MINT : raw;
      let held = toks.find((t) => t.mint === m) ?? toks.find((t) => this.symbolCache.get(t.mint)?.toUpperCase() === raw.toUpperCase());
      if (!held && toks.length) {
        // By symbol: exact (MSFTx), else the plain ticker if only one version is held (MSFT -> MSFTx).
        const info = await this.d.tokenInfo(toks.map((t) => t.mint)).catch(() => ({} as Record<string, TokenInfo>));
        const sym = (t: { mint: string }) => (info[t.mint]?.symbol ?? "").toUpperCase();
        const R = raw.replace(/^\$/, "").toUpperCase();
        held = toks.find((t) => sym(t) === R);
        if (!held) {
          const loose = toks.filter((t) => sym(t) === `${R}X` || sym(t) === `${R}ON`);
          if (loose.length > 1) throw new Error(`You hold several versions of ${R} (${loose.map(sym).join(", ")}): say which one`);
          held = loose[0];
        }
      }
      if (!held) throw new Error(`You don't hold ${raw} in this wallet`);
      const program = await this.d.rpc.accountOwner(held.mint);
      if (!program || !TOKEN_PROGRAMS.includes(program)) throw new Error("Unknown token program for this token");
      amount = req.max ? held.amount : Number(req.amount);
      if (!(amount > 0)) throw new Error("How much?");
      if (amount > held.amount + 1e-12) throw new Error(`You hold ${held.amount}`);
      const amountRaw = req.max ? BigInt(held.raw) : BigInt(Math.floor(amount * 10 ** held.decimals));
      // The receiver may need a token account for this token: the sender pays its deposit.
      const dstHas = await this.d.rpc.tokens(to).then((l) => l.some((t) => t.mint === held.mint)).catch(() => false);
      createsAccountSol = dstHas ? 0 : ATA_RENT_SOL;
      if (sol < WITHDRAW_FEE_SOL + createsAccountSol) throw new Error(`You need ${(WITHDRAW_FEE_SOL + createsAccountSol).toFixed(5)} SOL for the network fee${createsAccountSol ? " and the receiver's token account deposit" : ""}`);
      tx = buildTokenTransfer({ from: w.address, to, mint: held.mint, decimals: held.decimals, amountRaw, tokenProgram: program, blockhash });
      const info = (await this.d.tokenInfo([held.mint]).catch(() => ({} as Record<string, TokenInfo>)))[held.mint];
      asset = info?.symbol ?? short(held.mint); mint = held.mint;
    }
    const wd: Withdrawal = { id: newId("wd"), userId, at: nowIso(), asset, mint, amount, to, status: "pending", tx, expiresAt: Date.now() + 60_000, feeSol: WITHDRAW_FEE_SOL, createsAccountSol };
    this.attachPasskeySigning(wd);
    this.pendingWithdrawals.set(wd.id, wd);
    const { tx: _t, userId: _u, ...pub } = wd;
    return pub;
  }

  /** How much SOL is locked in empty token accounts (returned by reclaimDeposits). */
  async reclaimable(userId: string) {
    const w = this.d.wallets.get(userId);
    if (!w) return { count: 0, sol: 0 };
    const acc = await this.d.rpc.emptyTokenAccounts(w.address);
    return { count: acc.length, sol: acc.reduce((x, a) => x + a.lamports, 0) / 1e9 };
  }

  /** Prepare closing empty token accounts (max 20 per transaction); signed like a withdrawal, to the wallet itself. */
  async prepareReclaim(userId: string, hasPasskey: boolean) {
    this.must(userId, hasPasskey);
    const w = this.d.wallets.get(userId);
    if (!w) throw new Error("You don't have a real wallet yet");
    const acc = (await this.d.rpc.emptyTokenAccounts(w.address)).slice(0, 20);
    if (!acc.length) throw new Error("Nothing to reclaim: no empty token accounts");
    const { blockhash } = await this.d.rpc.latestBlockhash();
    const sol = acc.reduce((x, a) => x + a.lamports, 0) / 1e9;
    const wd: Withdrawal = { id: newId("wd"), userId, at: nowIso(), asset: `SOL (${acc.length} deposit${acc.length > 1 ? "s" : ""} reclaimed)`, mint: null, amount: sol, to: w.address, status: "pending", tx: buildCloseAccounts({ owner: w.address, accounts: acc, blockhash }), expiresAt: Date.now() + 60_000, feeSol: WITHDRAW_FEE_SOL, createsAccountSol: 0 };
    this.attachPasskeySigning(wd);
    this.pendingWithdrawals.set(wd.id, wd);
    const { tx: _t, userId: _u, ...pub } = wd;
    return pub;
  }

  private attachPasskeySigning(wd: Withdrawal) {
    const w = this.d.wallets.get(wd.userId);
    if (w?.custody === "passkey" && wd.tx) wd.turnkey = { body: this.d.wallets.signBody(wd.userId, wd.tx), credentialId: w.credentialId };
  }

  // --- self-custody -------------------------------------------------------------------
  private custodyChallenges = new Map<string, { challenge: string; at: number }>();

  rememberCustodyChallenge(userId: string, challenge: string) {
    this.custodyChallenges.set(userId, { challenge, at: Date.now() });
  }

  async enrollPasskey(userId: string, hasPasskey: boolean, reg: { id: string; response: { clientDataJSON: string; attestationObject: string; transports?: string[] } }) {
    this.must(userId, hasPasskey);
    const c = this.custodyChallenges.get(userId);
    if (!c || Date.now() - c.at > 5 * 60_000) throw new Error("Start again: the passkey request expired");
    this.custodyChallenges.delete(userId);
    const r = await this.d.wallets.enrollPasskey(userId, {
      challenge: c.challenge,
      credentialId: reg.id,
      clientDataJson: reg.response.clientDataJSON,
      attestationObject: reg.response.attestationObject,
      transports: reg.response.transports ?? ["internal", "hybrid"],
      label: `Outcry wallet passkey ${new Date().toISOString().slice(0, 10)}`,
    });
    this.d.audit.append(`user:${userId}`, "live.custody_enrolled", { credentialId: reg.id });
    return r;
  }

  async confirmCustody(userId: string, hasPasskey: boolean, whoamiBody: string, stamp: string) {
    this.must(userId, hasPasskey);
    const w = await this.d.wallets.confirmPasskey(userId, whoamiBody, stamp);
    this.d.audit.append(`user:${userId}`, "live.custody_passkey", { address: w.address, endUserId: w.endUserId });
    return { custody: w.custody, address: w.address };
  }

  withdrawalFor(userId: string, id: string) {
    const wd = this.pendingWithdrawals.get(id);
    if (!wd || wd.userId !== userId) throw Object.assign(new Error("Withdrawal not found"), { status: 404 });
    return wd;
  }

  /** Sign with Turnkey and send. Call only after the passkey check bound to this withdrawal. */
  async executeWithdrawal(userId: string, hasPasskey: boolean, id: string, approval: string, stamp?: string) {
    this.must(userId, hasPasskey);
    const wd = this.withdrawalFor(userId, id);
    // Self-custodial: only the owner's passkey stamp can authorize; Outcry's own approval isn't enough.
    if (wd.turnkey && !stamp) throw new Error("Sign with your wallet passkey");
    if (!wd.turnkey && !approval) throw new Error("Approve with your passkey");
    if (wd.status !== "pending" || !wd.tx) throw new Error("This withdrawal was already sent");
    if (Date.now() > (wd.expiresAt ?? 0)) throw new Error("Expired: prepare it again");
    if (this.busy.has(userId)) throw new Error("Another transaction is still being sent");
    this.busy.add(userId);
    const tx = wd.tx;
    wd.tx = undefined;
    this.pendingWithdrawals.delete(id);
    try {
      const check = { purpose: "withdraw", allowTo: [wd.to], enforce: true };
      const signed = wd.turnkey ? await this.d.wallets.submitStampedSign(userId, wd.turnkey.body, stamp!, check) : await this.d.wallets.signSolana(userId, tx, wd.from, check);
      wd.signature = await this.d.rpc.send(signed);
      const err = await this.d.rpc.confirm(wd.signature);
      wd.status = err ? "failed" : "confirmed";
      wd.error = err;
    } catch (e) {
      wd.status = "failed";
      wd.error = (e as Error).message.slice(0, 300);
    } finally {
      this.busy.delete(userId);
    }
    delete wd.expiresAt;
    delete wd.turnkey;
    if (wd.status === "confirmed" && wd.agent && wd.mint === null) this.d.onAgentFunding?.(userId, wd.agent.id, wd.agent.direction === "deposit" ? wd.amount : -wd.amount);
    const list = this.withdrawals.get(userId) ?? [];
    list.push(wd);
    if (list.length > 200) list.splice(0, list.length - 200);
    this.withdrawals.set(userId, list);
    this.d.notify?.(userId, wd.status === "confirmed" ? `↗ Sent ${wd.amount} ${wd.asset} to ${wd.to.slice(0, 4)}…${wd.to.slice(-4)}${wd.signature ? `\nhttps://solscan.io/tx/${wd.signature}` : ""}` : `⚠️ Withdrawal of ${wd.amount} ${wd.asset} failed: ${wd.error ?? "unknown"}`);
    this.d.audit.append(`user:${userId}`, wd.status === "confirmed" ? "live.withdraw_confirmed" : "live.withdraw_failed", { id, asset: wd.asset, mint: wd.mint, amount: wd.amount, to: wd.to, signature: wd.signature, error: wd.error, approval });
    const { userId: _u, ...pub } = wd;
    return { ...pub, explorer: wd.signature ? `https://solscan.io/tx/${wd.signature}` : null };
  }

  withdrawalHistory(userId: string) {
    return [...(this.withdrawals.get(userId) ?? [])].reverse().map(({ userId: _u, tx: _t, ...w }) => ({ ...w, explorer: w.signature ? `https://solscan.io/tx/${w.signature}` : null }));
  }

  private symbolCache = new Map<string, string>();

  // --- real-money agents --------------------------------------------------------------
  async agentAddress(userId: string, hasPasskey: boolean, agentId: string) {
    this.must(userId, hasPasskey);
    if (!this.d.wallets.get(userId)) throw new Error("Create your real wallet first");
    return this.d.wallets.agentAccount(userId, agentId);
  }

  agentSolBalance(address: string) {
    return this.d.rpc.solBalance(address);
  }

  /** One real swap for an agent, from its own account, signed by the server within the agent's limits. */
  async agentSwap(userId: string, address: string, side: "buy" | "sell", mint: string, size: { usd?: number; pct?: number }) {
    const solUsd = this.d.solUsd();
    if (!(solUsd > 0)) return { ok: false, error: "no SOL price" };
    try {
      let amount: bigint;
      if (side === "buy") {
        const sol = (size.usd ?? 0) / solUsd;
        amount = BigInt(Math.floor(sol * 1e9));
      } else {
        const held = (await this.d.rpc.tokens(address)).find((t) => t.mint === mint);
        if (!held) return { ok: false, error: "nothing to sell" };
        const pct = Math.min(100, Math.max(1, size.pct ?? 100));
        amount = pct >= 100 ? BigInt(held.raw) : (BigInt(held.raw) * BigInt(Math.round(pct * 100))) / 10_000n;
      }
      const order = await this.d.jupiter.order({ inputMint: side === "buy" ? SOL_MINT : mint, outputMint: side === "buy" ? mint : SOL_MINT, amount, taker: address });
      const signed = await this.d.wallets.signSolana(userId, order.transaction!, address, { purpose: "agent swap" });
      const r = await this.d.jupiter.execute(signed, order.requestId);
      if (r.status !== "Success") return { ok: false, error: r.error ?? `Jupiter code ${r.code}`, signature: r.signature };
      const out = Number(r.totalOutputAmount ?? order.outAmount);
      const notionalUsd = side === "buy" ? size.usd ?? 0 : (out / 1e9) * solUsd;
      this.d.growth?.recordTrade(userId, notionalUsd, this.referralBps(order));
      if (side === "buy") {
        const decimals = (await this.d.tokenInfo([mint]).catch(() => ({} as Record<string, TokenInfo>)))[mint]?.decimals ?? 6;
        return { ok: true, signature: r.signature, tokenAmount: out / 10 ** decimals, solAmount: Number(amount) / 1e9 };
      }
      return { ok: true, signature: r.signature, solAmount: out / 1e9 };
    } catch (e) {
      return { ok: false, error: (e as Error).message.slice(0, 200) };
    }
  }

  /**
   * Move SOL into a real agent (from the main wallet, signed like any withdrawal) or out of it
   * (from the agent's account back to the main wallet; server-signed after the user's approval).
   * While the agent holds positions, 0.01 SOL stays in its account for fees.
   */
  async prepareAgentFunding(userId: string, hasPasskey: boolean, req: { agentId: string; agentName: string; address: string; direction: "deposit" | "withdraw"; amountSol?: number; max?: boolean; openPositions: number }) {
    this.must(userId, hasPasskey);
    const w = this.d.wallets.get(userId);
    if (!w) throw new Error("You don't have a real wallet yet");
    if (req.direction === "deposit") {
      const wd = await this.prepareWithdrawal(userId, hasPasskey, { to: req.address, token: "SOL", amount: req.amountSol, max: req.max });
      const rec = this.pendingWithdrawals.get(wd.id)!;
      rec.agent = { id: req.agentId, direction: "deposit" };
      rec.asset = `SOL → ${req.agentName}`;
      return { ...wd, asset: rec.asset, agent: rec.agent };
    }
    const sol = await this.d.rpc.solBalance(req.address);
    const keep = req.openPositions > 0 ? 0.01 : 0;
    const max = Math.max(0, sol - WITHDRAW_FEE_SOL - 0.000001 - keep);
    const amount = req.max ? max : Number(req.amountSol);
    if (!(amount > 0)) throw new Error(`${req.agentName} has nothing to withdraw`);
    if (amount > max + 1e-12) throw new Error(`${req.agentName} can send back at most ${max.toFixed(6)} SOL${keep ? " (0.01 SOL stays for fees while it holds positions)" : ""}`);
    const { blockhash } = await this.d.rpc.latestBlockhash();
    const wd: Withdrawal = {
      id: newId("wd"), userId, at: nowIso(), asset: `SOL ← ${req.agentName}`, mint: null, amount, to: w.address, status: "pending",
      tx: buildSolTransfer({ from: req.address, to: w.address, lamports: BigInt(Math.floor(amount * 1e9)), blockhash }),
      expiresAt: Date.now() + 60_000, feeSol: WITHDRAW_FEE_SOL, createsAccountSol: 0, from: req.address, agent: { id: req.agentId, direction: "withdraw" },
    };
    this.pendingWithdrawals.set(wd.id, wd);
    const { tx: _t, userId: _u, ...pub } = wd;
    return pub;
  }

  /** One transfer from the real wallet to several of the user's own accounts (funding launch wallets). */
  async prepareMultiFunding(userId: string, hasPasskey: boolean, to: { address: string; sol: number }[], label: string) {
    this.must(userId, hasPasskey);
    const w = this.d.wallets.get(userId);
    if (!w) throw new Error("You don't have a real wallet yet");
    const total = to.reduce((x, t) => x + t.sol, 0);
    const sol = await this.d.rpc.solBalance(w.address);
    if (sol < total + WITHDRAW_FEE_SOL + this.cfg.reserveSol) throw new Error(`Not enough SOL: this needs ${total.toFixed(4)} SOL plus fees, you have ${sol.toFixed(4)}`);
    const { blockhash } = await this.d.rpc.latestBlockhash();
    const wd: Withdrawal = {
      id: newId("wd"), userId, at: nowIso(), asset: `SOL → ${label}`, mint: null, amount: total, to: to.map((t) => t.address).join(","), status: "pending",
      tx: buildMultiTransfer({ from: w.address, to: to.map((t) => ({ address: t.address, lamports: BigInt(Math.floor(t.sol * 1e9)) })), blockhash }),
      expiresAt: Date.now() + 60_000, feeSol: WITHDRAW_FEE_SOL, createsAccountSol: 0,
    };
    this.attachPasskeySigning(wd);
    this.pendingWithdrawals.set(wd.id, wd);
    const { tx: _t, userId: _u, ...pub } = wd;
    return pub;
  }

  /** Send an agent's SOL back to the main wallet (after its positions are sold). */
  async sweepAgent(userId: string, address: string) {
    const w = this.d.wallets.get(userId);
    if (!w) throw new Error("No real wallet");
    const sol = await this.d.rpc.solBalance(address);
    const amount = sol - WITHDRAW_FEE_SOL - 0.000001;
    if (amount <= 0) return { sent: 0 };
    const { blockhash } = await this.d.rpc.latestBlockhash();
    const tx = buildSolTransfer({ from: address, to: w.address, lamports: BigInt(Math.floor(amount * 1e9)), blockhash });
    const signed = await this.d.wallets.signSolana(userId, tx, address, { purpose: "agent sweep", enforce: true });
    const signature = await this.d.rpc.send(signed);
    const err = await this.d.rpc.confirm(signature);
    this.d.audit.append(`user:${userId}`, "live.agent_swept", { from: address, amount, signature, error: err });
    if (err) throw new Error(err);
    return { sent: amount, signature, explorer: `https://solscan.io/tx/${signature}` };
  }

  history(userId: string) {
    return [...(this.trades.get(userId) ?? [])].reverse().map((t) => ({ ...t, explorer: t.signature ? `https://solscan.io/tx/${t.signature}` : null }));
  }
}

export function pilotConfigFromEnv(env: Record<string, string | undefined>): PilotConfig {
  return {
    enabled: env.OUTCRY_LIVE_TRADING === "1",
    allowlist: String(env.OUTCRY_LIVE_ALLOWLIST ?? "").split(/[\s,]+/).map((h) => h.replace(/^@/, "").toLowerCase().trim()).filter(Boolean),
    // No caps by default; set these to add a safety limit per buy / per day.
    maxOrderUsd: env.OUTCRY_LIVE_MAX_ORDER_USD ? Number(env.OUTCRY_LIVE_MAX_ORDER_USD) : Infinity,
    maxDailyUsd: env.OUTCRY_LIVE_MAX_DAILY_USD ? Number(env.OUTCRY_LIVE_MAX_DAILY_USD) : Infinity,
    reserveSol: Number(env.OUTCRY_LIVE_RESERVE_SOL ?? 0.01),
    // No per-agent cap unless set: the user decides how much an agent trades.
    maxAgentUsd: env.OUTCRY_LIVE_AGENT_MAX_USD ? Number(env.OUTCRY_LIVE_AGENT_MAX_USD) : undefined,
    maxWallets: env.OUTCRY_LIVE_MAX_WALLETS ? Number(env.OUTCRY_LIVE_MAX_WALLETS) : undefined,
  };
}
