/**
 * Pay from a browser-extension wallet (Phantom, Solflare, Backpack): the server
 * builds a plain transfer to the user's Outcry wallet, the extension signs and sends.
 * Loaded on demand from the Add money sheet.
 */
import { Transaction } from "@solana/web3.js";

type Pk = { toString(): string };
type Provider = {
  publicKey?: Pk | null;
  connect(): Promise<{ publicKey?: Pk } | boolean | void>;
  signAndSendTransaction(tx: Transaction): Promise<{ signature: string } | string>;
};

export function detect(): { name: string; p: Provider } | null {
  const w = window as unknown as Record<string, any>;
  if (w.phantom?.solana?.isPhantom) return { name: "Phantom", p: w.phantom.solana };
  if (w.solflare?.isSolflare) return { name: "Solflare", p: w.solflare };
  if (w.backpack?.solana) return { name: "Backpack", p: w.backpack.solana };
  if (w.backpack?.isBackpack) return { name: "Backpack", p: w.backpack };
  if (w.solana?.signAndSendTransaction) return { name: "your wallet", p: w.solana };
  return null;
}

export async function pay(getTx: (from: string) => Promise<string>): Promise<string> {
  const d = detect();
  if (!d) throw new Error("No Solana wallet found in this browser");
  const r = await d.p.connect();
  const pk = (r && typeof r === "object" && r.publicKey) || d.p.publicKey;
  if (!pk) throw new Error(`${d.name} didn't share an address`);
  const b64 = await getTx(pk.toString());
  const tx = Transaction.from(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
  const res = await d.p.signAndSendTransaction(tx);
  return typeof res === "string" ? res : res.signature;
}
