/**
 * Transaction guard: checked before Outcry's server key signs anything, and before
 * a passkey-stamped request is relayed. It protects users against bugs and against
 * a compromised upstream (Jupiter, Phoenix, PumpPortal) handing back a transaction
 * that does something other than what the user approved.
 *
 * Flagged as a violation:
 *   - SOL leaving the user's accounts, except to their own accounts, their own wrapped-SOL
 *     account, or addresses the flow explicitly allows (a withdrawal destination)
 *   - token transfers out of the user's accounts, except to their own token accounts or an
 *     allowed destination's
 *   - giving anyone control of the user's tokens or accounts (Approve, SetAuthority, Assign)
 *   - closing a token account into someone else's address
 * Logged (not blocked unless strict): programs outside the list Outcry is known to use.
 *
 * Only top-level instructions are visible here; what programs do inside (CPI) is
 * governed by those programs, which is why unknown programs are reported.
 */
import { NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PublicKey, VersionedTransaction } from "@solana/web3.js";

export const SYSTEM = "11111111111111111111111111111111";
export const TOKEN = TOKEN_PROGRAM_ID.toBase58();
export const TOKEN_2022 = TOKEN_2022_PROGRAM_ID.toBase58();

/** Programs Outcry's flows use (swaps, perps, Phoenix, launches, withdrawals). */
export const KNOWN_PROGRAMS = new Set([
  SYSTEM,
  TOKEN,
  TOKEN_2022,
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", // associated token accounts
  "ComputeBudget111111111111111111111111111111",
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", // memo v2
  "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo", // memo v1
  "AddressLookupTab1e1111111111111111111111111",
  "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4", // Jupiter aggregator v6
  "JUPSjgjMFjU4453KMgxhqVmzep6W352bQpE4RsNqXAx", // Jupiter order engine
  "PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu", // Jupiter Perps
  "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih", // Phoenix
  "EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy", // Phoenix Ember (USDC)
  "FLameGi7e6q6oDf4osFqQFtFJureWKKpnMFU4JmiRDvF", // Phoenix Flame
  "FLickryJ5sBSyBRj7sSzMnsP93jvPxEqNKjvG49q9CEU", // Phoenix Flicker
  "F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W", // Phoenix Flight (builder fees)
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P", // pump.fun
  "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA", // PumpSwap
  "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s", // token metadata
]);

export interface GuardContext {
  /** Every address this user's wallet owns (main account and agent / launch accounts). */
  own: string[];
  /** Extra destinations this flow may send to (e.g. the withdrawal address the user typed). */
  allowTo?: string[];
  /** SOL the flow may send to other addresses (lamports), e.g. a launch's Jito tip and service fee. */
  maxSolOutToOthers?: bigint;
  /** Resolve an address lookup table (v0 transactions) to its addresses. */
  resolveAlt?: (table: string) => Promise<string[]>;
}

export interface GuardResult {
  ok: boolean;
  violations: string[];
  unknownPrograms: string[];
}

const u32 = (d: Uint8Array) => (d.length >= 4 ? d[0]! | (d[1]! << 8) | (d[2]! << 16) | (d[3]! << 24) : -1);
const u64 = (d: Uint8Array, at: number) => {
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(d[at + i] ?? 0);
  return v;
};
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

