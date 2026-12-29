/**
 * Phoenix perpetuals (Ellipsis Labs) through its official Rise SDK: stock markets
 * (and others) with leverage, traded from the user's own Outcry wallet.
 *
 * This file only talks to Phoenix and builds unsigned transactions; signing,
 * approvals and sending live in stockperps.ts. Server-only (imports the SDK).
 */
import type { PhoenixBuilderConfig } from "./fees.js";
import { createPhoenixClient } from "@ellipsis-labs/rise";
import { ComputeBudgetProgram, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { SolanaRpc } from "./chain.js";

export interface PhxMarket {
  /** Phoenix's symbol, used in API calls (e.g. "TSLA" or "TSLA-PERP"). */
  symbol: string;
  /** Plain ticker (TSLA). */
  ticker: string;
  name: string;
  kind: "crypto" | "stock";
  maxLeverage: number;
  priceUsd: number | null;
  takerFee: number;
  status: string;
  logo: string | null;
}

export interface PhxPosition {
  symbol: string;
  ticker: string;
  subaccount: number;
  side: "long" | "short";
  /** Signed size in units (shares): negative for shorts. */
  units: number;
  entryPriceUsd: number;
  markPriceUsd: number;
  collateralUsd: number;
  liquidationPriceUsd: number | null;
  pnlUsd: number;
  valueUsd: number;
}

export interface PhxTrader {
  registered: boolean;
  /** Collateral that can be withdrawn back to the wallet (main account). */
  freeUsd: number;
  positions: PhxPosition[];
}

export interface PhoenixVenue {
  markets(): Promise<PhxMarket[]>;
  trader(authority: string): Promise<PhxTrader>;
  /** Average fill price for a market order of `units` against the current book (null if the book can't fill it). */
  fillPrice(symbol: string, side: "buy" | "sell", units: number): Promise<{ avg: number | null; mid: number | null }>;
  registerTx(authority: string): Promise<string>;
  /** Phoenix co-signs (onboarding) and sends; returns the signature. */
  sendRegister(signedTx: string, authority: string): Promise<string>;
  depositTx(authority: string, usd: number): Promise<string>;
  orderTx(p: { authority: string; symbol: string; side: "buy" | "sell"; units: number; collateralUsd?: number; reduceOnly?: boolean; tp?: number; sl?: number }): Promise<{ tx: string; estLiquidationUsd: number | null }>;
  withdrawTx(authority: string, usd: number): Promise<string>;
}

const CRYPTO = new Set(["SOL", "BTC", "ETH", "JUP", "BONK", "WIF", "HYPE", "ZEC", "BNB", "XRP", "DOGE", "SUI", "AVAX", "LINK", "NEAR", "TRUMP", "PUMP", "FARTCOIN", "ENA", "TAO", "LTC", "ADA", "AAVE", "PENGU", "kPEPE", "PEPE"]);
const num = (v: unknown) => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : typeof v === "object" && v && "ui" in v ? Number((v as { ui: string }).ui) : NaN;
  return Number.isFinite(n) ? n : NaN;
};
const tickerOf = (symbol: string) => symbol.replace(/-PERP$/i, "").toUpperCase();

type KitIx = { programAddress: string; accounts?: readonly { address: string; role: number }[]; data?: Uint8Array | readonly number[] };
type ApiIx = { programId: string; keys: { pubkey: string; isSigner: boolean; isWritable: boolean }[]; data: number[] };

/** SDK instructions (@solana/kit shape) to web3.js. AccountRole: 0 readonly, 1 writable, 2 readonly signer, 3 writable signer. */
export function kitToWeb3(ix: KitIx | ApiIx): TransactionInstruction {
  if ("programId" in ix) {
    return new TransactionInstruction({ programId: new PublicKey(ix.programId), keys: ix.keys.map((k) => ({ pubkey: new PublicKey(k.pubkey), isSigner: k.isSigner, isWritable: k.isWritable })), data: Buffer.from(ix.data) });
  }
  return new TransactionInstruction({
    programId: new PublicKey(ix.programAddress),
    keys: (ix.accounts ?? []).map((a) => ({ pubkey: new PublicKey(a.address), isSigner: a.role >= 2, isWritable: (a.role & 1) === 1 })),
    data: Buffer.from(ix.data ?? []),
  });
}

