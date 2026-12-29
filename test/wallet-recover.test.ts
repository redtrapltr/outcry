import { describe, expect, it } from "vitest";
import { TurnkeyWallets, SOLANA_PATH, type TurnkeyApi } from "../src/wallet/turnkey.js";

const ADDR = "6PNEAwwNC4HEKMubi6gpNYY9cb8EnWF8qB5b2oEXyCW1";

function fake(opts: { exists?: boolean; serverIsRoot?: boolean; owner?: boolean; lookupFails?: boolean } = {}) {
  const calls: string[] = [];
  const api: TurnkeyApi = {
    getWhoami: async ({ organizationId }) => ({ organizationId, userId: "server-user" }),
    createSubOrganization: async () => (calls.push("create"), { subOrganizationId: "new-sub", wallet: { walletId: "new-w", addresses: ["NewAddr1111111111111111111111111111111111111"] } }),
    signTransaction: async () => ({ signedTransaction: "" }),
    createUsers: async () => ({ userIds: [] }),
    createPolicy: async () => ({ policyId: "p" }),
    updateRootQuorum: async () => ({}),
    createWalletAccounts: async () => ({ addresses: [] }),
    getSubOrgIds: async ({ filterType, filterValue }) => {
      calls.push(`lookup:${filterType}:${filterValue}`);
      if (opts.lookupFails) throw new Error("Turnkey 503");
      if (!opts.exists) return { organizationIds: [] };
      return { organizationIds: filterType === "NAME" ? (filterValue === "outcry-u1" ? ["sub-1"] : []) : filterValue === ADDR ? ["sub-1"] : [] };
    },
    getWallets: async () => ({ wallets: [{ walletId: "w-1", walletName: "main" }] }),
    getWalletAccounts: async () => ({ accounts: [{ address: ADDR, path: SOLANA_PATH }, { address: "Agent11111111111111111111111111111111111111", path: "m/44'/501'/1'/0'" }] }),
    getOrganization: async () => ({ organizationData: { rootQuorum: { userIds: opts.serverIsRoot === false ? ["owner-user"] : ["server-user"] }, users: [{ userId: "server-user" }, ...(opts.owner ? [{ userId: "owner-user", authenticators: [{ credentialId: "cred-1" }] }] : [])], policies: [{ policyId: "pol-1" }] } }),
  };
  const tw = new TurnkeyWallets({ organizationId: "org", apiPublicKey: "pk", apiPrivateKey: "sk" }, api, async () => ({}));
  return { tw, calls };
}

describe("wallet links can always be found again", () => {
  it("never creates a second wallet: an existing one is found and linked", async () => {
    const { tw, calls } = fake({ exists: true });
    const w = await tw.ensure("u1");
    expect(w).toMatchObject({ address: ADDR, subOrgId: "sub-1", walletId: "w-1", custody: "server" });
    expect(w.agentAccounts?.[0]?.path).toBe("m/44'/501'/1'/0'");
    expect(calls).not.toContain("create");
  });

  it("creates a wallet only when Turnkey has none, and refuses if it can't check", async () => {
    const a = fake({ exists: false });
    expect((await a.tw.ensure("u1")).subOrgId).toBe("new-sub");
    const b = fake({ lookupFails: true });
    await expect(b.tw.ensure("u1")).rejects.toThrow(/Couldn't check Turnkey for your existing wallet/);
    expect(b.calls).not.toContain("create");
  });

  it("recover() restores a lost link (at most every 10 minutes unless forced)", async () => {
    const { tw, calls } = fake({ exists: true });
    expect((await tw.recover("u1"))?.address).toBe(ADDR);
    tw.wallets.clear();
    expect(await tw.recover("u1")).toBeUndefined();
    expect(calls.filter((c) => c.startsWith("lookup")).length).toBe(1);
    expect((await tw.recover("u1", true))?.address).toBe(ADDR);
  });

  it("works out who controls the wallet: enrolled passkey, or passkey as the only root", async () => {
    const enrolled = await fake({ exists: true, owner: true }).tw.recover("u1");
    expect(enrolled).toMatchObject({ custody: "enrolled", endUserId: "owner-user", credentialId: "cred-1", serverUserId: "server-user" });
    const self = await fake({ exists: true, owner: true, serverIsRoot: false }).tw.recover("u1");
    expect(self).toMatchObject({ custody: "passkey", credentialId: "cred-1" });
  });

  it("admins can re-link by address, but never steal another account's wallet", async () => {
    const { tw } = fake({ exists: true });
    expect((await tw.relinkByAddress("u2", ADDR)).address).toBe(ADDR);
    await expect(tw.relinkByAddress("u3", ADDR)).rejects.toThrow(/already linked to another account/);
    await expect(tw.relinkByAddress("u3", "Nope1111111111111111111111111111111111111111")).rejects.toThrow(/No Outcry wallet/);
  });
});

describe("wallet backup (export)", () => {
  it("server-signed wallets export through Outcry's key; self-custodial ones only with the wallet passkey", async () => {
    const { tw } = fake({ exists: true });
    const api = (tw as unknown as { api: Record<string, unknown> }).api;
    const asked: unknown[] = [];
    api.exportWallet = async (i: unknown) => (asked.push(i), { exportBundle: "BUNDLE" });
    api.exportWalletAccount = async (i: unknown) => (asked.push(i), { exportBundle: "KEYBUNDLE" });
    await tw.ensure("u1");
    const key = "04" + "ab".repeat(64);
    expect(await tw.exportWithServerKey("u1", "phrase", key)).toEqual({ exportBundle: "BUNDLE", organizationId: "sub-1" });
    expect(asked[0]).toMatchObject({ organizationId: "sub-1", walletId: "w-1", targetPublicKey: key });
    expect((await tw.exportWithServerKey("u1", "key", key)).exportBundle).toBe("KEYBUNDLE");
    expect(asked[1]).toMatchObject({ address: ADDR });
    tw.get("u1")!.custody = "passkey";
    await expect(tw.exportWithServerKey("u1", "phrase", key)).rejects.toThrow(/Only your wallet passkey/);
    const body = tw.exportBody("u1", "phrase", key);
    expect(JSON.parse(body)).toMatchObject({ type: "ACTIVITY_TYPE_EXPORT_WALLET", organizationId: "sub-1", parameters: { walletId: "w-1", targetPublicKey: key } });
    await expect(tw.submitStampedExport("u1", body.replace("w-1", "w-other"), "stamp")).rejects.toThrow(/doesn't match/);
  });

  it("the browser's one-time key is in the format Turnkey expects", async () => {
    const { newTargetKey } = await import("../src/browser/backup.js");
    const k = newTargetKey();
    expect(k.publicKey).toMatch(/^04[0-9a-f]{128}$/i);
    expect(k.privateKey).toMatch(/^[0-9a-f]{64}$/i);
  });
});
