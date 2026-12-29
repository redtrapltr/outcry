import { Keypair, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { createOutcry } from "../src/app.js";
import { Buyback, BUYBACK_USER, WOODENG_MINT, buybackFromEnv } from "../src/live/buyback.js";
import { Growth, splitFee } from "../src/live/growth.js";
import { MoonPayOnramp } from "../src/live/onramp.js";
import { LivePerps, type PerpsApi } from "../src/live/perps.js";

describe("revenue split", () => {
  it("crypto: 50% referrer / 50% buyback; no referrer: 50% team / 50% buyback", () => {
    expect(splitFee(10, "crypto", true)).toEqual({ referrerUsd: 5, buybackUsd: 5, teamUsd: 0 });
    expect(splitFee(10, "crypto", false)).toEqual({ referrerUsd: 0, buybackUsd: 5, teamUsd: 5 });
  });
  it("stocks: 50% referrer / 50% team; no referrer: 100% team", () => {
    expect(splitFee(10, "stocks", true)).toEqual({ referrerUsd: 5, buybackUsd: 0, teamUsd: 5 });
    expect(splitFee(10, "stocks", false)).toEqual({ referrerUsd: 0, buybackUsd: 0, teamUsd: 10 });
  });
  it("keeps a ledger of what the buyback is owed and what was already sent to it", () => {
    const g = new Growth();
    g.setReferrer("f", "me");
    g.recordTrade("f", 1_000, 50, Date.now(), "stocks"); // $4 net: $2 referrer, $2 team
    g.recordTrade("x", 1_000, 50); // crypto, nobody referred: $2 team, $2 buyback
    g.creditFee("x", 1, "crypto", true); // perps fee, buyback half paid in the transaction
    expect(g.revenue).toMatchObject({ referrersUsd: 2, teamUsd: 4.5, buybackOwedUsd: 2.5, buybackFundedUsd: 0.5 });
    g.recordBuybackFunding(2);
    expect(g.revenue.buybackFundedUsd).toBe(2.5);
  });
});

describe("WOODENG buyback", () => {
  const BB = Keypair.generate().publicKey.toBase58();
  function bb(usdc: number, sol = 0) {
    const orders: Record<string, unknown>[] = [], signed: unknown[] = [];
    const app = createOutcry({ mode: "paper" } as never);
    const b = new Buyback({
      wallets: { ensure: async () => ({ address: BB }), get: () => ({ address: BB }), signSolana: async (u: string, tx: string, _s: unknown, c: unknown) => (signed.push({ u, c }), tx + "S") } as never,
      jupiter: { order: async (p) => (orders.push(p as never), { transaction: "tx", requestId: "r", outAmount: "123" }), execute: async () => ({ status: "Success", signature: "Sig", totalOutputAmount: "1000" }) },
      rpc: { tokens: async () => (usdc ? [{ mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", amount: usdc, decimals: 6 }] : []), balance: async () => sol, accountOwner: async () => "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" },
      audit: app.audit, solPrice: () => 200, ledger: () => ({ buybackOwedUsd: 10, buybackFundedUsd: 4 }), chunkUsd: 50,
    });
    return { b, orders, signed };
  }
  it("is off by default and targets WOODENG", () => {
    expect(buybackFromEnv({})).toMatchObject({ on: false, mint: WOODENG_MINT, chunkUsd: 50 });
  });
  it("buys WOODENG with at most one chunk of USDC, without paying Outcry's own swap fee", async () => {
    const { b, orders, signed } = bb(120);
    const buy = await b.run();
    expect(buy).toMatchObject({ status: "confirmed", usd: 50, tokens: 1000, signature: "Sig" });
    expect(orders[0]).toMatchObject({ outputMint: WOODENG_MINT, amount: 50_000_000n, taker: BB, noReferral: true });
    expect(signed[0]).toMatchObject({ u: BUYBACK_USER, c: { purpose: "buyback", enforce: true } });
    expect(b.stats()).toMatchObject({ wallet: BB, owedUsd: 10, fundedUsd: 4, spentUsd: 50 });
  });
  it("uses spare SOL when there's no USDC, and waits when there's too little", async () => {
    const s = bb(0, 0.5);
    expect(await s.b.run()).toMatchObject({ status: "confirmed", paid: "0.2500 SOL" });
    expect(await bb(0, 0.03).b.run()).toBeNull();
  });
});

describe("perps fee sends the buyback half straight to the buyback wallet", () => {
  it("adds two payments: treasury and buyback wallet", async () => {
    const me = Keypair.generate().publicKey, treasury = Keypair.generate().publicKey.toBase58(), bbw = Keypair.generate().publicKey.toBase58();
    const jupTx = Buffer.from(new VersionedTransaction(new TransactionMessage({ payerKey: me, recentBlockhash: "11111111111111111111111111111111", instructions: [SystemProgram.transfer({ fromPubkey: me, toPubkey: me, lamports: 1 })] }).compileToV0Message()).serialize()).toString("base64");
    const api: PerpsApi = { positions: async () => ({ dataList: [] }), increase: async (r) => ({ positionPubkey: "P", serializedTxBase64: jupTx, quote: { sizeUsdDelta: String(Number(r.inputTokenAmount) * Number(r.leverage)), leverage: String(r.leverage), averagePriceUsd: "200000000", liquidationPriceUsd: "1", openFeeUsd: "0", priceImpactFeeUsd: "0" } }), decrease: async () => { throw new Error(); }, execute: async () => ({ action: "", txid: "T" }) };
    const app = createOutcry({ mode: "paper" } as never);
    const fees: unknown[] = [];
    const lp = new LivePerps({ api, pilot: { blockedReason: () => undefined, portfolio: async () => ({ sol: 0, solUsd: 0, tokens: [{ symbol: "USDC", amount: 100 }] }) } as never, wallets: { get: () => ({ address: me.toBase58(), custody: "server" }), signSolana: async (_u: string, tx: string) => tx } as never, users: app.users, audit: app.audit, price: () => 200, trades: new Map(), maxLeverage: 20, fee: { bps: 10, treasury, resolveAlt: async () => [], buybackWallet: () => bbw, buybackShare: 0.5 }, onVolume: (_u, _usd, f) => fees.push(f) });
    const o = await lp.quoteOpen("u", true, { asset: "SOL", side: "long", collateralUsd: 50, leverage: 5 });
    expect(o).toMatchObject({ outcryFeeUsd: 0.25, buybackFeeUsd: 0.13 });
    await lp.execute("u", true, o.id, "webauthn:x");
    expect(fees[0]).toEqual({ usd: 0.25, buybackPaid: true });
  });
});

describe("bank transfer", () => {
  it("pre-selects SEPA / UK / ACH in MoonPay", () => {
    const m = new MoonPayOnramp({ apiKey: "pk_live_x", secretKey: "sk", ipMatch: false });
    const pm = (fiat: "eur" | "gbp" | "usd" | "chf") => new URL(m.buyUrl({ address: "A", asset: "usdc", fiat, amount: 50, userRef: "u", method: "bank" })).searchParams.get("paymentMethod");
    expect([pm("eur"), pm("gbp"), pm("usd"), pm("chf")]).toEqual(["sepa_bank_transfer", "gbp_bank_transfer", "ach_bank_transfer", "sepa_bank_transfer"]);
    expect(new URL(m.buyUrl({ address: "A", asset: "usdc", fiat: "eur", amount: 50, userRef: "u" })).searchParams.get("paymentMethod")).toBeNull();
  });
});