/** One unsigned v0 transaction (base64), paid by `payer`, with room for Phoenix's compute needs. */
export async function compileTx(rpc: Pick<SolanaRpc, "latestBlockhash">, payer: string, ixs: TransactionInstruction[]): Promise<string> {
  const { blockhash } = await rpc.latestBlockhash();
  const budget = [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20_000 })];
  const msg = new TransactionMessage({ payerKey: new PublicKey(payer), recentBlockhash: blockhash, instructions: [...budget, ...ixs] }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64");
}

export function riseVenue(opts: { rpc: SolanaRpc; rpcUrl?: string; apiUrl?: string; builder?: PhoenixBuilderConfig }): PhoenixVenue {
  // Flight builder: Phoenix wraps every order Outcry builds with the builder code and charges the
  // builder's registered fee on top of its own (taker orders), paying it to the builder's account.
  const flight = opts.builder ? { flight: { builderAuthority: opts.builder.authority } } : {};
  const builderFee = opts.builder ? opts.builder.feeBps / 10_000 : 0;
  const client = createPhoenixClient({ apiUrl: opts.apiUrl ?? "https://perp-api.phoenix.trade", ...(opts.rpcUrl ? { rpcUrl: opts.rpcUrl } : {}), exchangeMetadata: { stream: false }, ws: false, ...flight } as never) as unknown as {
    api: {
      exchange(): { getMarkets(): Promise<Record<string, unknown>[]>; buildRegisterIxs(r: Record<string, unknown>): Promise<{ instructions: ApiIx[] }>; sendRegisterIxs(r: Record<string, unknown>): Promise<{ signature: string }> };
      markets(): { getLatestMarketsStats(): Promise<{ markets: { symbol: string; mark_price: number }[] }> };
      traders(): { getTraderStateSnapshot(a: string, o: { traderPdaIndex: number }): Promise<{ snapshot: { subaccounts: Record<string, unknown>[] } }> };
      orderbook(): { getOrderbook(s: string): Promise<{ bids: [number, number][]; asks: [number, number][]; mid?: number | null }> };
      orders(): { placeIsolatedMarketOrderEnhanced(r: Record<string, unknown>): Promise<{ instructions: KitIx[]; estimatedLiquidationPriceUsd: number | null }> };
    };
    exchange: { ready(): Promise<unknown> };
    ixs: { buildDepositIxs(p: { authority: string; amount: bigint }): Promise<{ instructions: KitIx[] }>; buildWithdrawIxs(p: { authority: string; amount: bigint }): Promise<{ instructions: KitIx[] }> };
  };
  const atoms = (usd: number) => BigInt(Math.floor(usd * 1e6));
  let marks: { at: number; bySymbol: Map<string, number> } | null = null;
  const markOf = async (symbol: string) => {
    if (!marks || Date.now() - marks.at > 15_000) {
      const s = await client.api.markets().getLatestMarketsStats();
      marks = { at: Date.now(), bySymbol: new Map(s.markets.map((m) => [m.symbol, m.mark_price])) };
    }
    return marks.bySymbol.get(symbol) ?? null;
  };

  return {
    async markets() {
      const list = await client.api.exchange().getMarkets();
      const out: PhxMarket[] = [];
      for (const m of list) {
        const symbol = String(m.symbol);
        const ticker = tickerOf(symbol);
        const meta = (m.metadata ?? {}) as { name?: string | null; classifications?: string[] | null; logoUri?: string | null };
        const tiers = (m.leverageTiers ?? []) as { maxLeverage: number }[];
        const classes = (meta.classifications ?? []).join(" ");
        const kind: PhxMarket["kind"] = CRYPTO.has(ticker) || /crypto|token|coin|meme/i.test(classes) ? "crypto" : "stock";
        out.push({ symbol, ticker, name: meta.name || String(m.displayName ?? ticker), kind, maxLeverage: Math.max(1, ...tiers.map((t) => Number(t.maxLeverage) || 1)), priceUsd: await markOf(symbol).catch(() => null), takerFee: (Number(m.takerFee) || 0) + builderFee, status: String(m.marketStatus ?? ""), logo: meta.logoUri ?? null });
      }
      return out;
    },

    async trader(authority) {
      const r = await client.api.traders().getTraderStateSnapshot(authority, { traderPdaIndex: 0 });
      const subs = r.snapshot.subaccounts ?? [];
      const positions: PhxPosition[] = [];
      let freeUsd = 0;
      for (const sub of subs) {
        const idx = Number(sub.subaccountIndex);
        const margin = sub.margin as { withdrawableQuoteCollateral?: unknown; effectiveCollateral?: unknown; positions?: Record<string, { liquidationPrice?: unknown }> } | undefined;
        if (idx === 0) freeUsd = Math.max(0, num(margin?.withdrawableQuoteCollateral) || 0);
        for (const p of (sub.positions ?? []) as { symbol: string; basePositionUnits?: string; basePositionLots: string; entryPriceUsd?: string }[]) {
          const units = num(p.basePositionUnits);
          if (!Number.isFinite(units) || units === 0) continue;
          const entry = num(p.entryPriceUsd);
          const mark = (await markOf(p.symbol).catch(() => null)) ?? entry;
          const liq = num(margin?.positions?.[p.symbol]?.liquidationPrice);
          positions.push({
            symbol: p.symbol, ticker: tickerOf(p.symbol), subaccount: idx, side: units > 0 ? "long" : "short", units,
            entryPriceUsd: entry, markPriceUsd: mark, collateralUsd: num(margin?.effectiveCollateral) || 0,
            liquidationPriceUsd: Number.isFinite(liq) && liq > 0 ? liq : null, pnlUsd: units * (mark - entry), valueUsd: Math.abs(units) * mark,
          });
        }
      }
      return { registered: subs.length > 0, freeUsd, positions };
    },

    async fillPrice(symbol, side, units) {
      const ob = await client.api.orderbook().getOrderbook(symbol);
      const levels = side === "buy" ? ob.asks : ob.bids;
      let left = units, cost = 0;
      for (const [price, size] of levels) {
        const take = Math.min(left, size);
        cost += take * price;
        left -= take;
        if (left <= 1e-12) break;
      }
      return { avg: left > 1e-9 ? null : cost / units, mid: ob.mid ?? null };
    },

    async registerTx(authority) {
      const r = await client.api.exchange().buildRegisterIxs({ traderAuthority: authority, txFeePayer: authority });
      return compileTx(opts.rpc, authority, r.instructions.map(kitToWeb3));
    },

    async sendRegister(signedTx, authority) {
      const r = await client.api.exchange().sendRegisterIxs({ transaction: signedTx, traderAuthority: authority, txFeePayer: authority, traderPdaIndex: 0, traderSubaccountIndex: 0 });
      return r.signature;
    },

    async depositTx(authority, usd) {
      await client.exchange.ready();
      const r = await client.ixs.buildDepositIxs({ authority, amount: atoms(usd) });
      return compileTx(opts.rpc, authority, r.instructions.map(kitToWeb3));
    },

    async orderTx(p) {
      // Closing triggers trade against the position: a long closes with sells, a short with buys.
      const closeSide = p.side === "buy" ? "sell" : "buy";
      const up = p.side === "buy";
      const trig = (price?: number) => (price ? { side: closeSide, triggerPrice: price } : undefined);
      const greater = up ? trig(p.tp) : trig(p.sl);
      const less = up ? trig(p.sl) : trig(p.tp);
      const r = await client.api.orders().placeIsolatedMarketOrderEnhanced({
        authority: p.authority,
        symbol: p.symbol,
        side: p.side,
        quantity: p.units,
        ...(p.collateralUsd ? { transferAmount: Number(atoms(p.collateralUsd)) } : {}),
        ...(p.reduceOnly ? { isReduceOnly: true } : {}),
        ...(greater || less ? { sizePercent: 100, ...(greater ? { greaterTrigger: greater } : {}), ...(less ? { lessTrigger: less } : {}) } : {}),
      });
      return { tx: await compileTx(opts.rpc, p.authority, r.instructions.map(kitToWeb3)), estLiquidationUsd: r.estimatedLiquidationPriceUsd ?? null };
    },

    async withdrawTx(authority, usd) {
      await client.exchange.ready();
      const r = await client.ixs.buildWithdrawIxs({ authority, amount: atoms(usd) });
      return compileTx(opts.rpc, authority, r.instructions.map(kitToWeb3));
    },
  };
}
