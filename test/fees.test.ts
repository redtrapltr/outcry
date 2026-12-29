import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { createOutcry } from "../src/app.js";
import { MAX_PERPS_FEE_BPS, USDC_MINT, appendFee, perpsFeeFromEnv, phoenixBuilderFromEnv } from "../src/live/fees.js";
import { LivePerps, type PerpsApi } from "../src/live/perps.js";
import { checkTransaction } from "../src/wallet/txguard.js";

const me = Keypair.generate().publicKey;
const treasury = Keypair.generate().publicKey.toBase58();
const jupTx = () => Buffer.from(new VersionedTransaction(new TransactionMessage({ payerKey: me, recentBlockhash: "11111111111111111111111111111111", instructions: [SystemProgram.transfer({ fromPubkey: me, toPubkey: me, lamports: 1 })] }).compileToV0Message()).serialize()).toString("base64");
const noAlt = async () => [];

describe("fee settings", () => {
  it("are off unless a fee and a treasury are both set, and capped at 1%", () => {
    expect(perpsFeeFromEnv({})).toBeUndefined();
    expect(perpsFeeFromEnv({ OUTCRY_PERPS_FEE_BPS: "10" })).toBeUndefined();
    expect(perpsFeeFromEnv({ OUTCRY_PERPS_FEE_BPS: "10", OUTCRY_TREASURY_ADDRESS: "not-an-address" })).toBeUndefined();
    expect(perpsFeeFromEnv({ OUTCRY_PERPS_FEE_BPS: "10", OUTCRY_TREASURY_ADDRESS: treasury })).toEqual({ bps: 10, treasury });
    expect(perpsFeeFromEnv({ OUTCRY_PERPS_FEE_BPS: "5000", OUTCRY_TREASURY_ADDRESS: treasury })!.bps).toBe(MAX_PERPS_FEE_BPS);
    expect(phoenixBuilderFromEnv({})).toBeUndefined();
    expect(phoenixBuilderFromEnv({ OUTCRY_PHOENIX_BUILDER: treasury, OUTCRY_PHOENIX_BUILDER_FEE_BPS: "5" })).toEqual({ authority: treasury, feeBps: 5 });
  });
});

describe("Outcry fee in the Jupiter perps transaction", () => {
  it("adds a USDC payment to the treasury that the guard accepts only with the treasury allowed", async () => {
    const out = await appendFee(jupTx(), { payer: me.toBase58(), treasury, asset: "USDC", amountRaw: 250_000n, resolveAlt: noAlt });
    expect(out).toBeTruthy();
    const msg = VersionedTransaction.deserialize(Buffer.from(out!, "base64")).message;
    expect(msg.compiledInstructions).toHaveLength(2);
    const keys = msg.staticAccountKeys.map((k) => k.toBase58());
    expect(keys).toContain(getAssociatedTokenAddressSync(new PublicKey(USDC_MINT), new PublicKey(treasury), true).toBase58());
    expect((await checkTransaction(out!, { own: [me.toBase58()] })).ok).toBe(false);
    expect((await checkTransaction(out!, { own: [me.toBase58()], allowTo: [treasury] })).ok).toBe(true);
  });

  it("won't touch a transaction paid by someone else", async () => {
    expect(await appendFee(jupTx(), { payer: Keypair.generate().publicKey.toBase58(), treasury, asset: "SOL", amountRaw: 1000n, resolveAlt: noAlt })).toBeNull();
  });

  function perps(fee: boolean, usdc = 100) {
    const exec: string[] = [];
    let rpcSent = 0;
    const api: PerpsApi = {
      positions: async () => ({ dataList: [] }),
      increase: async (r) => ({ positionPubkey: "Pos1", serializedTxBase64: jupTx(), quote: { sizeUsdDelta: String(Math.round((r.inputToken === "USDC" ? Number(r.inputTokenAmount) : (Number(r.inputTokenAmount) * 200) / 1000) * Number(r.leverage))), leverage: String(r.leverage), averagePriceUsd: "200000000", liquidationPriceUsd: "161000000", openFeeUsd: "300000", priceImpactFeeUsd: "0" } }),
      decrease: async () => { throw new Error("n/a"); },
      execute: async (r) => { exec.push(r.serializedTxBase64); throw new Error("Jupiter 400"); },
    };
    const checks: unknown[] = [];
    const wallets = { get: () => ({ address: me.toBase58(), custody: "server" }), signSolana: async (_u: string, tx: string, _s: unknown, c: unknown) => (checks.push(c), tx) };
    const pilot = { blockedReason: () => undefined, portfolio: async () => ({ sol: 0.5, solUsd: 100, tokens: [{ symbol: "USDC", amount: usdc }] }) };
    const app = createOutcry({ mode: "paper" } as never);
    const lp = new LivePerps({ api, pilot: pilot as never, wallets: wallets as never, users: app.users, audit: app.audit, price: () => 200, trades: new Map(), maxLeverage: 20, ...(fee ? { fee: { bps: 10, treasury, resolveAlt: noAlt }, rpc: { send: async () => (rpcSent++, "RpcSig") } } : {}) });
    return { lp, exec, checks, rpcSent: () => rpcSent };
  }

  it("shows the fee in the quote, lets the guard pay the treasury, and broadcasts itself if Jupiter won't", async () => {
    const { lp, checks, rpcSent } = perps(true);
    const o = await lp.quoteOpen("u1", true, { asset: "SOL", side: "long", collateralUsd: 50, leverage: 5 });
    // 10 bps of a $250 position = $0.25, on top of Jupiter's $0.30.
    expect(o).toMatchObject({ outcryFeeUsd: 0.25, feeUsd: 0.55 });
    const t = await lp.execute("u1", true, o.id, "webauthn:x");
    expect(t).toMatchObject({ status: "sent", signature: "RpcSig" });
    expect(rpcSent()).toBe(1);
    expect(checks[0]).toMatchObject({ purpose: "perps", allowTo: [treasury, expect.any(String)] });
  });

  it("counts the fee when checking the user can afford it", async () => {
    // $50 USDC covers the collateral but not the $0.25 fee, and SOL ($100 spare) does.
    const o = await perps(true, 50).lp.quoteOpen("u1", true, { asset: "SOL", side: "long", collateralUsd: 50, leverage: 5 });
    expect(o.payAsset).toBe("SOL");
  });

  it("charges nothing when the fee is off", async () => {
    const o = await perps(false).lp.quoteOpen("u1", true, { asset: "SOL", side: "long", collateralUsd: 50, leverage: 5 });
    expect(o.outcryFeeUsd).toBeUndefined();
    expect(o.feeUsd).toBeCloseTo(0.3);
  });
});
