/**
 * Card / Apple Pay / Google Pay on-ramp via MoonPay.
 *
 * We build a MoonPay checkout link with the user's Outcry wallet address and
 * amount pre-filled, signed server-side (MoonPay requires a signature whenever
 * the wallet address is pre-filled). MoonPay handles the card, KYC and
 * delivery; the coins land directly in the user's own wallet. Outcry never
 * touches the card or the fiat.
 *
 * Signing (dev.moonpay.com URL signing): base64(HMAC-SHA256(secretKey, "?query")),
 * appended URL-encoded as the last parameter `signature`.
 */
import { createHmac, createPrivateKey, randomUUID, sign } from "node:crypto";
import { isIP } from "node:net";

export const ONRAMP_FIATS = ["usd", "eur", "chf", "gbp"] as const;
export type OnrampFiat = (typeof ONRAMP_FIATS)[number];
export type OnrampAsset = "sol" | "usdc";

export interface MoonPayConfig {
  apiKey: string;
  secretKey: string;
  /** Defaults to sandbox for pk_test keys, production otherwise. */
  baseUrl?: string;
  /** Bind each link to the visitor's IP (MoonPay requires it to go live). Default on. */
  ipMatch?: boolean;
}

export function signMoonPayUrl(url: string, secretKey: string) {
  const sig = createHmac("sha256", secretKey).update(new URL(url).search).digest("base64");
  return `${url}&signature=${encodeURIComponent(sig)}`;
}

/**
 * The IP string MoonPay compares against (exact match of the hash): IPv4 without
 * leading zeros, IPv6 in RFC 5952 form, IPv4-mapped IPv6 unmapped, no port/brackets.
 */
export function canonicalIp(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let ip = raw.trim().replace(/^\[|\](:\d+)?$/g, "");
  if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(ip)) ip = ip.replace(/:\d+$/, "");
  const mapped = ip.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (mapped) ip = mapped[1]!;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) ip = ip.split(".").map((p) => String(Number(p))).join(".");
  const v = isIP(ip);
  if (v === 4) return ip.split(".").map((p) => String(Number(p))).join(".");
  if (v === 6) return new URL(`http://[${ip}]/`).hostname.slice(1, -1).toLowerCase();
  return undefined;
}

export class MoonPayOnramp {
  readonly provider = "moonpay";
  constructor(private cfg: MoonPayConfig) {}

  get sandbox() {
    return this.cfg.apiKey.startsWith("pk_test");
  }

  private get base() {
    return this.cfg.baseUrl ?? (this.sandbox ? "https://buy-sandbox.moonpay.com" : "https://buy.moonpay.com");
  }

  /** A signed checkout link that delivers `asset` to `address`. */
  buyUrl(o: { address: string; asset: OnrampAsset; fiat: OnrampFiat; amount: number; userRef: string; redirectUrl?: string; ip?: string; method?: "card" | "bank" }) {
    const p = new URLSearchParams({
      apiKey: this.cfg.apiKey,
      currencyCode: o.asset === "usdc" ? "usdc_sol" : "sol",
      walletAddress: o.address,
      baseCurrencyCode: o.fiat,
      baseCurrencyAmount: String(Math.round(o.amount)),
      externalCustomerId: o.userRef,
      theme: "dark",
      colorCode: "#2F3CFF",
      showWalletAddressForm: "false",
    });
    if (o.redirectUrl) p.set("redirectURL", o.redirectUrl);
    // Bank transfer (about 1%, 1-3 business days): SEPA for EUR/CHF, Faster Payments for GBP, ACH for USD.
    if (o.method === "bank") p.set("paymentMethod", o.fiat === "gbp" ? "gbp_bank_transfer" : o.fiat === "usd" ? "ach_bank_transfer" : "sepa_bank_transfer");
    // IP matching (required by MoonPay for live): the link only opens from the visitor's own IP.
    const ip = this.cfg.ipMatch === false ? undefined : canonicalIp(o.ip);
    if (ip) p.set("allowedIpAddress", createHmac("sha256", this.cfg.secretKey).update(ip).digest("base64"));
    return signMoonPayUrl(`${this.base}/?${p.toString()}`, this.cfg.secretKey);
  }

  status() {
    return { provider: this.provider, sandbox: this.sandbox };
  }
}

