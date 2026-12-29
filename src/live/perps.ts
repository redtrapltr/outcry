/**
 * Leverage trading (perpetual futures) on SOL, BTC and ETH.
 *
 * Real money: Jupiter Perps (perps-api.jup.ag/v2) builds the transaction, the user's
 * Outcry wallet signs it after a passkey approval (or the wallet passkey itself for
 * self-custodial wallets), and Jupiter's keepers fill it at the oracle price.
 * Profits and closed collateral come back as USDC.
 *
 * Paper: the same mechanics simulated against live prices, with Jupiter's fee
 * schedule and liquidations, so people can practise first.
 */
import { appendFee, treasuryUsdcAccount, type PerpsFeeConfig } from "./fees.js";
import { newId, nowIso, type AuditLog } from "../core/infra.js";
import type { UserStore } from "../core/users.js";
import type { TurnkeyWallets } from "../wallet/turnkey.js";
import type { LivePilot } from "./pilot.js";

export const PERP_ASSETS = {
  SOL: { mint: "So11111111111111111111111111111111111111112", name: "Solana" },
  BTC: { mint: "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh", name: "Bitcoin" },
  ETH: { mint: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs", name: "Ethereum" },
} as const;
export type PerpAsset = keyof typeof PERP_ASSETS;
export type PerpSide = "long" | "short";

/** Jupiter Perps fees (base open/close fee 0.06% of size) and our estimate of the hourly borrow fee. */
export const OPEN_FEE = 0.0006;
export const CLOSE_FEE = 0.0006;
export const BORROW_PER_HOUR = 0.00005;
/** A position is liquidated when what's left of the collateral falls to this share of its size. */
export const MAINTENANCE = 0.002;
export const MIN_COLLATERAL_USD = 10;
const TICKET_TTL_MS = 40_000;

/** Stocks with paper leverage (real stock leverage needs another venue): capped like stock perps elsewhere. */
export const STOCK_MAX_LEVERAGE = 20;
/** Jupiter Perps' own ceiling on SOL, BTC and ETH. */
export const VENUE_MAX_LEVERAGE = 250;
export const STOCK_NAMES: Record<string, string> = { NVIDIA: "NVDA", TESLA: "TSLA", APPLE: "AAPL", MICROSOFT: "MSFT", GOOGLE: "GOOGL", ALPHABET: "GOOGL", AMAZON: "AMZN", META: "META", FACEBOOK: "META", NETFLIX: "NFLX", PALANTIR: "PLTR", COINBASE: "COIN", MICROSTRATEGY: "MSTR", STRATEGY: "MSTR", ROBINHOOD: "HOOD", AMD: "AMD", INTEL: "INTC" };

/** Paper leverage: SOL/BTC/ETH, or any stock the market prices (NVDA, "nvidia", "NVDAx"). */
export function paperAsset(s: unknown, isStock: (ticker: string) => boolean): string | undefined {
  const crypto = perpAsset(s);
  if (crypto) return crypto;
  const raw = String(s ?? "").trim().toUpperCase().replace(/^\$/, "");
  for (const c of [STOCK_NAMES[raw], raw, raw.replace(/(X|ON)$/, "")]) if (c && /^[A-Z.]{1,6}$/.test(c) && isStock(c)) return c;
  return undefined;
}

export function perpAsset(s: unknown): PerpAsset | undefined {
  const k = String(s ?? "").trim().toUpperCase().replace(/^\$/, "");
  const m: Record<string, PerpAsset> = { SOL: "SOL", SOLANA: "SOL", BTC: "BTC", BITCOIN: "BTC", WBTC: "BTC", XBT: "BTC", ETH: "ETH", ETHEREUM: "ETH", ETHER: "ETH" };
  return m[k];
}

/** Price at which a position is liquidated (ignores borrow fees, which move it closer over time). */
export function liquidationPrice(side: PerpSide, entry: number, collateralUsd: number, sizeUsd: number) {
  const room = (collateralUsd - sizeUsd * CLOSE_FEE - sizeUsd * MAINTENANCE) / sizeUsd;
  return side === "long" ? Math.max(0, entry * (1 - room)) : entry * (1 + room);
}

export function pnlUsd(side: PerpSide, entry: number, mark: number, sizeUsd: number) {
  const move = (mark - entry) / entry;
  return sizeUsd * (side === "long" ? move : -move);
}

export function checkOrder(req: { collateralUsd: number; leverage: number; tp?: number; sl?: number; side: PerpSide }, maxLeverage: number, price: number) {
  if (!(req.collateralUsd >= MIN_COLLATERAL_USD)) throw new Error(`Put in at least $${MIN_COLLATERAL_USD}`);
  if (!(req.leverage >= 1.1)) throw new Error("Leverage starts at 1.1x");
  if (req.leverage > maxLeverage) throw new Error(`Max leverage on this market is ${maxLeverage}x`);
  const up = req.side === "long";
  if (req.tp !== undefined && (up ? req.tp <= price : req.tp >= price)) throw new Error(`Take profit for a ${req.side} must be ${up ? "above" : "below"} the current price ($${price.toFixed(2)})`);
  if (req.sl !== undefined && (up ? req.sl >= price : req.sl <= price)) throw new Error(`Stop loss for a ${req.side} must be ${up ? "below" : "above"} the current price ($${price.toFixed(2)})`);
}

// ---------------------------------------------------------------------------
// Paper
// ---------------------------------------------------------------------------

export interface PaperPerp {
  id: string;
  asset: string;
  side: PerpSide;
  collateralUsd: number;
  leverage: number;
  sizeUsd: number;
  entryPriceUsd: number;
  liquidationPriceUsd: number;
  openFeeUsd: number;
  openedAt: string;
  tp?: number;
  sl?: number;
}

export interface PaperPerpClose {
  id: string;
  asset: string;
  side: PerpSide;
  sizeUsd: number;
  leverage: number;
  entryPriceUsd: number;
  exitPriceUsd: number;
  pnlUsd: number;
  feesUsd: number;
  reason: "closed" | "take_profit" | "stop_loss" | "liquidated";
  at: string;
}

export class PaperPerps {
  constructor(
    /** The cash balances an owner trades from (a user's paper wallet, or an agent's own wallet). */
    private wallet: (ownerId: string) => Record<string, number>,
    private price: (asset: string) => number | undefined,
    /** ownerId -> open positions; ownerId -> closed ones (persisted by the caller). */
    readonly open: Map<string, PaperPerp[]>,
    readonly closed: Map<string, PaperPerpClose[]>,
    /** Max leverage for an asset. */
    readonly maxFor: (asset: string) => number,
    private onClose?: (ownerId: string, c: PaperPerpClose) => void,
  ) {}

  private mark(asset: string) {
    const p = this.price(asset);
    if (!(p && p > 0)) throw new Error(`No live ${asset} price right now, try again in a moment`);
    return p;
  }

  openPosition(userId: string, req: { asset: string; side: PerpSide; collateralUsd: number; leverage: number; tp?: number; sl?: number }): PaperPerp {
    const entry = this.mark(req.asset);
    checkOrder(req, this.maxFor(req.asset), entry);
    const u = { balances: this.wallet(userId) };
    const sizeUsd = req.collateralUsd * req.leverage;
    const fee = sizeUsd * OPEN_FEE;
    const cash = u.balances.USDC ?? 0;
    if (cash + 1e-9 < req.collateralUsd + fee) throw new Error(`You have $${cash.toFixed(2)} paper USDC; this needs $${(req.collateralUsd + fee).toFixed(2)} (collateral + open fee)`);
    u.balances.USDC = cash - req.collateralUsd - fee;
    const p: PaperPerp = {
      id: newId("pp"),
      asset: req.asset,
      side: req.side,
      collateralUsd: req.collateralUsd,
      leverage: req.leverage,
      sizeUsd,
      entryPriceUsd: entry,
      liquidationPriceUsd: liquidationPrice(req.side, entry, req.collateralUsd, sizeUsd),
      openFeeUsd: fee,
      openedAt: nowIso(),
      ...(req.tp !== undefined ? { tp: req.tp } : {}),
      ...(req.sl !== undefined ? { sl: req.sl } : {}),
    };
    this.open.set(userId, [...(this.open.get(userId) ?? []), p]);
    return p;
  }

  private borrow(p: PaperPerp, now: number, sizeUsd = p.sizeUsd) {
    return sizeUsd * BORROW_PER_HOUR * Math.max(0, (now - Date.parse(p.openedAt)) / 3_600_000);
  }

  view(userId: string, now = Date.now()) {
    return (this.open.get(userId) ?? []).map((p) => {
      const mark = this.price(p.asset) ?? p.entryPriceUsd;
      const fees = this.borrow(p, now) + p.sizeUsd * CLOSE_FEE;
      const pnl = pnlUsd(p.side, p.entryPriceUsd, mark, p.sizeUsd) - fees;
      return { ...p, markPriceUsd: mark, pnlUsd: pnl, pnlPct: (pnl / p.collateralUsd) * 100, valueUsd: Math.max(0, p.collateralUsd + pnl) };
    });
  }

  /** Close `pct` percent of a position at the current price. */
  closePosition(userId: string, id: string, pct = 100, reason: PaperPerpClose["reason"] = "closed", at?: number, now = Date.now()): PaperPerpClose {
    const list = this.open.get(userId) ?? [];
    const p = list.find((x) => x.id === id);
    if (!p) throw new Error("Position not found (it may be closed already)");
    const exit = at ?? this.mark(p.asset);
    const f = Math.min(100, Math.max(1, pct)) / 100;
    const size = p.sizeUsd * f, coll = p.collateralUsd * f;
    const fees = size * CLOSE_FEE + this.borrow(p, now, size);
    const gross = pnlUsd(p.side, p.entryPriceUsd, exit, size);
    // You can't lose more than the collateral.
    const back = reason === "liquidated" ? 0 : Math.max(0, coll + gross - fees);
    const u = { balances: this.wallet(userId) };
    u.balances.USDC = (u.balances.USDC ?? 0) + back;
    const c: PaperPerpClose = { id: p.id, asset: p.asset, side: p.side, sizeUsd: size, leverage: p.leverage, entryPriceUsd: p.entryPriceUsd, exitPriceUsd: exit, pnlUsd: back - coll, feesUsd: fees, reason, at: nowIso() };
    if (f >= 0.999) this.open.set(userId, list.filter((x) => x !== p));
    else Object.assign(p, { sizeUsd: p.sizeUsd - size, collateralUsd: p.collateralUsd - coll });
    const hist = [...(this.closed.get(userId) ?? []), c].slice(-200);
    this.closed.set(userId, hist);
    this.onClose?.(userId, c);
    return c;
  }

  /** Check every open position against take profit, stop loss and liquidation. */
  tick(now = Date.now()) {
    const out: { userId: string; close: PaperPerpClose }[] = [];
    for (const [userId, list] of this.open) {
      for (const p of [...list]) {
        const mark = this.price(p.asset);
        if (!(mark && mark > 0)) continue;
        const up = p.side === "long";
        const equity = p.collateralUsd + pnlUsd(p.side, p.entryPriceUsd, mark, p.sizeUsd) - this.borrow(p, now) - p.sizeUsd * CLOSE_FEE;
        let reason: PaperPerpClose["reason"] | undefined;
        if (equity <= p.sizeUsd * MAINTENANCE) reason = "liquidated";
        else if (p.sl !== undefined && (up ? mark <= p.sl : mark >= p.sl)) reason = "stop_loss";
        else if (p.tp !== undefined && (up ? mark >= p.tp : mark <= p.tp)) reason = "take_profit";
        if (reason) out.push({ userId, close: this.closePosition(userId, p.id, 100, reason, mark, now) });
      }
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Real money: Jupiter Perps
// ---------------------------------------------------------------------------

/** micro-USD strings (Jupiter's unit) to dollars. */
const micro = (v: unknown) => Number(v ?? 0) / 1e6;

export interface PerpsApi {
  positions(walletAddress: string): Promise<{ dataList: Record<string, string | number | unknown[]>[] }>;
  increase(req: Record<string, unknown>): Promise<{ positionPubkey: string; serializedTxBase64: string; quote: Record<string, string> }>;
  decrease(req: Record<string, unknown>): Promise<{ positionPubkey: string; serializedTxBase64: string; quote: Record<string, string> }>;
  execute(req: { action: string; serializedTxBase64: string }): Promise<{ action: string; txid: string }>;
}

export function jupiterPerpsApi(apiKey?: string, base = "https://perps-api.jup.ag/v2"): PerpsApi {
  const headers: Record<string, string> = { "content-type": "application/json", ...(apiKey ? { "x-api-key": apiKey } : {}) };
  const call = async <T>(path: string, init?: RequestInit): Promise<T> => {
    const r = await fetch(`${base}/${path}`, { ...init, headers, signal: AbortSignal.timeout(15_000) });
    const text = await r.text();
    if (!r.ok) {
      let msg = text.slice(0, 200);
      try {
        const j = JSON.parse(text) as { error?: string; message?: string };
        msg = j.error ?? j.message ?? msg;
      } catch {}
      throw new Error(`Jupiter Perps: ${msg || r.status}`);
    }
    return JSON.parse(text) as T;
  };
  return {
    positions: (w) => call(`positions?walletAddress=${encodeURIComponent(w)}`),
    increase: (req) => call("positions/increase", { method: "POST", body: JSON.stringify(req) }),
    decrease: (req) => call("positions/decrease", { method: "POST", body: JSON.stringify(req) }),
    execute: (req) => call("transaction/execute", { method: "POST", body: JSON.stringify(req) }),
  };
}

export interface OpenReq { asset: PerpAsset; side: PerpSide; collateralUsd: number; leverage: number; tp?: number; sl?: number }

export interface RealPerp {
  positionPubkey: string;
  asset: PerpAsset;
  side: PerpSide;
  leverage: number;
  sizeUsd: number;
  collateralUsd: number;
  entryPriceUsd: number;
  markPriceUsd: number;
  liquidationPriceUsd: number;
  pnlUsd: number;
  pnlPct: number;
  tp: number | null;
  sl: number | null;
}

export interface PerpTicket {
  id: string;
  userId: string;
  kind: "open" | "close";
  asset: PerpAsset;
  side: PerpSide;
  leverage: number;
  sizeUsd: number;
  collateralUsd: number;
  /** Open: what the collateral is paid with. */
  payAsset?: "USDC" | "SOL";
  payAmount?: number;
  entryPriceUsd?: number;
  liquidationPriceUsd?: number;
  feeUsd: number;
  tp?: number;
  sl?: number;
  /** Close: share of the position, PnL after fees, and the USDC coming back. */
  pct?: number;
  pnlUsd?: number;
  receiveUsd?: number;
  positionPubkey: string;
  expiresAt: number;
  /** Self-custodial wallets: the Turnkey request the wallet passkey stamps. */
  turnkey?: { body: string; credentialId?: string };
  /** Outcry's fee on this open, paid to the treasury in the same transaction (included in feeUsd). */
  outcryFeeUsd?: number;
  /** The part of it sent straight to the WOODENG buyback wallet. */
  buybackFeeUsd?: number;
  used?: boolean;
  tx: string;
}

export interface PerpTrade {
  id: string;
  at: string;
  kind: "open" | "close";
  asset: PerpAsset;
  side: PerpSide;
  sizeUsd: number;
  collateralUsd: number;
  leverage: number;
  pnlUsd?: number;
  status: "sent" | "failed";
  signature?: string;
  error?: string;
}

export class LivePerps {
  private tickets = new Map<string, PerpTicket>();
  private busy = new Set<string>();

  constructor(
    private d: {
      api: PerpsApi;
      pilot: LivePilot;
      wallets: TurnkeyWallets;
      users: UserStore;
      audit: AuditLog;
      price: (asset: PerpAsset) => number | undefined;
      /** userId -> history (persisted by the caller). */
      trades: Map<string, PerpTrade[]>;
      maxLeverage: number;
      notify?: (userId: string, text: string) => void;
      onVolume?: (userId: string, usd: number, fee?: { usd: number; buybackPaid: boolean }) => void;
      /** Outcry's fee on opens (off when unset). */
      fee?: PerpsFeeConfig & { resolveAlt: (table: string) => Promise<string[]>; buybackWallet?: () => string | null; buybackShare?: number };
      /** Fallback broadcast if Jupiter won't relay a transaction that carries the fee. */
      rpc?: { send(base64Tx: string): Promise<string> };
    },
  ) {}

  private wallet(userId: string, hasPasskey: boolean) {
    const r = this.d.pilot.blockedReason(userId, hasPasskey);
    if (r) throw Object.assign(new Error(r), { status: 403 });
    const w = this.d.wallets.get(userId);
    if (!w) throw new Error("Create your real wallet first, then add money to it");
    return w;
  }

  async positions(userId: string): Promise<RealPerp[]> {
    const w = this.d.wallets.get(userId);
    return w ? this.positionsAt(w.address) : [];
  }

  /** Open positions of one address (the main wallet or an agent's account). */
  async positionsAt(address: string): Promise<RealPerp[]> {
    const r = await this.d.api.positions(address);
    return (r.dataList ?? []).flatMap((p) => {
      const asset = perpAsset(p.asset);
      if (!asset) return [];
      const tpsl = (Array.isArray(p.tpslRequests) ? p.tpslRequests : []) as { requestType?: string; triggerPriceUsd?: string | null }[];
      const trig = (t: string) => {
        const x = tpsl.find((q) => q.requestType === t)?.triggerPriceUsd;
        return x ? micro(x) : null;
      };
      return [{
        positionPubkey: String(p.positionPubkey),
        asset,
        side: String(p.side).toLowerCase() === "short" ? "short" : "long",
        leverage: Number(p.leverage),
        sizeUsd: micro(p.sizeUsd),
        collateralUsd: micro(p.collateralUsd),
        entryPriceUsd: micro(p.entryPriceUsd),
        markPriceUsd: micro(p.markPriceUsd),
        liquidationPriceUsd: micro(p.liquidationPriceUsd),
        pnlUsd: micro(p.pnlAfterFeesUsd),
        pnlPct: Number(p.pnlAfterFeesPct),
        tp: trig("tp"),
        sl: trig("sl"),
      } satisfies RealPerp];
    });
  }

  private store(t: Omit<PerpTicket, "id" | "expiresAt">, custody?: { custody?: string; credentialId?: string }) {
    const id = newId("pq");
    const ticket: PerpTicket = { ...t, id, expiresAt: Date.now() + TICKET_TTL_MS };
    if (custody?.custody === "passkey") ticket.turnkey = { body: this.d.wallets.signBody(t.userId, t.tx), credentialId: custody.credentialId };
    this.tickets.set(id, ticket);
    for (const [k, v] of this.tickets) if (Date.now() - v.expiresAt > 10 * 60_000) this.tickets.delete(k);
    return ticket;
  }

  /** What the UI shows: everything but the raw transaction. */
  static view(t: PerpTicket) {
    const { tx: _tx, ...rest } = t;
    return rest;
  }

  async quoteOpen(userId: string, hasPasskey: boolean, req: OpenReq) {
    const w = this.wallet(userId, hasPasskey);
    // Pay with USDC when there's enough, otherwise SOL (keeping some for network fees).
    const pf = await this.d.pilot.portfolio(userId);
    const usdc = Number(pf?.tokens.find((t) => t.symbol === "USDC")?.amount ?? 0);
    const solPrice = pf && pf.sol > 0 ? pf.solUsd / pf.sol : (this.d.price("SOL") ?? 0);
    const t = this.store(await this.prepareOpen(userId, w.address, req, { usdc, sol: pf?.sol ?? 0, solPrice }), w);
    return LivePerps.view(t);
  }

  /** Build an open from `address` (the main wallet or an agent's account) and check it matches the order. */
  private async prepareOpen(userId: string, address: string, req: OpenReq, bal: { usdc: number; sol: number; solPrice: number }): Promise<Omit<PerpTicket, "id" | "expiresAt">> {
    const price = this.d.price(req.asset);
    if (!(price && price > 0)) throw new Error(`No live ${req.asset} price right now, try again in a moment`);
    checkOrder(req, this.d.maxLeverage, price);
    const { usdc, solPrice } = bal;
    const solSpare = Math.max(0, bal.sol - 0.01) * solPrice;
    let payAsset: "USDC" | "SOL", payAmount: number, raw: string;
    const ourFee = this.d.fee ? req.collateralUsd * req.leverage * (this.d.fee.bps / 10_000) : 0;
    const need = req.collateralUsd * (1 + req.leverage * OPEN_FEE) + ourFee;
    if (usdc + 1e-6 >= req.collateralUsd + ourFee) {
      payAsset = "USDC"; payAmount = req.collateralUsd; raw = String(Math.round(req.collateralUsd * 1e6));
    } else if (solPrice > 0 && solSpare >= req.collateralUsd + ourFee) {
      payAsset = "SOL"; payAmount = req.collateralUsd / solPrice; raw = String(Math.round(payAmount * 1e9));
    } else {
      const have = Math.max(usdc, solSpare);
      throw Object.assign(new Error(`Not enough money in your real wallet yet: you have $${have.toFixed(2)} free and this needs $${need.toFixed(2)}. Tap Add money below, then ask again.`), { shortfallUsd: need - have });
    }
    const tpsl = [
      ...(req.tp !== undefined ? [{ receiveToken: "USDC", triggerPrice: String(Math.round(req.tp * 1e6)), requestType: "tp" }] : []),
      ...(req.sl !== undefined ? [{ receiveToken: "USDC", triggerPrice: String(Math.round(req.sl * 1e6)), requestType: "sl" }] : []),
    ];
    const r = await this.d.api.increase({ asset: req.asset, inputToken: payAsset, inputTokenAmount: raw, side: req.side, maxSlippageBps: "200", leverage: String(req.leverage), walletAddress: address, ...(tpsl.length ? { tpsl } : {}) });
    const q = r.quote ?? {};
    const sizeUsd = micro(q.sizeUsdDelta);
    const expected = req.collateralUsd * req.leverage;
    // Never sign something that doesn't match what the user asked for.
    if (!r.serializedTxBase64 || !(sizeUsd > 0) || Math.abs(sizeUsd - expected) / expected > 0.15) throw new Error("Jupiter's quote didn't match this order, so nothing was prepared. Try again.");
    // Outcry's fee rides in the same transaction, so there's still one approval.
    let tx = r.serializedTxBase64, outcryFeeUsd: number | undefined, buybackFeeUsd: number | undefined;
    if (this.d.fee && ourFee >= 0.01) {
      // Crypto fees: half goes straight to the buyback wallet; the rest (referrer + team) to the treasury.
      const bbWallet = this.d.fee.buybackWallet?.() ?? null, bbShare = bbWallet ? (this.d.fee.buybackShare ?? 0.5) : 0;
      const raw = (usd: number) => (payAsset === "USDC" ? BigInt(Math.round(usd * 1e6)) : BigInt(Math.round((usd / solPrice) * 1e9)));
      const fee = { payer: address, asset: payAsset, resolveAlt: this.d.fee.resolveAlt };
      let withFee = await appendFee(tx, { ...fee, treasury: this.d.fee.treasury, amountRaw: raw(ourFee * (1 - bbShare)) }).catch(() => null);
      if (withFee && bbShare > 0) {
        const both = await appendFee(withFee, { ...fee, treasury: bbWallet!, amountRaw: raw(ourFee * bbShare) }).catch(() => null);
        if (both) { withFee = both; buybackFeeUsd = Math.round(ourFee * bbShare * 100) / 100; }
        else { withFee = await appendFee(tx, { ...fee, treasury: this.d.fee.treasury, amountRaw: raw(ourFee) }).catch(() => null); }
      }
      if (withFee) { tx = withFee; outcryFeeUsd = Math.round(ourFee * 100) / 100; }
      else this.d.audit.append(`user:${userId}`, "live.perp_fee_skipped", { asset: req.asset, feeUsd: ourFee });
    }
    return {
      userId, kind: "open", asset: req.asset, side: req.side, leverage: Number(q.leverage) || req.leverage, sizeUsd, collateralUsd: req.collateralUsd,
      payAsset, payAmount, entryPriceUsd: micro(q.averagePriceUsd) || price, liquidationPriceUsd: micro(q.liquidationPriceUsd),
      feeUsd: micro(q.openFeeUsd) + micro(q.priceImpactFeeUsd) + (outcryFeeUsd ?? 0), ...(outcryFeeUsd ? { outcryFeeUsd } : {}), ...(buybackFeeUsd ? { buybackFeeUsd } : {}), ...(req.tp !== undefined ? { tp: req.tp } : {}), ...(req.sl !== undefined ? { sl: req.sl } : {}),
      positionPubkey: r.positionPubkey, tx,
    };
  }

  // -------------------------------------------------------------------------
  // Real-money leverage agents: they trade from their own account, signed by Outcry within the
  // caps the server sets (the user approved the agent going live with real money).
  // -------------------------------------------------------------------------

  private agentAccount(userId: string, address: string) {
    const w = this.d.wallets.get(userId);
    if (!w || !w.agentAccounts?.some((x) => x.address === address)) throw new Error("Not one of this user's agent accounts");
    return w;
  }

  async agentOpen(userId: string, address: string, req: OpenReq, bal: { usdc: number; sol: number }) {
    this.agentAccount(userId, address);
    const solPrice = this.d.price("SOL") ?? 0;
    const t = await this.prepareOpen(userId, address, req, { ...bal, solPrice });
    const trade = await this.broadcast(userId, { ...t, id: newId("pk"), expiresAt: Date.now() + 60_000 }, address, "agent");
    return { trade, sizeUsd: t.sizeUsd, liquidationPriceUsd: t.liquidationPriceUsd ?? 0, entryPriceUsd: t.entryPriceUsd ?? 0, positionPubkey: t.positionPubkey, outcryFeeUsd: t.outcryFeeUsd };
  }

  async agentClose(userId: string, address: string, positionPubkey: string) {
    this.agentAccount(userId, address);
    const p = (await this.positionsAt(address)).find((x) => x.positionPubkey === positionPubkey);
    if (!p) throw new Error("That position is already closed");
    const r = await this.d.api.decrease({ positionPubkey, receiveToken: "USDC", maxSlippageBps: "200", entirePosition: true });
    if (!r.serializedTxBase64) throw new Error("Jupiter didn't return a close transaction");
    const q = r.quote ?? {};
    return this.broadcast(userId, {
      id: newId("pk"), expiresAt: Date.now() + 60_000, userId, kind: "close", asset: p.asset, side: p.side, leverage: p.leverage, sizeUsd: p.sizeUsd, collateralUsd: p.collateralUsd,
      pct: 100, pnlUsd: micro(q.pnlAfterFeesUsd), receiveUsd: micro(q.transferAmountUsd), feeUsd: micro(q.totalFeeUsd), entryPriceUsd: p.entryPriceUsd, positionPubkey, tx: r.serializedTxBase64,
    }, address, "agent");
  }

  async quoteClose(userId: string, hasPasskey: boolean, req: { positionPubkey?: string; asset?: PerpAsset; side?: PerpSide; pct?: number }) {
    const w = this.wallet(userId, hasPasskey);
    const all = await this.positions(userId);
    const match = all.filter((p) => (req.positionPubkey ? p.positionPubkey === req.positionPubkey : (!req.asset || p.asset === req.asset) && (!req.side || p.side === req.side)));
    if (!match.length) throw new Error(all.length ? "No open position matches that" : "You have no open leverage positions");
    if (match.length > 1) throw new Error(`Which one? You have ${match.map((p) => `${p.asset} ${p.side}`).join(" and ")}`);
    const p = match[0]!;
    const pct = Math.min(100, Math.max(1, req.pct ?? 100));
    const r = await this.d.api.decrease({ positionPubkey: p.positionPubkey, receiveToken: "USDC", maxSlippageBps: "200", ...(pct >= 100 ? { entirePosition: true } : { sizeUsdDelta: String(Math.round(p.sizeUsd * (pct / 100) * 1e6)) }) });
    const q = r.quote ?? {};
    if (!r.serializedTxBase64) throw new Error("Jupiter didn't return a close transaction. Try again.");
    const t = this.store({
      userId, kind: "close", asset: p.asset, side: p.side, leverage: p.leverage, sizeUsd: micro(q.sizeUsdDelta) || p.sizeUsd * (pct / 100), collateralUsd: p.collateralUsd * (pct / 100),
      pct, pnlUsd: micro(q.pnlAfterFeesUsd), receiveUsd: micro(q.transferAmountUsd), feeUsd: micro(q.totalFeeUsd), entryPriceUsd: p.entryPriceUsd,
      positionPubkey: p.positionPubkey, tx: r.serializedTxBase64,
    }, w);
    return LivePerps.view(t);
  }

  ticketFor(userId: string, id: string) {
    const t = this.tickets.get(id);
    if (!t || t.userId !== userId) throw Object.assign(new Error("Order not found"), { status: 404 });
    return t;
  }

  /** Sign and send. Call only after the passkey check (or with the wallet passkey's stamp). */
  async execute(userId: string, hasPasskey: boolean, id: string, approval: string, stamp?: string): Promise<PerpTrade> {
    this.wallet(userId, hasPasskey);
    const t = this.ticketFor(userId, id);
    if (t.used) throw new Error("This order was already sent");
    if (Date.now() > t.expiresAt) throw new Error("This quote expired, ask again for a fresh one");
    if (t.turnkey && !stamp) throw new Error("Sign with your wallet passkey");
    if (!t.turnkey && !approval) throw new Error("Approve with your passkey");
    if (this.busy.has(userId)) throw new Error("Another order is still being sent");
    t.used = true;
    this.busy.add(userId);
    try {
      return await this.broadcast(userId, t, undefined, approval, stamp);
    } finally {
      this.busy.delete(userId);
    }
  }

  /** Sign (server key, or the wallet passkey's stamp), send, record and notify. */
  private async broadcast(userId: string, t: PerpTicket, signWith: string | undefined, approval: string, stamp?: string): Promise<PerpTrade> {
    const trade: PerpTrade = { id: newId("pt"), at: nowIso(), kind: t.kind, asset: t.asset, side: t.side, sizeUsd: t.sizeUsd, collateralUsd: t.collateralUsd, leverage: t.leverage, ...(t.pnlUsd !== undefined ? { pnlUsd: t.pnlUsd } : {}), status: "failed" };
    try {
      const bb = t.buybackFeeUsd ? this.d.fee?.buybackWallet?.() : null;
      const fee = t.outcryFeeUsd && this.d.fee ? [this.d.fee.treasury, treasuryUsdcAccount(this.d.fee.treasury), ...(bb ? [bb, treasuryUsdcAccount(bb)] : [])] : undefined;
      const check = { purpose: signWith ? "agent perps" : "perps", ...(fee ? { allowTo: fee } : {}) };
      const signed = t.turnkey ? await this.d.wallets.submitStampedSign(userId, t.turnkey.body, stamp!, check) : await this.d.wallets.signSolana(userId, t.tx, signWith, check);
      const action = t.kind === "open" ? "increase-position" : "decrease-position";
      // A signed transaction can only land once, so re-sending the same one through our RPC is safe.
      const r = await this.d.api.execute({ action, serializedTxBase64: signed }).catch(async (e) => {
        if (!fee || !this.d.rpc) throw e;
        return { action, txid: await this.d.rpc.send(signed) };
      });
      trade.signature = r.txid;
      trade.status = r.txid ? "sent" : "failed";
      if (!r.txid) trade.error = "Jupiter didn't return a transaction id";
    } catch (e) {
      trade.error = (e as Error).message.slice(0, 300);
    }
    if (trade.status === "sent" && t.kind === "open") this.d.onVolume?.(userId, t.collateralUsd, t.outcryFeeUsd ? { usd: t.outcryFeeUsd, buybackPaid: !!t.buybackFeeUsd } : undefined);
    if (!signWith) {
      const list = [...(this.d.trades.get(userId) ?? []), trade].slice(-300);
      this.d.trades.set(userId, list);
      const what = `${t.kind === "open" ? "OPENED" : "CLOSED"} ${t.asset} ${t.side.toUpperCase()} ${t.leverage.toFixed(1)}x · $${t.sizeUsd.toFixed(2)}`;
      this.d.notify?.(userId, trade.status === "sent" ? `✅ ${what}${trade.signature ? `\nhttps://solscan.io/tx/${trade.signature}` : ""}` : `⚠️ ${what} failed: ${trade.error ?? "unknown"}`);
    }
    this.d.audit.append(`user:${userId}`, trade.status === "sent" ? "live.perp_sent" : "live.perp_failed", { ticket: t.id, kind: t.kind, ...(t.outcryFeeUsd ? { outcryFeeUsd: t.outcryFeeUsd } : {}), ...(signWith ? { agentAccount: signWith } : {}), asset: t.asset, side: t.side, sizeUsd: t.sizeUsd, leverage: t.leverage, signature: trade.signature, error: trade.error, approval: t.turnkey ? "turnkey-passkey" : approval });
    return trade;
  }
}

export function maxLeverageFromEnv(env: Record<string, string | undefined>) {
  const n = Number(env.OUTCRY_PERPS_MAX_LEVERAGE ?? VENUE_MAX_LEVERAGE);
  return Number.isFinite(n) ? Math.min(VENUE_MAX_LEVERAGE, Math.max(1.1, n)) : VENUE_MAX_LEVERAGE;
}

/** How much to suggest adding: what's missing plus a little room, rounded up, at least the card minimum ($20). */
export function topUpUsd(shortfallUsd: number | undefined) {
  return Math.max(20, Math.ceil(((shortfallUsd ?? 20) * 1.05 + 1) / 5) * 5);
}
