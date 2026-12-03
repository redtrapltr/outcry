import { generateKeyPairSync, verify } from "node:crypto";
import { Transaction } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { OnramperOnramp, normalizePem, onrampFromEnv, signOnramperUrl } from "../src/live/onramp.js";

const ADDR = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const keys = () => {
  const k = generateKeyPairSync("ed25519");
  return { pem: k.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), pub: k.publicKey };
};

describe("card deposits through Onramper (Signature V2)", () => {
  it("signs the canonical string with Ed25519 and lists every signed field", () => {
    const { pem, pub } = keys();
    const now = new Date("2026-12-03T15:00:00.000Z");
    const { url, canonical } = signOnramperUrl("https://buy.onramper.com", pem, { wallets: "sol:abc", apiKey: "pk_prod_x", defaultAmount: "25" }, { themeName: "dark" }, now, "550e8400-e29b-41d4-a716-446655440000");
    expect(canonical).toBe(["ONRAMPER-SIG-V2", "2026-12-03T15:00:00.000Z", "550e8400-e29b-41d4-a716-446655440000", "GET", "/", "apiKey=pk_prod_x&defaultAmount=25&wallets=sol%3Aabc", "", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"].join("\n"));
    const u = new URL(url);
    expect(u.searchParams.get("sigV2Fields")).toBe("apiKey,defaultAmount,wallets");
    expect(u.searchParams.get("sigV2Timestamp")).toBe("2026-12-03T15:00:00.000Z");
    expect(u.searchParams.get("themeName")).toBe("dark");
    const sig = u.searchParams.get("sigV2")!;
    expect(sig.startsWith("v2:")).toBe(true);
    expect(verify(null, Buffer.from(canonical), pub, Buffer.from(sig.slice(3), "base64"))).toBe(true);
  });

  it("prefills the user's Solana wallet, USDC or SOL, amount and currency", () => {
    const { pem } = keys();
    const o = new OnramperOnramp({ apiKey: "pk_prod_x", privateKeyPem: pem });
    const u = new URL(o.buyUrl({ address: ADDR, asset: "usdc", fiat: "chf", amount: 49.6, userRef: "u1", redirectUrl: "https://outcry.example/terminal.html?funded=1" }));
    expect(u.origin).toBe("https://buy.onramper.com");
    expect(Object.fromEntries(u.searchParams)).toMatchObject({ networkWallets: `solana:${ADDR}`, defaultCrypto: "usdc_solana", onlyCryptos: "sol,usdc_solana", defaultFiat: "CHF", defaultAmount: "50", partnerContext: "u1", redirectAtCheckout: "false" });
    expect(u.searchParams.get("sigV2Fields")).toContain("networkWallets");
    expect(new OnramperOnramp({ apiKey: "pk_test_x", privateKeyPem: pem }).buyUrl({ address: ADDR, asset: "sol", fiat: "usd", amount: 20, userRef: "u" })).toMatch(/^https:\/\/buy\.onramper\.dev\//);
  });

  it("accepts the private key however Render stores it, and prefers Onramper over MoonPay", () => {
    const { pem } = keys();
    const bare = pem.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");
    expect(normalizePem(pem.replace(/\n/g, "\\n"))).toContain("BEGIN PRIVATE KEY");
    expect(onrampFromEnv({ ONRAMPER_API_KEY: "pk_prod_x", ONRAMPER_PRIVATE_KEY: bare, MOONPAY_API_KEY: "pk_live", MOONPAY_SECRET_KEY: "sk" } as never)?.provider).toBe("onramper");
    expect(onrampFromEnv({ ONRAMPER_API_KEY: "pk_prod_x", ONRAMPER_PRIVATE_KEY: "nonsense", MOONPAY_API_KEY: "pk_live", MOONPAY_SECRET_KEY: "sk" } as never)?.provider).toBe("moonpay");
    expect(onrampFromEnv({} as never)).toBeUndefined();
  });
});

