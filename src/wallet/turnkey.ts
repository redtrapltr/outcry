/**
 * Real wallets on Turnkey (pilot).
 *
 * Each Outcry user gets a Turnkey sub-organization holding one Solana wallet.
 * The sub-org's root user carries Outcry's server API key, so the server can
 * sign after Outcry's own checks pass (allowlist, caps, passkey approval).
 * That makes this pilot custodial; the next step is to make the user's
 * passkey the root user and limit the server key with Turnkey policies.
 *
 * Keys never leave Turnkey: we send an unsigned transaction and get it back
 * signed.
 */
import { Turnkey } from "@turnkey/sdk-server";
import { NATIVE_MINT, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { checkTransaction, type GuardMode, type GuardResult } from "./txguard.js";

export interface TurnkeyConfig {
  organizationId: string;
  apiPublicKey: string;
  apiPrivateKey: string;
  baseUrl?: string;
}

/** The subset of Turnkey's API we use (lets tests swap in a fake). */
export interface TurnkeyApi {
  getWhoami(input: { organizationId: string }): Promise<{ organizationId: string; organizationName?: string; userId?: string }>;
  createSubOrganization(input: Record<string, unknown>): Promise<{ subOrganizationId: string; wallet?: { walletId: string; addresses: string[] } }>;
  signTransaction(input: { organizationId: string; signWith: string; unsignedTransaction: string; type: "TRANSACTION_TYPE_SOLANA" }): Promise<{ signedTransaction: string }>;
  createUsers(input: Record<string, unknown>): Promise<{ userIds: string[] }>;
  createPolicy(input: Record<string, unknown>): Promise<{ policyId: string }>;
  updateRootQuorum(input: { organizationId: string; threshold: number; userIds: string[] }): Promise<unknown>;
  createWalletAccounts(input: { organizationId: string; walletId: string; accounts: Record<string, unknown>[] }): Promise<{ addresses: string[] }>;
  /** Wallet backup: Turnkey encrypts the phrase / key to the browser's one-time key (HPKE); Outcry never sees it. */
  exportWallet?(input: { organizationId: string; walletId: string; targetPublicKey: string; language?: string }): Promise<{ walletId?: string; exportBundle: string }>;
  exportWalletAccount?(input: { organizationId: string; address: string; targetPublicKey: string }): Promise<{ address?: string; exportBundle: string }>;
  /** Read-only lookups used to find a wallet again if Outcry's record of it is lost. */
  getSubOrgIds?(input: { organizationId: string; filterType?: string; filterValue?: string }): Promise<{ organizationIds: string[] }>;
  getWallets?(input: { organizationId: string }): Promise<{ wallets: { walletId: string; walletName: string }[] }>;
  getWalletAccounts?(input: { organizationId: string; walletId: string }): Promise<{ accounts: { address: string; path: string }[] }>;
  getOrganization?(input: { organizationId: string }): Promise<{ organizationData: { rootQuorum?: { userIds?: string[] }; users?: { userId: string; authenticators?: { credentialId?: string }[] }[]; policies?: { policyId: string }[] } }>;
}

/** Posts a request that the user's passkey stamped in the browser; the server only relays it. */
export type StampedPost = (path: string, body: string, stamp: string) => Promise<unknown>;

export interface RealWallet {
  userId: string;
  subOrgId: string;
  walletId: string;
  address: string;
  createdAt: string;
  /** "server": Outcry's key is root (pilot). "passkey": the user's passkey is the only root; the server can only sign swaps. */
  custody?: "server" | "enrolled" | "passkey";
  endUserId?: string;
  serverUserId?: string;
  credentialId?: string;
  policyIds?: string[];
  /** One Solana account per real-money agent (same seed, path m/44'/501'/n'/0'). */
  agentAccounts?: { agentId: string; address: string; path: string; createdAt: string }[];
}

export const SOLANA_PATH = "m/44'/501'/0'/0'";

/** How a flow wants its transaction checked before signing (see txguard.ts). */
export interface SignCheck {
  /** For logs: "swap", "withdraw", "perps", "phoenix", "launch", "sweep"... */
  purpose?: string;
  /** Destinations this flow may pay (e.g. the withdrawal address the user typed). */
  allowTo?: string[];
  /** SOL this flow may send to others (lamports), e.g. a launch's tip. */
  maxSolOutToOthers?: bigint;
  /** Block on a violation even in "warn" mode (flows Outcry builds itself). */
  enforce?: boolean;
}

export class TurnkeyWallets {
  /** userId -> wallet. Persisted. */
  readonly wallets = new Map<string, RealWallet>();
  private creating = new Map<string, Promise<RealWallet>>();
  private who?: { ok: boolean; at: number; organizationName?: string; error?: string };

  constructor(private cfg: TurnkeyConfig, private api: TurnkeyApi = TurnkeyWallets.client(cfg), private stamped: StampedPost = TurnkeyWallets.relay(cfg)) {}

  static relay(cfg: TurnkeyConfig): StampedPost {
    return async (path, body, stamp) => {
      const r = await fetch(`${cfg.baseUrl ?? "https://api.turnkey.com"}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "X-Stamp-WebAuthn": stamp },
        body,
        signal: AbortSignal.timeout(20_000),
      });
      const j = (await r.json().catch(() => ({}))) as { message?: string; details?: unknown };
      if (!r.ok) throw new Error(`Turnkey: ${j.message ?? r.status}`);
      return j;
    };
  }

  static client(cfg: TurnkeyConfig): TurnkeyApi {
    const tk = new Turnkey({
      apiBaseUrl: cfg.baseUrl ?? "https://api.turnkey.com",
      apiPublicKey: cfg.apiPublicKey,
      apiPrivateKey: cfg.apiPrivateKey,
      defaultOrganizationId: cfg.organizationId,
    });
    return tk.apiClient() as unknown as TurnkeyApi;
  }

  /** Checks the API key against the organization (cached for a minute). */
  async status() {
    if (!this.who || Date.now() - this.who.at > 60_000) {
      try {
        const w = await this.api.getWhoami({ organizationId: this.cfg.organizationId });
        this.who = { ok: true, at: Date.now(), organizationName: w.organizationName };
      } catch (e) {
        this.who = { ok: false, at: Date.now(), error: (e as Error).message.slice(0, 200) };
      }
    }
    return { ok: this.who.ok, organization: this.who.organizationName ?? null, error: this.who.error ?? null, wallets: this.wallets.size };
  }

  get(userId: string) {
    return this.wallets.get(userId);
  }

  private recoverTried = new Map<string, number>();

  /** Transaction guard settings (set by the server). Default: check and log, block only enforced flows. */
  guard: { mode: GuardMode; resolveAlt?: (table: string) => Promise<string[]>; onCheck?: (userId: string, purpose: string, r: GuardResult, blocked: boolean) => void } = { mode: "warn" };
  readonly guardStats = { checked: 0, flagged: 0, blocked: 0, unknownPrograms: 0, last: [] as { at: string; purpose: string; violations: string[]; unknownPrograms: string[]; blocked: boolean }[] };

  /** Check a transaction for this user before it's signed or relayed; throws if it must not be. */
  async check(userId: string, base64Tx: string, c: SignCheck = {}) {
    if (this.guard.mode === "off") return;
    const w = this.wallets.get(userId);
    if (!w) return;
    let r: GuardResult;
    try {
      r = await checkTransaction(base64Tx, { own: [w.address, ...(w.agentAccounts ?? []).map((a) => a.address)], allowTo: c.allowTo, maxSolOutToOthers: c.maxSolOutToOthers, resolveAlt: this.guard.resolveAlt });
    } catch (e) {
      r = { ok: false, violations: [`the transaction couldn't be read (${(e as Error).message.slice(0, 80)})`], unknownPrograms: [] };
    }
    const s = this.guardStats;
    s.checked++;
    if (r.unknownPrograms.length) s.unknownPrograms++;
    const strict = this.guard.mode === "strict";
    const blocked = (!r.ok && (this.guard.mode === "enforce" || strict || !!c.enforce)) || (strict && r.unknownPrograms.length > 0);
    if (!r.ok || r.unknownPrograms.length) {
      if (!r.ok) s.flagged++;
      if (blocked) s.blocked++;
      s.last = [{ at: new Date().toISOString(), purpose: c.purpose ?? "sign", violations: r.violations, unknownPrograms: r.unknownPrograms, blocked }, ...s.last].slice(0, 20);
    }
    this.guard.onCheck?.(userId, c.purpose ?? "sign", r, blocked);
    if (blocked) throw new Error(`Outcry stopped this before signing: ${r.violations[0] ?? `it uses an unrecognised program (${r.unknownPrograms[0]})`}. Nothing was sent.`);
  }

  /**
   * Find this user's existing wallet in Turnkey (sub-org "outcry-<userId>") when
   * Outcry's own record of it is missing. Read-only: restores the link, the address
   * and who controls the wallet (server key, or the user's passkey). Tried at most
   * every 10 minutes per user unless forced.
   */
  async recover(userId: string, force = false): Promise<RealWallet | undefined> {
    const have = this.wallets.get(userId);
    if (have) return have;
    if (!force && Date.now() - (this.recoverTried.get(userId) ?? 0) < 10 * 60_000) return undefined;
    this.recoverTried.set(userId, Date.now());
    const found = await this.findExisting(userId);
    if (found && !this.wallets.has(userId)) this.wallets.set(userId, found);
    return this.wallets.get(userId);
  }

  /** Admin: link the Turnkey wallet holding `address` to this user (e.g. after their account was recreated). */
  async relinkByAddress(userId: string, address: string): Promise<RealWallet> {
    const a = this.api;
    if (!a.getSubOrgIds) throw new Error("This Turnkey client can't look wallets up");
    for (const [uid, w] of this.wallets) if (w.address === address && uid !== userId) throw new Error("That wallet is already linked to another account");
    const ids = await a.getSubOrgIds({ organizationId: this.cfg.organizationId, filterType: "WALLET_ACCOUNT_ADDRESS", filterValue: address });
    const subOrgId = ids.organizationIds?.[0];
    if (!subOrgId) throw new Error("No Outcry wallet in Turnkey has that address");
    const w = await this.readWallet(userId, subOrgId, address);
    if (!w) throw new Error("Found the sub-organization but not its wallet");
    this.wallets.set(userId, w);
    return w;
  }

  private async findExisting(userId: string): Promise<RealWallet | undefined> {
    const a = this.api;
    if (!a.getSubOrgIds || !a.getWallets || !a.getWalletAccounts) return undefined;
    const ids = await a.getSubOrgIds({ organizationId: this.cfg.organizationId, filterType: "NAME", filterValue: `outcry-${userId}` });
    const subOrgId = ids.organizationIds?.[0];
    if (!subOrgId) return undefined;
    return this.readWallet(userId, subOrgId);
  }

  private async readWallet(userId: string, subOrgId: string, wantAddress?: string): Promise<RealWallet | undefined> {
    const a = this.api;
    if (!a.getWallets || !a.getWalletAccounts) return undefined;
    const ws = await a.getWallets({ organizationId: subOrgId });
    const main = ws.wallets.find((x) => x.walletName === "main") ?? ws.wallets[0];
    if (!main) return undefined;
    const accounts = (await a.getWalletAccounts({ organizationId: subOrgId, walletId: main.walletId })).accounts ?? [];
    const primary = (wantAddress ? accounts.find((x) => x.address === wantAddress && x.path === SOLANA_PATH) : undefined) ?? accounts.find((x) => x.path === SOLANA_PATH) ?? accounts[0];
    if (!primary) return undefined;
    const w: RealWallet = { userId, subOrgId, walletId: main.walletId, address: primary.address, createdAt: new Date().toISOString(), custody: "server" };
    // Agent accounts can't be matched to agents again; keep their paths taken so new ones never collide.
    const extra = accounts.filter((x) => x !== primary);
    if (extra.length) w.agentAccounts = extra.map((x, i) => ({ agentId: `recovered-${i + 1}`, address: x.address, path: x.path, createdAt: w.createdAt }));
    // Who controls it: if the server key is no longer root, the user's passkey is.
    try {
      const who = await a.getWhoami({ organizationId: subOrgId });
      const org = a.getOrganization ? (await a.getOrganization({ organizationId: subOrgId })).organizationData : undefined;
      const owner = org?.users?.find((u) => u.userId !== who.userId && (u.authenticators?.length ?? 0) > 0);
      if (owner) Object.assign(w, { endUserId: owner.userId, credentialId: owner.authenticators?.[0]?.credentialId, serverUserId: who.userId, policyIds: org?.policies?.map((p) => p.policyId) });
      const root = org?.rootQuorum?.userIds;
      if (root && who.userId && !root.includes(who.userId)) w.custody = "passkey";
      else if (owner) w.custody = "enrolled";
    } catch {
      // The server key can't read it at all: only the user's passkey controls it.
      w.custody = "passkey";
    }
    return w;
  }

  /** Create the user's sub-organization and Solana wallet (once). */
  async ensure(userId: string): Promise<RealWallet> {
    const have = this.wallets.get(userId);
    if (have) return have;
    const pending = this.creating.get(userId);
    if (pending) return pending;
    const run = (async () => {
      // Never make a second wallet for someone who already has one: look it up first.
      let existing: RealWallet | undefined;
      try {
        existing = await this.findExisting(userId);
      } catch (e) {
        throw new Error(`Couldn't check Turnkey for your existing wallet (${(e as Error).message.slice(0, 120)}). Try again in a minute.`);
      }
      if (existing) {
        this.wallets.set(userId, existing);
        return existing;
      }
      const r = await this.api.createSubOrganization({
        organizationId: this.cfg.organizationId,
        subOrganizationName: `outcry-${userId}`,
        rootUsers: [
          {
            userName: `outcry-server-${userId}`,
            apiKeys: [{ apiKeyName: "outcry-server", publicKey: this.cfg.apiPublicKey, curveType: "API_KEY_CURVE_P256" }],
            authenticators: [],
            oauthProviders: [],
          },
        ],
        rootQuorumThreshold: 1,
        wallet: {
          walletName: "main",
          accounts: [{ curve: "CURVE_ED25519", pathFormat: "PATH_FORMAT_BIP32", path: SOLANA_PATH, addressFormat: "ADDRESS_FORMAT_SOLANA" }],
        },
      });
      const address = r.wallet?.addresses?.[0];
      if (!r.subOrganizationId || !r.wallet?.walletId || !address) throw new Error("Turnkey did not return a wallet");
      const w: RealWallet = { userId, subOrgId: r.subOrganizationId, walletId: r.wallet.walletId, address, createdAt: new Date().toISOString() };
      this.wallets.set(userId, w);
      return w;
    })();
    this.creating.set(userId, run);
    try {
      return await run;
    } finally {
      this.creating.delete(userId);
    }
  }

  /**
   * Step 1 of self-custody: add the user's new passkey to their sub-organization and
   * limit Outcry's server key with policies. The server stays root until step 2 proves
   * the passkey works, so a failed enrolment can never lock the user out.
   */
  async enrollPasskey(userId: string, p: { challenge: string; credentialId: string; clientDataJson: string; attestationObject: string; transports: string[]; label: string }) {
    const w = this.wallets.get(userId);
    if (!w) throw new Error("No real wallet for this account");
    if (w.custody === "passkey") throw new Error("This wallet is already self-custodial");
    const who = await this.api.getWhoami({ organizationId: w.subOrgId });
    const serverUserId = who.userId;
    if (!serverUserId) throw new Error("Turnkey didn't return the server user");
    const transports = p.transports.map((t) => `AUTHENTICATOR_TRANSPORT_${t.toUpperCase()}`).filter((t) => /_(BLE|INTERNAL|NFC|USB|HYBRID)$/.test(t));
    const u = await this.api.createUsers({
      organizationId: w.subOrgId,
      users: [{
        userName: `owner-${userId}`,
        apiKeys: [],
        authenticators: [{ authenticatorName: p.label.slice(0, 60), challenge: p.challenge, attestation: { credentialId: p.credentialId, clientDataJson: p.clientDataJson, attestationObject: p.attestationObject, transports } }],
        oauthProviders: [],
        userTags: [],
      }],
    });
    const endUserId = u.userIds[0];
    if (!endUserId) throw new Error("Turnkey didn't create the passkey user");
    const policyIds: string[] = [];
    for (const pol of serverPolicies(serverUserId, w.address)) {
      const r = await this.api.createPolicy({ organizationId: w.subOrgId, ...pol });
      policyIds.push(r.policyId);
    }
    Object.assign(w, { custody: "enrolled" as const, endUserId, serverUserId, credentialId: p.credentialId, policyIds });
    return { whoamiBody: JSON.stringify({ organizationId: w.subOrgId }), credentialId: p.credentialId };
  }

  /** Step 2: the passkey signed a whoami; if Turnkey says it's the new owner, hand root to it alone. */
  async confirmPasskey(userId: string, whoamiBody: string, stamp: string) {
    const w = this.wallets.get(userId);
    if (!w || w.custody !== "enrolled" || !w.endUserId) throw new Error("Enroll a wallet passkey first");
    const who = (await this.stamped("/public/v1/query/whoami", whoamiBody, stamp)) as { userId?: string; organizationId?: string };
    if (who.userId !== w.endUserId || who.organizationId !== w.subOrgId) throw new Error("That passkey isn't the one just enrolled");
    await this.api.updateRootQuorum({ organizationId: w.subOrgId, threshold: 1, userIds: [w.endUserId] });
    w.custody = "passkey";
    return w;
  }

  /** The exact request body the user's passkey must stamp to sign this transaction. */
  signBody(userId: string, base64Tx: string): string {
    const w = this.wallets.get(userId);
    if (!w) throw new Error("No real wallet for this account");
    return JSON.stringify({
      type: "ACTIVITY_TYPE_SIGN_TRANSACTION_V2",
      timestampMs: String(Date.now()),
      organizationId: w.subOrgId,
      parameters: { signWith: w.address, unsignedTransaction: Buffer.from(base64Tx, "base64").toString("hex"), type: "TRANSACTION_TYPE_SOLANA" },
    });
  }

  /** Relay a passkey-stamped sign request; returns the signed transaction (base64). */
  async submitStampedSign(userId: string, body: string, stamp: string, check: SignCheck = {}): Promise<string> {
    const w = this.wallets.get(userId);
    if (!w) throw new Error("No real wallet for this account");
    const j = JSON.parse(body) as { organizationId?: string; parameters?: { signWith?: string; unsignedTransaction?: string } };
    if (j.organizationId !== w.subOrgId || j.parameters?.signWith !== w.address) throw new Error("Request doesn't match this wallet");
    if (j.parameters?.unsignedTransaction) await this.check(userId, Buffer.from(j.parameters.unsignedTransaction, "hex").toString("base64"), check);
    const r = (await this.stamped("/public/v1/submit/sign_transaction", body, stamp)) as { activity?: { status?: string; result?: { signTransactionResult?: { signedTransaction?: string } } } };
    const signed = r.activity?.result?.signTransactionResult?.signedTransaction;
    if (!signed) throw new Error(`Turnkey didn't sign (${r.activity?.status ?? "no status"})`);
    return Buffer.from(signed, "hex").toString("base64");
  }

  /**
   * Wallet backup. Returns an encrypted bundle only the browser that made `targetPublicKey`
   * can open (Turnkey HPKE). "phrase": the 12/24-word recovery phrase (Phantom, Solflare,
   * Backpack import it). "key": the main account's private key.
   */
  async exportWithServerKey(userId: string, kind: "phrase" | "key", targetPublicKey: string): Promise<{ exportBundle: string; organizationId: string }> {
    const w = this.wallets.get(userId);
    if (!w) throw new Error("No real wallet for this account");
    if (w.custody === "passkey") throw new Error("Only your wallet passkey can export this wallet");
    if (kind === "phrase") {
      if (!this.api.exportWallet) throw new Error("Export isn't available with this Turnkey client");
      const r = await this.api.exportWallet({ organizationId: w.subOrgId, walletId: w.walletId, targetPublicKey, language: "MNEMONIC_LANGUAGE_ENGLISH" });
      return { exportBundle: r.exportBundle, organizationId: w.subOrgId };
    }
    if (!this.api.exportWalletAccount) throw new Error("Export isn't available with this Turnkey client");
    const r = await this.api.exportWalletAccount({ organizationId: w.subOrgId, address: w.address, targetPublicKey });
    return { exportBundle: r.exportBundle, organizationId: w.subOrgId };
  }

  /** Self-custodial wallets: the exact export request the wallet passkey must stamp. */
  exportBody(userId: string, kind: "phrase" | "key", targetPublicKey: string): string {
    const w = this.wallets.get(userId);
    if (!w) throw new Error("No real wallet for this account");
    return JSON.stringify(kind === "phrase"
      ? { type: "ACTIVITY_TYPE_EXPORT_WALLET", timestampMs: String(Date.now()), organizationId: w.subOrgId, parameters: { walletId: w.walletId, targetPublicKey, language: "MNEMONIC_LANGUAGE_ENGLISH" } }
      : { type: "ACTIVITY_TYPE_EXPORT_WALLET_ACCOUNT", timestampMs: String(Date.now()), organizationId: w.subOrgId, parameters: { address: w.address, targetPublicKey } });
  }

  /** Relay a passkey-stamped export; returns the encrypted bundle. */
  async submitStampedExport(userId: string, body: string, stamp: string): Promise<{ exportBundle: string; organizationId: string }> {
    const w = this.wallets.get(userId);
    if (!w) throw new Error("No real wallet for this account");
    const j = JSON.parse(body) as { type?: string; organizationId?: string; parameters?: { walletId?: string; address?: string } };
    const phrase = j.type === "ACTIVITY_TYPE_EXPORT_WALLET";
    if (j.organizationId !== w.subOrgId || (phrase ? j.parameters?.walletId !== w.walletId : j.type !== "ACTIVITY_TYPE_EXPORT_WALLET_ACCOUNT" || j.parameters?.address !== w.address)) throw new Error("Request doesn't match this wallet");
    const r = (await this.stamped(phrase ? "/public/v1/submit/export_wallet" : "/public/v1/submit/export_wallet_account", body, stamp)) as { activity?: { status?: string; result?: { exportWalletResult?: { exportBundle?: string }; exportWalletAccountResult?: { exportBundle?: string } } } };
    const bundle = phrase ? r.activity?.result?.exportWalletResult?.exportBundle : r.activity?.result?.exportWalletAccountResult?.exportBundle;
    if (!bundle) throw new Error(`Turnkey didn't export (${r.activity?.status ?? "no status"})`);
    return { exportBundle: bundle, organizationId: w.subOrgId };
  }

  /** A separate account for an agent's real-money trading (created once per agent). */
  async agentAccount(userId: string, agentId: string): Promise<string> {
    const w = this.wallets.get(userId);
    if (!w) throw new Error("Create your real wallet first");
    const have = w.agentAccounts?.find((x) => x.agentId === agentId);
    if (have) return have.address;
    const path = `m/44'/501'/${(w.agentAccounts?.length ?? 0) + 1}'/0'`;
    const r = await this.api.createWalletAccounts({
      organizationId: w.subOrgId,
      walletId: w.walletId,
      accounts: [{ curve: "CURVE_ED25519", pathFormat: "PATH_FORMAT_BIP32", path, addressFormat: "ADDRESS_FORMAT_SOLANA" }],
    });
    const address = r.addresses[0];
    if (!address) throw new Error("Turnkey didn't return the agent account");
    (w.agentAccounts ??= []).push({ agentId, address, path, createdAt: new Date().toISOString() });
    return address;
  }

  /** Sign a serialized Solana transaction (base64 in, base64 out), with the main account or one of its agent accounts. */
  async signSolana(userId: string, base64Tx: string, signWith?: string, check: SignCheck = {}): Promise<string> {
    const w = this.wallets.get(userId);
    if (!w) throw new Error("No real wallet for this account");
    if (signWith && signWith !== w.address && !w.agentAccounts?.some((x) => x.address === signWith)) throw new Error("Not an account of this wallet");
    await this.check(userId, base64Tx, check);
    const r = await this.api.signTransaction({
      organizationId: w.subOrgId,
      signWith: signWith ?? w.address,
      unsignedTransaction: Buffer.from(base64Tx, "base64").toString("hex"),
      type: "TRANSACTION_TYPE_SOLANA",
    });
    return Buffer.from(r.signedTransaction, "hex").toString("base64");
  }
}

export function turnkeyFromEnv(env: Record<string, string | undefined>): TurnkeyWallets | undefined {
  const organizationId = env.TURNKEY_ORGANIZATION_ID?.trim();
  const apiPublicKey = env.TURNKEY_API_PUBLIC_KEY?.trim();
  const apiPrivateKey = env.TURNKEY_API_PRIVATE_KEY?.trim();
  if (!organizationId || !apiPublicKey || !apiPrivateKey) return undefined;
  return new TurnkeyWallets({ organizationId, apiPublicKey, apiPrivateKey, baseUrl: env.TURNKEY_BASE_URL?.trim() || undefined });
}

/**
 * What Outcry's server key may still do once the passkey is root:
 *  - sign transactions whose direct SOL transfers only wrap SOL into the wallet's own
 *    wSOL account, and that move none of the wallet's tokens directly (swaps happen
 *    inside the swap program);
 *  - add wallet accounts (for agent wallets).
 * Withdrawals therefore need the user's passkey.
 *
 * Known limit (hardening TODO): these rules see top-level transfers only. A holder of
 * the server key could still craft a swap whose output goes to another account, or
 * close the wSOL account to another address. Closing that gap needs instruction-level
 * policies (Turnkey IDL parsing for Jupiter, token CloseAccount/Approve/SetAuthority
 * and System Assign rules), tested against real swaps.
 */
export function serverPolicies(serverUserId: string, address: string) {
  const wsol = getAssociatedTokenAddressSync(NATIVE_MINT, new PublicKey(address)).toBase58();
  const consensus = `approvers.any(user, user.id == '${serverUserId}')`;
  return [
    {
      policyName: "outcry-server-swaps-only",
      effect: "EFFECT_ALLOW",
      consensus,
      condition: `activity.type == 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2' && solana.tx.transfers.all(t, t.from != '${address}' || t.to == '${wsol}') && solana.tx.spl_transfers.all(t, t.owner != '${address}')`,
      notes: "Outcry may sign swaps for this wallet; it can't move SOL or tokens out. Withdrawals need the owner's passkey.",
    },
    {
      policyName: "outcry-server-agent-accounts",
      effect: "EFFECT_ALLOW",
      consensus,
      condition: "activity.type == 'ACTIVITY_TYPE_CREATE_WALLET_ACCOUNTS'",
      notes: "Outcry may add accounts (agent wallets) to this wallet.",
    },
  ];
}
