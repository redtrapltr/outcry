/**
 * WOODENG buyback. Outcry's share of crypto trading fees buys WOODENG on the open market.
 *
 *  - Outcry holds a dedicated buyback wallet (its own Turnkey wallet, server-signed).
 *  - Perps fees send the buyback share straight to it inside the trade's transaction.
 *    Swap fees are collected by Jupiter's referral account, so the admin tops the wallet up
 *    from there (the amount owed is on the admin page and on /api/buyback).
 *  - Every run (default every 15 min) spends at most OUTCRY_BUYBACK_CHUNK_USD of the wallet's
 *    USDC (and spare SOL) on WOODENG through Jupiter: small, spread-out buys, like a TWAP.
 *  - Bought tokens stay in the buyback wallet (public, verifiable). OUTCRY_BUYBACK_BURN=1 would
 *    burn them instead; it's off because a burn can't be undone.
 *
 * Off unless OUTCRY_BUYBACK=on.
 */
import { nowIso } from "../core/infra.js";
import type { AuditLog } from "../core/infra.js";
import type { TurnkeyWallets } from "../wallet/turnkey.js";
import { USDC_MINT } from "./fees.js";

export const WOODENG_MINT = "83zcTaQRqL1s3PxBRdGVkee9PiGLVP6JXg3oLVF6eAR5";
export const BUYBACK_USER = "system-buyback";
const SOL_MINT = "So11111111111111111111111111111111111111112";

export interface BuybackBuy {
  at: string;
  paid: string;
  usd: number;
  tokens: number;
  signature?: string;
  status: "confirmed" | "failed";
  error?: string;
}

export interface BuybackDeps {
  wallets: TurnkeyWallets;
  jupiter: {
    order(p: { inputMint: string; outputMint: string; amount: bigint; taker: string; slippageBps?: number; noReferral?: boolean }): Promise<{ transaction: string | null; requestId: string; outAmount: string }>;
    execute(signed: string, requestId: string): Promise<{ status?: string; signature?: string; error?: string; totalOutputAmount?: string }>;
  };
  rpc: {
    tokens(address: string): Promise<{ mint: string; amount: number; decimals: number }[]>;
    balance(address: string): Promise<number>;
    accountOwner(address: string): Promise<string | null>;
  };
  audit: AuditLog;
  solPrice: () => number;
  /** USD owed to the buyback by the fee split (for the public page). */
  ledger: () => { buybackOwedUsd: number; buybackFundedUsd: number };
  mint?: string;
  chunkUsd?: number;
  minUsd?: number;
}

export function buybackFromEnv(env: Record<string, string | undefined>) {
  return {
    on: /^(on|1|true|yes)$/i.test(env.OUTCRY_BUYBACK?.trim() ?? ""),
    mint: env.OUTCRY_BUYBACK_MINT?.trim() || WOODENG_MINT,
    chunkUsd: Number(env.OUTCRY_BUYBACK_CHUNK_USD ?? 50) || 50,
  };
}

export class Buyback {
  readonly buys: BuybackBuy[] = [];
  lastError: string | null = null;
  private running = false;
  private mintChecked = false;

  constructor(private d: BuybackDeps) {}

  get mint() {
    return this.d.mint ?? WOODENG_MINT;
  }

  /** The buyback wallet's address (created on first use). */
  async address() {
    return (await this.d.wallets.ensure(BUYBACK_USER)).address;
  }

  addressIfReady() {
    return this.d.wallets.get(BUYBACK_USER)?.address ?? null;
  }

  /** One buyback run: spend up to one chunk of USDC, then spare SOL, on the token. */
  async run(): Promise<BuybackBuy | null> {
    if (this.running) return null;
    this.running = true;
    try {
      const address = await this.address();
      if (!this.mintChecked) {
        const owner = await this.d.rpc.accountOwner(this.mint);
        if (!owner || !/^Token/.test(owner)) throw new Error(`${this.mint} isn't a token on Solana`);
        this.mintChecked = true;
      }
      const chunk = this.d.chunkUsd ?? 50, min = this.d.minUsd ?? 5;
      const usdc = (await this.d.rpc.tokens(address)).find((t) => t.mint === USDC_MINT)?.amount ?? 0;
      let paid: string, usd: number, input: string, amount: bigint;
      if (usdc >= min) {
        usd = Math.min(chunk, usdc);
        paid = `${usd.toFixed(2)} USDC`; input = USDC_MINT; amount = BigInt(Math.floor(usd * 1e6));
      } else {
        // Keep 0.02 SOL for network fees and token accounts.
        const sol = (await this.d.rpc.balance(address)) - 0.02, px = this.d.solPrice();
        if (!(px > 0) || sol * px < min) return null;
        const solIn = Math.min(sol, chunk / px);
        usd = solIn * px; paid = `${solIn.toFixed(4)} SOL`; input = SOL_MINT; amount = BigInt(Math.floor(solIn * 1e9));
      }
      const buy: BuybackBuy = { at: nowIso(), paid, usd, tokens: 0, status: "failed" };
      try {
        const order = await this.d.jupiter.order({ inputMint: input, outputMint: this.mint, amount, taker: address, slippageBps: 300, noReferral: true });
        if (!order.transaction) throw new Error("Jupiter found no route");
        const signed = await this.d.wallets.signSolana(BUYBACK_USER, order.transaction, undefined, { purpose: "buyback", enforce: true });
        const r = await this.d.jupiter.execute(signed, order.requestId);
        buy.signature = r.signature;
        if (r.status !== "Success") throw new Error(r.error ?? "swap failed");
        buy.status = "confirmed";
        buy.tokens = Number(r.totalOutputAmount ?? order.outAmount);
        this.lastError = null;
      } catch (e) {
        buy.error = (e as Error).message.slice(0, 200);
        this.lastError = buy.error;
      }
      this.buys.unshift(buy);
      this.buys.splice(200);
      this.d.audit.append("system:buyback", buy.status === "confirmed" ? "buyback.bought" : "buyback.failed", { ...buy });
      return buy;
    } catch (e) {
      this.lastError = (e as Error).message.slice(0, 200);
      return null;
    } finally {
      this.running = false;
    }
  }

  /** Public numbers: what's owed by the fee split, what was spent, recent buys. */
  stats() {
    const done = this.buys.filter((b) => b.status === "confirmed");
    const l = this.d.ledger();
    return {
      mint: this.mint,
      wallet: this.addressIfReady(),
      owedUsd: Math.round(l.buybackOwedUsd * 100) / 100,
      fundedUsd: Math.round(l.buybackFundedUsd * 100) / 100,
      spentUsd: Math.round(done.reduce((t, b) => t + b.usd, 0) * 100) / 100,
      buys: this.buys.slice(0, 20),
      lastError: this.lastError,
    };
  }
}
