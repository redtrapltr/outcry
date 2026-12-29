import { generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CoinbaseOnramp, cdpJwt, onrampsFromEnv } from "../src/live/onramp.js";

// A CDP-style Ed25519 secret: base64 of the 32-byte seed followed by the 32-byte public key.
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
const SECRET = Buffer.concat([seed, pub]).toString("base64");
const ADDR = "6PNEAwwNC4HEKMubi6gpNYY9cb8EnWF8qB5b2oEXyCW1";

describe("Coinbase Onramp", () => {
  it("signs a CDP JWT bound to the exact request, verifiable with the key's public half", () => {
    const jwt = cdpJwt({ keyId: "key-1", keySecret: SECRET }, "POST", "api.cdp.coinbase.com", "/platform/v2/onramp/sessions", 1_800_000_000, "abc");
    const [h, b, s] = jwt.split(".");
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ alg: "EdDSA", kid: "key-1", typ: "JWT", nonce: "abc" });
    expect(JSON.parse(Buffer.from(b!, "base64url").toString())).toEqual({ sub: "key-1", iss: "cdp", nbf: 1_800_000_000, exp: 1_800_000_120, uri: "POST api.cdp.coinbase.com/platform/v2/onramp/sessions" });
    expect(verify(null, Buffer.from(`${h}.${b}`), publicKey, Buffer.from(s!, "base64url"))).toBe(true);
  });

  it("asks Coinbase for a one-time checkout to the user's own wallet, with amount and IP", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const f = (async (url: string, init: RequestInit) => (calls.push({ url, init }), new Response(JSON.stringify({ session: { onrampUrl: "https://pay.coinbase.com/buy?sessionToken=tok" } }), { status: 201 }))) as unknown as typeof fetch;
    const cb = new CoinbaseOnramp({ keyId: "key-1", keySecret: SECRET }, f);
    const url = await cb.buyUrl({ address: ADDR, asset: "usdc", fiat: "eur", amount: 25, userRef: "u1", redirectUrl: "https://outcry.app/terminal.html?funded=1", ip: "203.0.113.42" });
    expect(url).toBe("https://pay.coinbase.com/buy?sessionToken=tok");
    expect(calls[0]!.url).toBe("https://api.cdp.coinbase.com/platform/v2/onramp/sessions");
    expect(String((calls[0]!.init.headers as Record<string, string>).authorization)).toMatch(/^Bearer ey/);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ purchaseCurrency: "USDC", destinationNetwork: "solana", destinationAddress: ADDR, paymentAmount: "25.00", paymentCurrency: "EUR", partnerUserRef: "u1", redirectUrl: "https://outcry.app/terminal.html?funded=1", clientIp: "203.0.113.42" });
  });

  it("explains a refusal instead of opening a broken page", async () => {
    const f = (async () => new Response(JSON.stringify({ errorMessage: "unsupported country" }), { status: 400 })) as unknown as typeof fetch;
    await expect(new CoinbaseOnramp({ keyId: "k", keySecret: SECRET }, f).buyUrl({ address: ADDR, asset: "sol", fiat: "usd", amount: 10, userRef: "u" })).rejects.toThrow(/unsupported country.*other card option/);
  });

  it("still opens the checkout if the return link isn't on Coinbase's domain allowlist", async () => {
    const bodies: Record<string, unknown>[] = [];
    const f = (async (_u: string, init: RequestInit) => { const b = JSON.parse(String(init.body)); bodies.push(b); return b.redirectUrl ? new Response(JSON.stringify({ errorMessage: "redirectUrl not allowed" }), { status: 400 }) : new Response(JSON.stringify({ session: { onrampUrl: "https://pay.coinbase.com/buy?sessionToken=t2" } }), { status: 201 }); }) as unknown as typeof fetch;
    const url = await new CoinbaseOnramp({ keyId: "k", keySecret: SECRET }, f).buyUrl({ address: ADDR, asset: "usdc", fiat: "eur", amount: 25, userRef: "u", redirectUrl: "https://x.onrender.com/terminal.html?funded=1" });
    expect(url).toBe("https://pay.coinbase.com/buy?sessionToken=t2");
    expect(bodies.map((b) => !!b.redirectUrl)).toEqual([true, false]);
  });

  it("is listed first (cheaper) next to MoonPay, and off without keys", () => {
    expect(onrampsFromEnv({} as never)).toEqual([]);
    const both = onrampsFromEnv({ CDP_API_KEY_ID: "k", CDP_API_KEY_SECRET: SECRET, MOONPAY_API_KEY: "pk_live_x", MOONPAY_SECRET_KEY: "sk" } as never);
    expect(both.map((r) => r.provider)).toEqual(["coinbase", "moonpay"]);
    expect(onrampsFromEnv({ CDP_API_KEY_ID: "k", CDP_API_KEY_SECRET: "not a key" } as never)).toEqual([]);
  });
});
