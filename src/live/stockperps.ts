/**
 * Real-money leverage on stocks (and Phoenix's other markets) from the user's Outcry wallet.
 *
 * One order can take several on-chain steps:
 *   1. register  (first time only: opens the user's Phoenix account; Phoenix co-signs)
 *   2. deposit   (USDC from the wallet into the Phoenix account, only what's missing)
 *   3. order     (isolated market order: its own collateral, optional take profit / stop loss)
 * Closing is one order (reduce-only), then the freed USDC goes back to the wallet.
 *
 * Every step is simulated right before it is signed; nothing is sent if the
 * simulation fails. Server-signed wallets: one passkey approval covers all
 * steps of a ticket. Self-custodial wallets: the wallet passkey signs each step.
 */
import { newId, nowIso, type AuditLog } from "../core/infra.js";
import type { TurnkeyWallets } from "../wallet/turnkey.js";
import type { LivePilot } from "./pilot.js";
import type { PerpSide, PerpTrade, RealPerp } from "./perps.js";
import type { PhoenixVenue, PhxMarket } from "./phoenix.js";

export interface TxRpc {
  simulate(base64Tx: string): Promise<string | undefined>;
  send(base64Tx: string): Promise<string>;
  confirm(signature: string, timeoutMs?: number): Promise<string | undefined>;
}

type StepKind = "register" | "deposit" | "order" | "close" | "withdraw";
const LABEL: Record<StepKind, string> = {
  register: "Open your Phoenix trading account (first time only)",
  deposit: "Move USDC into your Phoenix account",
  order: "Place the order",
  close: "Close the position",
  withdraw: "Move the USDC back to your wallet",
};

export interface StockStep {
  kind: StepKind;
  label: string;
  status: "todo" | "done" | "skipped" | "failed";
  signature?: string;
  error?: string;
}

export interface StockTicket {
  id: string;
  userId: string;
  venue: "phoenix";
  kind: "open" | "close" | "withdraw";
  asset: string;
  name: string;
  symbol: string;
  side: PerpSide;
  leverage: number;
  sizeUsd: number;
  collateralUsd: number;
  units: number;
  entryPriceUsd?: number;
  liquidationPriceUsd?: number;
  feeUsd: number;
  depositUsd: number;
  tp?: number;
  sl?: number;
  pct?: number;
  pnlUsd?: number;
  receiveUsd?: number;
  payAsset: "USDC";
  steps: StockStep[];
  expiresAt: number;
  selfCustody: boolean;
  credentialId?: string;
  started?: boolean;
  done?: boolean;
  /** Built transaction waiting for the wallet passkey (self-custody). */
  pending?: { tx: string; body: string };
  result?: ReturnType<LiveStockPerps["finishResult"]>;
}

export class LiveStockPerps {
  private tickets = new Map<string, StockTicket>();
  private busy = new Set<string>();
  private marketCache: { at: number; list: PhxMarket[] } | null = null;
  lastError?: string;

  constructor(
    private d: {
      venue: PhoenixVenue;
      rpc: TxRpc;
      pilot: LivePilot;
      wallets: TurnkeyWallets;
      audit: AuditLog;
      trades: Map<string, PerpTrade[]>;
      /** Who may use it: "on" for everyone with real money, "admins" while it's being verified, "off". */
      mode: () => "on" | "admins" | "off";
      isAdmin: (userId: string) => boolean;
      notify?: (userId: string, text: string) => void;
      onVolume?: (userId: string, usd: number, sizeUsd?: number) => void;
      /** Refuse market orders expected to fill further than this from the mid price. */
      maxSlippagePct?: number;
    },
  ) {}

  allowed(userId: string) {
    const m = this.d.mode();
    return m === "on" || (m === "admins" && this.d.isAdmin(userId));
  }

  private wallet(userId: string, hasPasskey: boolean) {
    if (!this.allowed(userId)) throw Object.assign(new Error("Real-money stock leverage is being tested and opens to everyone soon. You can try it with paper money now."), { status: 403 });
    const r = this.d.pilot.blockedReason(userId, hasPasskey);
    if (r) throw Object.assign(new Error(r), { status: 403 });
    const w = this.d.wallets.get(userId);
    if (!w) throw new Error("Create your real wallet first, then add money to it");
    return w;
  }

  async markets(): Promise<PhxMarket[]> {
    if (!this.marketCache || Date.now() - this.marketCache.at > 60_000) {
      try {
        this.marketCache = { at: Date.now(), list: await this.d.venue.markets() };
        this.lastError = undefined;
      } catch (e) {
        this.lastError = (e as Error).message;
        if (!this.marketCache) throw new Error(`Phoenix is unreachable right now (${this.lastError})`);
      }
    }
    return this.marketCache!.list;
  }

