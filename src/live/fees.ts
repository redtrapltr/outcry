/**
 * Outcry's own fees on leverage. Both are off until configured.
 *
 *  - Jupiter Perps (SOL / BTC / ETH): Jupiter has no integrator fee for perps, so Outcry adds
 *    a transfer of OUTCRY_PERPS_FEE_BPS of the position size to the treasury inside the same
 *    opening transaction. The user sees it in the quote and approves once. Never on closes,
 *    so a position can always be closed even with an empty wallet.
 *  - Phoenix (stocks): Phoenix "Flight" builder fees. Register a builder with Phoenix, then set
 *    OUTCRY_PHOENIX_BUILDER (the builder wallet) and OUTCRY_PHOENIX_BUILDER_FEE_BPS (the fee you
 *    registered, used for the quote shown to users). Phoenix collects it on each order.
 */
import { NATIVE_MINT, createTransferCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { AddressLookupTableAccount, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
/** Hard ceiling on Outcry's perps fee, whatever the env says (1% of position size). */
export const MAX_PERPS_FEE_BPS = 100;

export interface PerpsFeeConfig {
  bps: number;
  treasury: string;
}

export function perpsFeeFromEnv(env: Record<string, string | undefined>): PerpsFeeConfig | undefined {
  const bps = Number(env.OUTCRY_PERPS_FEE_BPS ?? 0);
  const treasury = env.OUTCRY_TREASURY_ADDRESS?.trim();
  if (!treasury || !Number.isFinite(bps) || bps <= 0) return undefined;
  try { new PublicKey(treasury); } catch { return undefined; }
  return { bps: Math.min(MAX_PERPS_FEE_BPS, bps), treasury };
}

export interface PhoenixBuilderConfig {
  authority: string;
  feeBps: number;
}

export function phoenixBuilderFromEnv(env: Record<string, string | undefined>): PhoenixBuilderConfig | undefined {
  const authority = env.OUTCRY_PHOENIX_BUILDER?.trim();
  if (!authority) return undefined;
  try { new PublicKey(authority); } catch { return undefined; }
  const bps = Number(env.OUTCRY_PHOENIX_BUILDER_FEE_BPS ?? 0);
  return { authority, feeBps: Number.isFinite(bps) && bps > 0 ? bps : 0 };
}

/**
 * Append a fee payment (USDC TransferChecked, or a SOL transfer) from `payer` to `treasury`
 * to an unsigned transaction. Returns null if it can't be added safely (e.g. too large),
 * in which case the caller sends the trade without the fee rather than failing it.
 */
export async function appendFee(base64Tx: string, p: { payer: string; treasury: string; asset: "USDC" | "SOL"; amountRaw: bigint; resolveAlt: (t: string) => Promise<string[]> }): Promise<string | null> {
  if (p.amountRaw <= 0n) return null;
  const tx = VersionedTransaction.deserialize(Buffer.from(base64Tx, "base64"));
  if (tx.signatures.some((s) => s.some((b) => b !== 0))) return null; // already signed by someone: don't touch
  const alts = await Promise.all(tx.message.addressTableLookups.map(async (l) => new AddressLookupTableAccount({
    key: l.accountKey,
    state: { deactivationSlot: BigInt("18446744073709551615"), lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: (await p.resolveAlt(l.accountKey.toBase58())).map((a) => new PublicKey(a)) },
  })));
  const msg = TransactionMessage.decompile(tx.message, { addressLookupTableAccounts: alts });
  if (msg.payerKey.toBase58() !== p.payer) return null;
  const payer = new PublicKey(p.payer), to = new PublicKey(p.treasury);
  const ix = p.asset === "SOL"
    ? SystemProgram.transfer({ fromPubkey: payer, toPubkey: to, lamports: p.amountRaw })
    : createTransferCheckedInstruction(getAssociatedTokenAddressSync(new PublicKey(USDC_MINT), payer, true), new PublicKey(USDC_MINT), getAssociatedTokenAddressSync(new PublicKey(USDC_MINT), to, true), payer, p.amountRaw, 6);
  msg.instructions.push(ix);
  try {
    const out = new VersionedTransaction(msg.compileToV0Message(alts));
    const bytes = out.serialize();
    return bytes.length <= 1232 ? Buffer.from(bytes).toString("base64") : null;
  } catch {
    return null;
  }
}

export const treasuryUsdcAccount = (treasury: string) => getAssociatedTokenAddressSync(new PublicKey(USDC_MINT), new PublicKey(treasury), true).toBase58();
export const WSOL = NATIVE_MINT.toBase58();

/**
 * Real-money leverage agents. Off until OUTCRY_AGENT_LEVERAGE=on. No Outcry caps by default:
 * agents use the venue's max leverage and their own per-trade and daily limits. Optional caps:
 * OUTCRY_AGENT_MAX_LEVERAGE, OUTCRY_AGENT_MAX_POSITION_USD.
 */
export function agentLeverageFromEnv(env: Record<string, string | undefined>) {
  const on = /^(on|1|true|yes)$/i.test(env.OUTCRY_AGENT_LEVERAGE?.trim() ?? "");
  const lev = Number(env.OUTCRY_AGENT_MAX_LEVERAGE ?? 250);
  const pos = Number(env.OUTCRY_AGENT_MAX_POSITION_USD ?? Infinity);
  return { on, maxLeverage: Number.isFinite(lev) && lev >= 1.1 ? Math.min(lev, 250) : 250, maxPositionUsd: pos > 0 ? pos : Infinity };
}
