/**
 * Wallet backup in the browser: make a one-time P-256 key, and open the bundle
 * Turnkey encrypted to it. The recovery phrase / private key exists only here,
 * on the user's screen; Outcry's server only ever relays the encrypted bundle.
 * Loaded on demand from Wallet details.
 */
import { decryptExportBundle, generateP256KeyPair } from "@turnkey/crypto";

export function newTargetKey() {
  const k = generateP256KeyPair();
  return { privateKey: k.privateKey, publicKey: k.publicKeyUncompressed };
}

export async function openBundle(p: { exportBundle: string; organizationId: string; privateKey: string; kind: "phrase" | "key" }): Promise<string> {
  return decryptExportBundle({
    exportBundle: p.exportBundle,
    organizationId: p.organizationId,
    embeddedKey: p.privateKey,
    returnMnemonic: p.kind === "phrase",
    ...(p.kind === "key" ? { keyFormat: "SOLANA" as const } : {}),
  });
}