  async stockMarkets() {
    return (await this.markets()).filter((m) => m.kind === "stock" && /active|open|^$/i.test(m.status));
  }

  /** The market for a ticker, or a clear reason there isn't one. */
  async market(ticker: string) {
    const all = await this.markets();
    const t = ticker.toUpperCase();
    const m = all.find((x) => x.ticker === t || x.symbol.toUpperCase() === t);
    if (!m) {
      const stocks = all.filter((x) => x.kind === "stock").map((x) => x.ticker).slice(0, 14);
      throw new Error(`${t} has no leverage market yet. Stocks with real leverage now: ${stocks.join(", ") || "none listed right now"}.`);
    }
    return m;
  }

  async positions(userId: string): Promise<(RealPerp & { venue: "phoenix" })[]> {
    const w = this.d.wallets.get(userId);
    if (!w || !this.allowed(userId)) return [];
    const t = await this.d.venue.trader(w.address);
    return t.positions.map((p) => {
      const equity = Math.max(1e-9, p.collateralUsd || p.valueUsd);
      return {
        venue: "phoenix" as const,
        positionPubkey: `phx:${p.symbol}:${p.subaccount}`,
        asset: p.ticker as never,
        side: p.side,
        leverage: p.valueUsd / equity,
        sizeUsd: p.valueUsd,
        collateralUsd: p.collateralUsd,
        entryPriceUsd: p.entryPriceUsd,
        markPriceUsd: p.markPriceUsd,
        liquidationPriceUsd: p.liquidationPriceUsd ?? 0,
        pnlUsd: p.pnlUsd,
        pnlPct: p.collateralUsd > 0 ? (p.pnlUsd / p.collateralUsd) * 100 : 0,
        tp: null,
        sl: null,
      };
    });
  }

  /** USDC sitting in the Phoenix account (not in any position): can go back to the wallet. */
  async freeUsd(userId: string) {
    const w = this.d.wallets.get(userId);
    if (!w || !this.allowed(userId)) return 0;
    return (await this.d.venue.trader(w.address)).freeUsd;
  }

  private store(t: Omit<StockTicket, "id" | "expiresAt" | "selfCustody" | "credentialId" | "venue" | "payAsset">, w: { custody?: string; credentialId?: string }) {
    const ticket: StockTicket = { ...t, id: newId("sq"), venue: "phoenix", payAsset: "USDC", expiresAt: Date.now() + 60_000, selfCustody: w.custody === "passkey", ...(w.credentialId ? { credentialId: w.credentialId } : {}) };
    this.tickets.set(ticket.id, ticket);
    for (const [k, v] of this.tickets) if (Date.now() - v.expiresAt > 30 * 60_000) this.tickets.delete(k);
    return ticket;
  }

  static view(t: StockTicket) {
    const { pending, result: _r, ...rest } = t;
    return { ...rest, waiting: !!pending };
  }