/** SHA256 of an empty body (widget URLs have none). */
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** Accepts a PEM (real newlines or "\n"), or the bare base64 of a PKCS8 key. */
export function normalizePem(raw: string) {
  const s = raw.trim().replace(/\\n/g, "\n");
  if (s.includes("BEGIN")) return s;
  const b64 = s.replace(/\s+/g, "");
  return `-----BEGIN PRIVATE KEY-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
}

/**
 * Onramper widget URL, signed with Signature V2 (Ed25519). Every field we set is
 * signed and listed in sigV2Fields (Onramper drops unsigned core fields).
 * Canonical string: ONRAMPER-SIG-V2, timestamp, nonce, GET, /, sorted urlencoded
 * query of the signed fields, empty headers line, sha256 of the empty body.
 */
export function signOnramperUrl(baseUrl: string, privateKeyPem: string, fields: Record<string, string>, display: Record<string, string> = {}, now = new Date(), nonce: string = randomUUID()) {
  const ts = now.toISOString();
  const q = new URLSearchParams(fields);
  q.sort();
  const canonical = ["ONRAMPER-SIG-V2", ts, nonce, "GET", "/", q.toString(), "", EMPTY_SHA256].join("\n");
  const sig = sign(null, Buffer.from(canonical, "utf8"), createPrivateKey(normalizePem(privateKeyPem))).toString("base64");
  const url = new URL(baseUrl.replace(/\/$/, "") + "/");
  for (const [k, v] of q) url.searchParams.set(k, v);
  for (const [k, v] of Object.entries(display)) url.searchParams.set(k, v);
  url.searchParams.set("sigV2", `v2:${sig}`);
  url.searchParams.set("sigV2Timestamp", ts);
  url.searchParams.set("sigV2Nonce", nonce);
  url.searchParams.set("sigV2Fields", [...q.keys()].join(","));
  return { url: url.toString(), canonical };
}

/**
 * Card / Apple Pay / Google Pay through Onramper: one integration, 25+ providers
 * (Revolut, Stripe, Banxa, MoonPay, Transak...). Each user gets the provider with
 * the best price and the lightest checks available where they live.
 */
export class OnramperOnramp {
  readonly provider = "onramper";
  constructor(private cfg: { apiKey: string; privateKeyPem: string; baseUrl?: string }) {
    createPrivateKey(normalizePem(cfg.privateKeyPem)); // fail fast on a bad key
  }

  get sandbox() {
    return this.cfg.apiKey.startsWith("pk_test");
  }

  buyUrl(o: { address: string; asset: OnrampAsset; fiat: OnrampFiat; amount: number; userRef: string; redirectUrl?: string; ip?: string; method?: "card" | "bank" }) {
    const fields: Record<string, string> = {
      apiKey: this.cfg.apiKey,
      networkWallets: `solana:${o.address}`,
      onlyCryptos: "sol,usdc_solana",
      defaultCrypto: o.asset === "usdc" ? "usdc_solana" : "sol",
      defaultFiat: o.fiat.toUpperCase(),
      defaultAmount: String(Math.round(o.amount)),
      partnerContext: o.userRef,
      ...(o.redirectUrl ? { successRedirectUrl: o.redirectUrl } : {}),
    };
    const base = this.cfg.baseUrl ?? (this.sandbox ? "https://buy.onramper.dev" : "https://buy.onramper.com");
    return signOnramperUrl(base, this.cfg.privateKeyPem, fields, { themeName: "dark", redirectAtCheckout: "false" }).url;
  }

  status() {
    return { provider: this.provider, sandbox: this.sandbox };
  }
}

export type Onramp = MoonPayOnramp | OnramperOnramp;

/** Onramper when its keys are set (preferred: more providers, lighter checks), otherwise MoonPay. */
export function onrampFromEnv(env: NodeJS.ProcessEnv = process.env): Onramp | undefined {
  const oKey = env.ONRAMPER_API_KEY?.trim(), oPem = env.ONRAMPER_PRIVATE_KEY?.trim();
  if (oKey && oPem) {
    try {
      return new OnramperOnramp({ apiKey: oKey, privateKeyPem: oPem, baseUrl: env.ONRAMPER_BASE_URL?.trim() || undefined });
    } catch (e) {
      console.error("[outcry] ONRAMPER_PRIVATE_KEY is not a valid Ed25519 private key:", (e as Error).message);
    }
  }
  const apiKey = env.MOONPAY_API_KEY?.trim();
  const secretKey = env.MOONPAY_SECRET_KEY?.trim();
  if (!apiKey || !secretKey) return undefined;
  return new MoonPayOnramp({ apiKey, secretKey, baseUrl: env.MOONPAY_BASE_URL?.trim() || undefined, ipMatch: env.MOONPAY_IP_MATCH !== "0" });
}

// ---------------------------------------------------------------------------
// Coinbase Onramp (Coinbase Developer Platform). Free to integrate; card about 2.5%.
// Outside the US the buyer signs in with a Coinbase account (guest Apple Pay is US-only).
// The server asks Coinbase for a single-use checkout link bound to the user's wallet,
// amount and IP; the coins land straight in the user's own wallet.
// ---------------------------------------------------------------------------

export interface CoinbaseConfig {
  /** CDP API key id (the "name"/id shown when the key is created). */
  keyId: string;
  /** CDP API key secret: Ed25519 (base64, the default for new keys) or an EC PEM (ES256). */
  keySecret: string;
  /** Test transactions with no real money (partnerUserRef gets the "sandbox-" prefix). */
  sandbox?: boolean;
  host?: string;
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** CDP API key → Node key object (Ed25519 base64 seed+public, or EC PEM). */
export function cdpKey(secret: string) {
  const s = secret.trim().replace(/\\n/g, "\n");
  if (s.includes("BEGIN")) return { key: createPrivateKey(s), alg: "ES256" as const };
  const raw = Buffer.from(s, "base64");
  if (raw.length !== 64 && raw.length !== 32) throw new Error("CDP key secret should be an Ed25519 key (base64) or an EC private key (PEM)");
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), raw.subarray(0, 32)]);
  return { key: createPrivateKey({ key: der, format: "der", type: "pkcs8" }), alg: "EdDSA" as const };
}

/** A CDP bearer JWT for one request (`METHOD host/path`), valid 2 minutes. */
export function cdpJwt(cfg: { keyId: string; keySecret: string }, method: string, host: string, path: string, now = Math.floor(Date.now() / 1000), nonce = randomUUID().replace(/-/g, "")) {
  const { key, alg } = cdpKey(cfg.keySecret);
  const head = b64url(JSON.stringify({ alg, kid: cfg.keyId, typ: "JWT", nonce }));
  const body = b64url(JSON.stringify({ sub: cfg.keyId, iss: "cdp", nbf: now, exp: now + 120, uri: `${method} ${host}${path}` }));
  const input = `${head}.${body}`;
  const sig = alg === "EdDSA" ? sign(null, Buffer.from(input), key) : sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" });
  return `${input}.${b64url(sig)}`;
}

export class CoinbaseOnramp {
  readonly provider = "coinbase";
  constructor(private cfg: CoinbaseConfig, private f: typeof fetch = fetch) {
    cdpKey(cfg.keySecret); // fail fast on a bad key
  }

  get sandbox() {
    return !!this.cfg.sandbox;
  }

  async buyUrl(o: { address: string; asset: OnrampAsset; fiat: OnrampFiat; amount: number; userRef: string; redirectUrl?: string; ip?: string; method?: "card" | "bank" }) {
    const host = this.cfg.host ?? "api.cdp.coinbase.com", path = "/platform/v2/onramp/sessions";
    const ip = canonicalIp(o.ip);
    const body = {
      purchaseCurrency: o.asset === "usdc" ? "USDC" : "SOL",
      destinationNetwork: "solana",
      destinationAddress: o.address,
      paymentAmount: o.amount.toFixed(2),
      paymentCurrency: o.fiat.toUpperCase(),
      partnerUserRef: `${this.sandbox ? "sandbox-" : ""}${o.userRef}`.slice(0, 49),
      ...(o.redirectUrl ? { redirectUrl: o.redirectUrl } : {}),
      ...(ip ? { clientIp: ip } : {}),
    };
    const post = async (b: Record<string, unknown>) => {
      const r = await this.f(`https://${host}${path}`, { method: "POST", headers: { authorization: `Bearer ${cdpJwt(this.cfg, "POST", host, path)}`, "content-type": "application/json" }, body: JSON.stringify(b) });
      return { r, j: (await r.json().catch(() => ({}))) as { session?: { onrampUrl?: string }; errorMessage?: string; message?: string } };
    };
    let { r, j } = await post(body);
    // The return link must be on the domain allowlist in CDP Portal; if it isn't, still open the checkout.
    if (!r.ok && r.status < 500 && body.redirectUrl) {
      const { redirectUrl: _drop, ...rest } = body;
      ({ r, j } = await post(rest));
    }
    if (!r.ok || !j.session?.onrampUrl) throw new Error(`Coinbase couldn't start the checkout (${r.status}${j.errorMessage || j.message ? `: ${j.errorMessage ?? j.message}` : ""}). Try the other card option.`);
    return j.session.onrampUrl;
  }

  status() {
    return { provider: this.provider, sandbox: this.sandbox };
  }
}

export type AnyOnramp = Onramp | CoinbaseOnramp;

/** Every configured card provider, cheapest first (Coinbase ~2.5%, then Onramper / MoonPay ~4.5%). */
export function onrampsFromEnv(env: NodeJS.ProcessEnv = process.env): AnyOnramp[] {
  const out: AnyOnramp[] = [];
  const id = env.CDP_API_KEY_ID?.trim() || env.CDP_API_KEY_NAME?.trim(), secret = env.CDP_API_KEY_SECRET?.trim();
  if (id && secret) {
    try {
      out.push(new CoinbaseOnramp({ keyId: id, keySecret: secret, sandbox: env.COINBASE_ONRAMP_SANDBOX === "1" }));
    } catch (e) {
      console.error("[outcry] CDP_API_KEY_SECRET is not a valid CDP key:", (e as Error).message);
    }
  }
  const other = onrampFromEnv(env);
  if (other) out.push(other);
  return out;
}
