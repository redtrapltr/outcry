import { NATIVE_MINT, TOKEN_PROGRAM_ID, createApproveInstruction, createCloseAccountInstruction, createSetAuthorityInstruction, AuthorityType, createTransferCheckedInstruction, createTransferInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { AddressLookupTableProgram, Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction, AddressLookupTableAccount } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { JITO_TIP_ACCOUNTS, checkTransaction, guardModeFromEnv } from "../src/wallet/txguard.js";
import { TurnkeyWallets } from "../src/wallet/turnkey.js";

const me = Keypair.generate().publicKey;
const agent = Keypair.generate().publicKey;
const stranger = Keypair.generate().publicKey;
const USDC = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const ata = (o: PublicKey, m = USDC) => getAssociatedTokenAddressSync(m, o, true);
const BH = "11111111111111111111111111111111";

function tx(ixs: TransactionInstruction[], payer = me, alts: AddressLookupTableAccount[] = []) {
  const m = new TransactionMessage({ payerKey: payer, recentBlockhash: BH, instructions: ixs }).compileToV0Message(alts);
  return Buffer.from(new VersionedTransaction(m).serialize()).toString("base64");
}
const own = [me.toBase58(), agent.toBase58()];
const run = (b64: string, extra: Partial<Parameters<typeof checkTransaction>[1]> = {}) => checkTransaction(b64, { own, ...extra });

describe("transaction guard", () => {
  it("lets SOL move between the user's own accounts and into their wrapped SOL", async () => {
    const r = await run(tx([
      SystemProgram.transfer({ fromPubkey: me, toPubkey: agent, lamports: 5e8 }),
      SystemProgram.transfer({ fromPubkey: me, toPubkey: ata(me, NATIVE_MINT), lamports: 1e8 }),
    ]));
    expect(r).toMatchObject({ ok: true, violations: [] });
  });

  it("stops SOL going to a stranger, unless it's the address the user chose", async () => {
    const t = tx([SystemProgram.transfer({ fromPubkey: me, toPubkey: stranger, lamports: 2e9 })]);
    const bad = await run(t);
    expect(bad.ok).toBe(false);
    expect(bad.violations[0]).toMatch(/2\.0000 SOL would go to an address/);
    expect((await run(t, { allowTo: [stranger.toBase58()] })).ok).toBe(true);
  });

  it("allows a capped tip to others (launches) but not more", async () => {
    const tip = new PublicKey(JITO_TIP_ACCOUNTS[0]!);
    const ctx = { allowTo: JITO_TIP_ACCOUNTS, maxSolOutToOthers: 100_000_000n };
    expect((await run(tx([SystemProgram.transfer({ fromPubkey: me, toPubkey: tip, lamports: 1e9 }), SystemProgram.transfer({ fromPubkey: me, toPubkey: stranger, lamports: 5e7 })]), ctx)).ok).toBe(true);
    expect((await run(tx([SystemProgram.transfer({ fromPubkey: me, toPubkey: stranger, lamports: 2e8 })]), ctx)).ok).toBe(false);
  });

  it("only lets tokens go to the user's own or the chosen address's token account", async () => {
    const send = (to: PublicKey) => tx([createTransferCheckedInstruction(ata(me), USDC, to, me, 1_000_000n, 6)]);
    expect((await run(send(ata(agent)))).ok).toBe(true);
    expect((await run(send(ata(stranger)))).ok).toBe(false);
    expect((await run(send(ata(stranger)), { allowTo: [stranger.toBase58()] })).ok).toBe(true);
    // An account that merely looks like a destination but isn't the chosen address's ATA.
    expect((await run(send(Keypair.generate().publicKey), { allowTo: [stranger.toBase58()] })).ok).toBe(false);
  });

  it("blocks handing control of tokens or accounts to anyone", async () => {
    const approve = await run(tx([createApproveInstruction(ata(me), stranger, me, 1n)]));
    expect(approve.violations[0]).toMatch(/spend your tokens/);
    const auth = await run(tx([createSetAuthorityInstruction(ata(me), me, AuthorityType.AccountOwner, stranger)]));
    expect(auth.violations[0]).toMatch(/control of one of your token accounts/);
    const assign = await run(tx([SystemProgram.assign({ accountPubkey: me, programId: stranger })]));
    expect(assign.violations[0]).toMatch(/control of your wallet account/);
    const plain = await run(tx([createTransferInstruction(ata(me), ata(stranger), me, 1n)]));
    expect(plain.violations[0]).toMatch(/unchecked transfer/);
  });

  it("only closes token accounts back into the user's own wallet", async () => {
    expect((await run(tx([createCloseAccountInstruction(ata(me), me, me)]))).ok).toBe(true);
    expect((await run(tx([createCloseAccountInstruction(ata(me), stranger, me)]))).ok).toBe(false);
  });

  it("reports programs Outcry doesn't know about, without failing the check", async () => {
    const weird = new TransactionInstruction({ programId: stranger, keys: [{ pubkey: me, isSigner: true, isWritable: true }], data: Buffer.from([1]) });
    const r = await run(tx([weird]));
    expect(r.ok).toBe(true);
    expect(r.unknownPrograms).toEqual([stranger.toBase58()]);
  });

  it("reads addresses loaded from lookup tables, and fails safe when it can't", async () => {
    const table = new AddressLookupTableAccount({ key: AddressLookupTableProgram.programId, state: { deactivationSlot: BigInt("18446744073709551615"), lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: [stranger, agent] } });
    const t = tx([SystemProgram.transfer({ fromPubkey: me, toPubkey: stranger, lamports: 1e9 })], me, [table]);
    const resolveAlt = async () => table.state.addresses.map((a) => a.toBase58());
    expect((await run(t, { resolveAlt })).ok).toBe(false);
    expect((await run(t, { resolveAlt, allowTo: [stranger.toBase58()] })).ok).toBe(true);
    // Lookup fails → the destination can't be checked → not allowed.
    expect((await run(t, { resolveAlt: async () => { throw new Error("rpc down"); } })).ok).toBe(false);
  });

  it("defaults to warn, and accepts enforce / strict / off", () => {
    expect(guardModeFromEnv({})).toBe("warn");
    expect(guardModeFromEnv({ OUTCRY_TX_GUARD: "enforce" })).toBe("enforce");
    expect(guardModeFromEnv({ OUTCRY_TX_GUARD: "STRICT" })).toBe("strict");
    expect(guardModeFromEnv({ OUTCRY_TX_GUARD: "nonsense" })).toBe("warn");
  });
});

describe("guard before signing", () => {
  function wallets(mode: "warn" | "enforce" | "strict") {
    let signed = 0;
    const api = { signTransaction: async () => { signed++; return { signedTransaction: "00" }; } } as never;
    const w = new TurnkeyWallets({ organizationId: "org" } as never, api, async () => ({}));
    (w as unknown as { wallets: Map<string, unknown> }).wallets.set("u1", { userId: "u1", subOrgId: "s", walletId: "w", address: me.toBase58(), agentAccounts: [{ agentId: "a", address: agent.toBase58(), path: "p", createdAt: "" }], createdAt: "", custody: "server" });
    w.guard = { mode };
    return { w, signed: () => signed };
  }
  const steal = tx([SystemProgram.transfer({ fromPubkey: me, toPubkey: stranger, lamports: 1e9 })]);

  it("warn mode logs a swap that looks wrong but still blocks flows Outcry built itself", async () => {
    const { w, signed: count } = wallets("warn");
    await w.signSolana("u1", steal, undefined, { purpose: "swap" });
    expect(w.guardStats).toMatchObject({ checked: 1, flagged: 1, blocked: 0 });
    expect(count()).toBe(1); // logged, still signed
    await expect(w.signSolana("u1", steal, undefined, { purpose: "withdraw", enforce: true, allowTo: [Keypair.generate().publicKey.toBase58()] })).rejects.toThrow(/Outcry stopped this before signing/);
    expect(w.guardStats.blocked).toBe(1);
  });

  it("enforce mode blocks before anything reaches Turnkey", async () => {
    const { w, signed } = wallets("enforce");
    await expect(w.signSolana("u1", steal, undefined, { purpose: "swap" })).rejects.toThrow(/Nothing was sent/);
    expect(signed()).toBe(0);
    expect(w.guardStats.last[0]).toMatchObject({ purpose: "swap", blocked: true });
  });

  it("strict mode also blocks unknown programs", async () => {
    const { w } = wallets("strict");
    const weird = tx([new TransactionInstruction({ programId: stranger, keys: [], data: Buffer.from([]) })]);
    await expect(w.signSolana("u1", weird)).rejects.toThrow(/unrecognised program/);
  });
});