  async quoteOpen(userId: string, hasPasskey: boolean, req: { asset: string; side: PerpSide; collateralUsd: number; leverage: number; tp?: number; sl?: number }) {
    const w = this.wallet(userId, hasPasskey);
    const m = await this.market(req.asset);
    if (!/active|open|^$/i.test(m.status)) throw new Error(`${m.ticker} isn't trading right now (${m.status}). Try again when the market is open.`);
    if (!(req.collateralUsd >= 10)) throw new Error("Put in at least $10");
    if (!(req.leverage >= 1.1)) throw new Error("Leverage starts at 1.1x");
    if (req.leverage > m.maxLeverage) throw new Error(`Max leverage on ${m.ticker} is ${m.maxLeverage}x`);
    const price = m.priceUsd;
    if (!(price && price > 0)) throw new Error(`No live ${m.ticker} price from Phoenix right now`);
    const up = req.side === "long";
    if (req.tp !== undefined && (up ? req.tp <= price : req.tp >= price)) throw new Error(`Take profit for a ${req.side} must be ${up ? "above" : "below"} $${price.toFixed(2)}`);
    if (req.sl !== undefined && (up ? req.sl >= price : req.sl <= price)) throw new Error(`Stop loss for a ${req.side} must be ${up ? "below" : "above"} $${price.toFixed(2)}`);
    const sizeUsd = req.collateralUsd * req.leverage;
    const units = sizeUsd / price;
    // Thin books: refuse rather than fill far from the price the user saw.
    const fill = await this.d.venue.fillPrice(m.symbol, up ? "buy" : "sell", units);
    const maxSlip = this.d.maxSlippagePct ?? 1.5;
    if (fill.avg === null) throw new Error(`Not enough ${m.ticker} on Phoenix's order book for a $${sizeUsd.toFixed(0)} position right now. Try a smaller size.`);
    const slip = (Math.abs(fill.avg - price) / price) * 100;
    if (slip > maxSlip) throw new Error(`A $${sizeUsd.toFixed(0)} ${m.ticker} order would fill about ${slip.toFixed(1)}% away from the price (the book is thin). Try a smaller size.`);
    const feeUsd = sizeUsd * m.takerFee;
    const trader = await this.d.venue.trader(w.address);
    const needed = req.collateralUsd + feeUsd;
    const depositUsd = Math.max(0, Math.ceil((needed - trader.freeUsd) * 100) / 100);
    if (depositUsd > 0) {
      const pf = await this.d.pilot.portfolio(userId);
      const usdc = Number(pf?.tokens.find((t) => t.symbol === "USDC")?.amount ?? 0);
      if (usdc + 1e-6 < depositUsd) {
        const solPrice = pf && pf.sol > 0 ? pf.solUsd / pf.sol : 0;
        const solSpareUsd = pf ? Math.max(0, pf.sol - 0.02) * solPrice : 0;
        throw Object.assign(new Error(`Stock leverage is paid in USDC: you have $${usdc.toFixed(2)} USDC and this needs $${depositUsd.toFixed(2)}.${solSpareUsd >= depositUsd - usdc ? " You can convert some SOL to USDC in one tap below." : " Tap Add money below."}`), { shortfallUsd: depositUsd - usdc, code: "need_usdc", solSpareUsd });
      }
    }
    const steps: StockStep[] = [
      ...(trader.registered ? [] : [{ kind: "register" as const, label: LABEL.register, status: "todo" as const }]),
      ...(depositUsd > 0 ? [{ kind: "deposit" as const, label: `${LABEL.deposit} ($${depositUsd.toFixed(2)})`, status: "todo" as const }] : []),
      { kind: "order", label: LABEL.order, status: "todo" },
    ];
    const liq = up ? price * (1 - 0.9 / req.leverage) : price * (1 + 0.9 / req.leverage);
    const t = this.store({
      userId, kind: "open", asset: m.ticker, name: m.name, symbol: m.symbol, side: req.side, leverage: req.leverage, sizeUsd, collateralUsd: req.collateralUsd, units,
      entryPriceUsd: fill.avg, liquidationPriceUsd: liq, feeUsd, depositUsd, ...(req.tp !== undefined ? { tp: req.tp } : {}), ...(req.sl !== undefined ? { sl: req.sl } : {}), steps,
    }, w);
    return LiveStockPerps.view(t);
  }

  async quoteClose(userId: string, hasPasskey: boolean, req: { positionPubkey?: string; asset?: string; side?: PerpSide; pct?: number }) {
    const w = this.wallet(userId, hasPasskey);
    const all = await this.positions(userId);
    const sym = req.positionPubkey?.startsWith("phx:") ? req.positionPubkey.split(":")[1] : undefined;
    const match = all.filter((p) => (sym ? p.positionPubkey.split(":")[1] === sym : (!req.asset || p.asset === req.asset.toUpperCase()) && (!req.side || p.side === req.side)));
    if (!match.length) throw new Error(all.length ? "No open stock position matches that" : "You have no open stock leverage positions");
    if (match.length > 1) throw new Error(`Which one? You have ${match.map((p) => `${p.asset} ${p.side}`).join(" and ")}`);
    const p = match[0]!;
    const pct = Math.min(100, Math.max(1, req.pct ?? 100));
    const m = await this.market(p.asset);
    const units = (Math.abs(p.sizeUsd / p.markPriceUsd) * pct) / 100;
    const feeUsd = (p.sizeUsd * pct * m.takerFee) / 100;
    const pnl = (p.pnlUsd * pct) / 100 - feeUsd;
    const t = this.store({
      userId, kind: "close", asset: p.asset, name: m.name, symbol: p.positionPubkey.split(":")[1]!, side: p.side, leverage: p.leverage, sizeUsd: (p.sizeUsd * pct) / 100, collateralUsd: (p.collateralUsd * pct) / 100,
      units, entryPriceUsd: p.entryPriceUsd, feeUsd, depositUsd: 0, pct, pnlUsd: pnl, receiveUsd: Math.max(0, (p.collateralUsd * pct) / 100 + pnl),
      steps: [{ kind: "close", label: LABEL.close, status: "todo" }, { kind: "withdraw", label: LABEL.withdraw, status: "todo" }],
    }, w);
    return LiveStockPerps.view(t);
  }