export async function checkTransaction(base64Tx: string, ctx: GuardContext): Promise<GuardResult> {
  const tx = VersionedTransaction.deserialize(Buffer.from(base64Tx, "base64"));
  const msg = tx.message;
  const keys = msg.staticAccountKeys.map((k) => k.toBase58());
  // v0: addresses loaded from lookup tables come after the static ones (writable first, then readonly).
  const lookups = "addressTableLookups" in msg ? msg.addressTableLookups : [];
  if (lookups.length) {
    const writable: (string | undefined)[] = [], readonly: (string | undefined)[] = [];
    for (const l of lookups) {
      const table = ctx.resolveAlt ? await ctx.resolveAlt(l.accountKey.toBase58()).catch(() => undefined) : undefined;
      for (const i of l.writableIndexes) writable.push(table?.[i]);
      for (const i of l.readonlyIndexes) readonly.push(table?.[i]);
    }
    keys.push(...(writable as string[]), ...(readonly as string[]));
  }
  const own = new Set(ctx.own);
  const allow = new Set(ctx.allowTo ?? []);
  const violations: string[] = [];
  const unknownPrograms = new Set<string>();
  // Token accounts that belong to the user or to an allowed destination: any mint, both token programs.
  const ataOf = (owner: string, mint: string) => [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].map((p) => getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(owner), true, p).toBase58());
  const ownWsol = new Set(ctx.own.flatMap((o) => ataOf(o, NATIVE_MINT.toBase58())));
  let solToOthers = 0n;

  for (const ix of msg.compiledInstructions) {
    const program = keys[ix.programIdIndex];
    const acc = (i: number) => keys[ix.accountKeyIndexes[i] ?? -1];
    const d = ix.data;
    if (!program) { violations.push("an instruction calls a program that can't be identified"); continue; }
    if (!KNOWN_PROGRAMS.has(program)) unknownPrograms.add(program);

    if (program === SYSTEM) {
      const op = u32(d);
      if (op === 2 || op === 11) {
        // Transfer [from, to] / TransferWithSeed [from, base, to]
        const from = acc(0), to = op === 2 ? acc(1) : acc(2);
        const lamports = u64(d, 4);
        if (from && own.has(from)) {
          if (!to) violations.push("SOL would go to an address that can't be checked");
          else if (!own.has(to) && !ownWsol.has(to) && !allow.has(to)) solToOthers += lamports;
        }
      } else if (op === 1 || op === 10) {
        // Assign / AssignWithSeed: hands an account to another program.
        const a = acc(0);
        if (!a || own.has(a)) violations.push("it would hand control of your wallet account to another program");
      } else if (op === 0) {
        const from = acc(0), lamports = u64(d, 4);
        if (from && own.has(from) && lamports > 50_000_000n) violations.push(`it would put ${(Number(lamports) / 1e9).toFixed(3)} SOL into a new account`);
      } else if (op === 3 || op === 9) {
        if (acc(0) && own.has(acc(0)!)) violations.push("it creates accounts from your wallet in an unusual way");
      }
    }

    if (program === TOKEN || program === TOKEN_2022) {
      const op = d[0];
      if (op === 4 || op === 13) {
        // Approve [source, delegate, owner] / ApproveChecked [source, mint, delegate, owner]
        const authority = op === 4 ? acc(2) : acc(3);
        if (!authority || own.has(authority)) violations.push("it would let someone else spend your tokens (approve)");
      } else if (op === 6) {
        // SetAuthority [account, current authority]
        if (!acc(1) || own.has(acc(1)!)) violations.push("it would give someone else control of one of your token accounts");
      } else if (op === 9) {
        // CloseAccount [account, destination, owner]
        const dest = acc(1), owner = acc(2);
        if (owner && own.has(owner) && (!dest || (!own.has(dest) && !allow.has(dest)))) violations.push("it would close a token account into someone else's address");
      } else if (op === 3) {
        // Transfer [source, destination, authority]: no mint to check the destination against.
        if (!acc(2) || own.has(acc(2)!)) violations.push("it would move your tokens without saying which token (unchecked transfer)");
      } else if (op === 12) {
        // TransferChecked [source, mint, destination, authority]
        const mint = acc(1), dest = acc(2), authority = acc(3);
        if (!authority || own.has(authority)) {
          const okDest = !!dest && !!mint && [...ctx.own, ...(ctx.allowTo ?? [])].some((o) => ataOf(o, mint).includes(dest));
          if (!okDest) violations.push(`your tokens would go to ${dest ? short(dest) : "an unknown account"}, which isn't yours or the address you chose`);
        }
      }
    }
  }
  if (solToOthers > (ctx.maxSolOutToOthers ?? 0n)) violations.push(`${(Number(solToOthers) / 1e9).toFixed(4)} SOL would go to an address that isn't yours or the one you chose`);
  return { ok: violations.length === 0, violations, unknownPrograms: [...unknownPrograms] };
}

export type GuardMode = "enforce" | "strict" | "warn" | "off";
export function guardModeFromEnv(env: Record<string, string | undefined>): GuardMode {
  // Default "warn": every transaction is checked and anything odd is logged, and flows Outcry
  // builds itself (withdrawals, sweeps) are always blocked on a violation. "enforce" blocks
  // violations everywhere; "strict" also blocks unrecognised programs.
  const v = (env.OUTCRY_TX_GUARD ?? "warn").trim().toLowerCase();
  return v === "strict" || v === "enforce" || v === "off" ? v : "warn";
}

/** Well-known Jito tip accounts (launch bundles tip one of them). */
export const JITO_TIP_ACCOUNTS = [
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
  "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
  "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
  "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
];