  /** Move USDC left in the Phoenix account back to the wallet. */
  async quoteWithdraw(userId: string, hasPasskey: boolean) {
    const w = this.wallet(userId, hasPasskey);
    const free = (await this.d.venue.trader(w.address)).freeUsd;
    if (!(free >= 0.01)) throw new Error("Nothing to move back: your Phoenix balance is empty");
    const t = this.store({ userId, kind: "withdraw", asset: "USDC", name: "Phoenix balance", symbol: "", side: "long", leverage: 1, sizeUsd: free, collateralUsd: 0, units: 0, feeUsd: 0, depositUsd: 0, receiveUsd: free, steps: [{ kind: "withdraw", label: LABEL.withdraw, status: "todo" }] }, w);
    return LiveStockPerps.view(t);
  }

  ticketFor(userId: string, id: string) {
    const t = this.tickets.get(id);
    if (!t || t.userId !== userId) throw Object.assign(new Error("Order not found"), { status: 404 });
    return t;
  }

  /** Build the current step's transaction (fresh blockhash). Returns undefined when the step has nothing to do. */
  private async build(t: StockTicket, address: string): Promise<string | undefined> {
    const step = t.steps.find((s) => s.status === "todo")!;
    const v = this.d.venue;
    switch (step.kind) {
      case "register":
        return v.registerTx(address);
      case "deposit":
        return v.depositTx(address, t.depositUsd);
      case "order":
        return (await v.orderTx({ authority: address, symbol: t.symbol, side: t.side === "long" ? "buy" : "sell", units: t.units, collateralUsd: t.collateralUsd, ...(t.tp ? { tp: t.tp } : {}), ...(t.sl ? { sl: t.sl } : {}) })).tx;
      case "close":
        return (await v.orderTx({ authority: address, symbol: t.symbol, side: t.side === "long" ? "sell" : "buy", units: t.units, reduceOnly: true })).tx;
      case "withdraw": {
        const free = (await v.trader(address)).freeUsd;
        // Leave dust: rounding on Phoenix's side can make an exact full withdrawal fail.
        const amount = Math.floor((t.kind === "withdraw" ? Math.min(free, t.receiveUsd ?? free) : free) * 100) / 100;
        if (amount < 0.01) return undefined;
        t.receiveUsd = amount;
        return v.withdrawTx(address, amount);
      }
    }
  }

  /** Simulate, then send a signed transaction (register goes through Phoenix, which co-signs). */
  private async submit(t: StockTicket, step: StockStep, address: string, signed: string) {
    const sig = step.kind === "register" ? await this.d.venue.sendRegister(signed, address) : await this.d.rpc.send(signed);
    step.signature = sig;
    const err = await this.d.rpc.confirm(sig);
    if (err) throw new Error(err);
    step.status = "done";
  }

  private async check(tx: string, step: StockStep) {
    const why = await this.d.rpc.simulate(tx);
    if (why) throw new Error(`Stopped before sending: the "${step.label}" step would fail (${why}). Nothing was sent for this step.`);
  }

  private finishResult(t: StockTicket, ok: boolean, error?: string) {
    return { done: true as const, status: ok ? ("sent" as const) : ("failed" as const), error: error ?? null, ticket: LiveStockPerps.view(t), note: this.afterNote(t, ok) };
  }

  private finish(t: StockTicket, error?: string) {
    if (t.done && t.result) return t.result;
    t.done = true;
    t.pending = undefined;
    const failed = t.steps.find((s) => s.status === "failed");
    const ok = !error && !failed;
    const mainStep = t.steps.find((s) => s.kind === "order" || s.kind === "close" || s.kind === "withdraw");
    const trade: PerpTrade = { id: newId("pt"), at: nowIso(), kind: t.kind === "close" ? "close" : "open", asset: t.asset as never, side: t.side, sizeUsd: t.sizeUsd, collateralUsd: t.collateralUsd, leverage: t.leverage, ...(t.pnlUsd !== undefined ? { pnlUsd: t.pnlUsd } : {}), status: ok ? "sent" : "failed", ...(mainStep?.signature ? { signature: mainStep.signature } : {}), ...(error ? { error } : {}) };
    if (t.kind !== "withdraw") this.d.trades.set(t.userId, [...(this.d.trades.get(t.userId) ?? []), trade].slice(-300));
    if (ok && t.kind === "open") this.d.onVolume?.(t.userId, t.collateralUsd, t.sizeUsd);
    const what = t.kind === "withdraw" ? `MOVED $${(t.receiveUsd ?? 0).toFixed(2)} back to your wallet` : `${t.kind === "open" ? "OPENED" : "CLOSED"} ${t.asset} ${t.side.toUpperCase()} ${t.leverage.toFixed(1)}x · $${t.sizeUsd.toFixed(2)}`;
    this.d.notify?.(t.userId, ok ? `✅ ${what}` : `⚠️ ${what} failed: ${error}`);
    this.d.audit.append(`user:${t.userId}`, ok ? "live.stockperp_done" : "live.stockperp_failed", { ticket: t.id, kind: t.kind, asset: t.asset, side: t.side, sizeUsd: t.sizeUsd, steps: t.steps.map((s) => `${s.kind}:${s.status}${s.signature ? `:${s.signature}` : ""}`), error });
    t.result = this.finishResult(t, ok, error);
    return t.result;
  }

  /** What the user should know when a ticket ends half-way. */
  private afterNote(t: StockTicket, ok: boolean) {
    if (ok) return t.kind === "close" && t.steps.find((s) => s.kind === "withdraw")?.status === "skipped" ? "Closed. Nothing was left to move back." : null;
    const dep = t.steps.find((s) => s.kind === "deposit" && s.status === "done");
    const closed = t.steps.find((s) => s.kind === "close" && s.status === "done");
    if (dep || closed) return "Your USDC is safe in your Phoenix balance. Use “Move to wallet” in Leverage to bring it back, or place the order again.";
    return null;
  }

  /**
   * Advance a ticket. Server-signed wallets: pass the passkey approval once; every
   * step runs. Self-custodial wallets: call with no stamp to get the next request to
   * sign with the wallet passkey, then again with its stamp; repeat until done.
   */
  async step(userId: string, hasPasskey: boolean, id: string, auth: { approval?: string; stamp?: string }) {
    const w = this.wallet(userId, hasPasskey);
    const t = this.ticketFor(userId, id);
    if (t.done) return this.finish(t);
    if (!t.started && Date.now() > t.expiresAt) throw new Error("This quote expired, ask again for a fresh one");
    if (this.busy.has(userId)) throw new Error("Another order is still being sent");
    this.busy.add(userId);
    try {
      if (!t.selfCustody) {
        if (!auth.approval) throw new Error("Approve with your passkey");
        t.started = true;
        while (t.steps.some((s) => s.status === "todo")) {
          const step = t.steps.find((s) => s.status === "todo")!;
          try {
            const tx = await this.build(t, w.address);
            if (!tx) { step.status = "skipped"; continue; }
            await this.check(tx, step);
            await this.submit(t, step, w.address, await this.d.wallets.signSolana(userId, tx, undefined, { purpose: "phoenix" }));
          } catch (e) {
            step.status = "failed";
            step.error = (e as Error).message.slice(0, 300);
            return this.finish(t, step.error);
          }
        }
        return this.finish(t);
      }
      // Self-custodial: one wallet-passkey signature per step.
      if (t.pending) {
        if (!auth.stamp) return this.needStamp(t);
        const step = t.steps.find((s) => s.status === "todo")!;
        try {
          const signed = await this.d.wallets.submitStampedSign(userId, t.pending.body, auth.stamp, { purpose: "phoenix" });
          t.pending = undefined;
          await this.submit(t, step, w.address, signed);
        } catch (e) {
          step.status = "failed";
          step.error = (e as Error).message.slice(0, 300);
          return this.finish(t, step.error);
        }
      }
      while (t.steps.some((s) => s.status === "todo")) {
        const step = t.steps.find((s) => s.status === "todo")!;
        try {
          const tx = await this.build(t, w.address);
          if (!tx) { step.status = "skipped"; continue; }
          await this.check(tx, step);
          t.started = true;
          t.pending = { tx, body: this.d.wallets.signBody(userId, tx) };
          return this.needStamp(t);
        } catch (e) {
          step.status = "failed";
          step.error = (e as Error).message.slice(0, 300);
          return this.finish(t, step.error);
        }
      }
      return this.finish(t);
    } finally {
      this.busy.delete(userId);
    }
  }

  private needStamp(t: StockTicket) {
    const i = t.steps.findIndex((s) => s.status === "todo");
    return { done: false as const, needStamp: { body: t.pending!.body, credentialId: t.credentialId }, step: i + 1, steps: t.steps.length, label: t.steps[i]!.label, ticket: LiveStockPerps.view(t) };
  }
}

export function stockModeFromEnv(env: Record<string, string | undefined>): "on" | "admins" | "off" {
  const v = (env.OUTCRY_STOCK_LEVERAGE ?? "admins").trim().toLowerCase();
  return v === "on" || v === "off" ? v : "admins";
}
