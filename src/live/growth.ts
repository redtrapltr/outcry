/**
 * Growth mechanics for real-money trading:
 *  - Volume tiers: the more you trade in 30 days, the lower your effective fee.
 *    Jupiter's referral fee can't go below 0.5%, so every trade pays 0.5% and the
 *    difference to your tier is credited back as a rebate.
 *  - Referrals: whoever brought you in earns half of Outcry's fee on your real trades.
 *  - Revenue split (of what Outcry keeps after Jupiter's cut and the user's rebate):
 *      crypto trades: 50% referrer (if any), 50% WOODENG buyback; a fee with no referrer: 50% team, 50% buyback
 *      stock trades:  50% referrer (if any), 50% team;            a fee with no referrer: 100% team
 *  - Live-access waitlist: users request real-money access; admins approve.
 */
import { nowIso } from "../core/infra.js";

export interface Tier {
  name: string;
  minVolumeUsd: number;
  feeBps: number;
}

export const BASE_FEE_BPS = 50;
export const TIERS: Tier[] = [
  { name: "Floor", minVolumeUsd: 0, feeBps: 50 },
  { name: "Pit", minVolumeUsd: 10_000, feeBps: 40 },
  { name: "Whale", minVolumeUsd: 100_000, feeBps: 30 },
];
/** Share of Outcry's fee paid to the referrer (of the fee net of the user's rebate). */
export const REFERRAL_SHARE = 0.5;
/** Share of Outcry's fee on crypto trades that buys back WOODENG. */
export const BUYBACK_SHARE = 0.5;
export type FeeKind = "crypto" | "stocks";

/** How one fee (USD Outcry keeps) is divided. */
export function splitFee(netUsd: number, kind: FeeKind, referred: boolean) {
  const referrerUsd = referred ? netUsd * REFERRAL_SHARE : 0;
  const buybackUsd = kind === "crypto" ? netUsd * BUYBACK_SHARE : 0;
  return { referrerUsd, buybackUsd, teamUsd: Math.max(0, netUsd - referrerUsd - buybackUsd) };
}
const DAY = 86_400_000;

export type PlanId = "free" | "pro" | "sniper";
export interface Plan {
  id: PlanId;
  name: string;
  /** USD per month (annual: 2 months free). */
  priceUsd: number;
  /** Effective Outcry fee (rebated down from the 0.5% charged on-chain). */
  feeBps: number;
  /** How many agents can trade real money at once. */
  realAgents: number;
  perks: string[];
}

export const PLANS: Record<PlanId, Plan> = {
  free: { id: "free", name: "Free", priceUsd: 0, feeBps: 50, realAgents: 2, perks: ["Real-money trading, 0.5% fee per trade", "Unlimited paper trading", "2 AI agents trading real money", "Fees drop as your volume grows"] },
  pro: { id: "pro", name: "Pro", priceUsd: 49, feeBps: 35, realAgents: 10, perks: ["0.35% fee per trade", "10 AI agents trading real money", "Price-gap alerts on tokenized stocks", "Priority execution (soon)"] },
  sniper: { id: "sniper", name: "Sniper", priceUsd: 199, feeBps: 25, realAgents: 25, perks: ["0.25% fee per trade", "25 AI agents trading real money", "Everything in Pro", "Sub-second launch detection (soon)", "Jito bundles for snipes (soon)", "Real pump.fun launches with disclosed multi-wallet Jito bundles"] },
};

export interface Subscription {
  plan: PlanId;
  until: number;
  payments: { at: string; usd: number; months: number; signature?: string }[];
}

export interface AccessRequest {
  userId: string;
  handle?: string;
  note: string;
  at: string;
  status: "pending" | "approved" | "denied";
  decidedAt?: string;
  decidedBy?: string;
}

export interface RewardClaim {
  id: string;
  userId: string;
  handle?: string;
  usd: number;
  referralUsd: number;
  rebateUsd: number;
  address: string;
  at: string;
  status: "pending" | "paid";
  paidAt?: string;
  signature?: string;
}

/** Smallest cash-out, so network fees stay a rounding error. */
export const MIN_CLAIM_USD = 5;

export class Growth {
  /** userId -> trades (time, USD notional), last 30 days are what count. */
  readonly volume = new Map<string, { t: number; usd: number }[]>();
  /** USD owed back to the user (tier rebates) and to referrers (referral rewards). */
  readonly rebates = new Map<string, number>();
  readonly referralRewards = new Map<string, number>();
  /** userId -> referrer userId. */
  readonly referredBy = new Map<string, string>();
  readonly access = new Map<string, AccessRequest>();
  /** Paid plans (Pro / Sniper). */
  readonly subs = new Map<string, Subscription>();
  /** Pro perk: Telegram ping when an xStocks/Ondo gap passes the user's threshold. */
  readonly spreadAlerts = new Map<string, { minPct: number; sizeUsd: number; since: string }>();
  /** Everything a referrer has ever earned (referralRewards is what's still unclaimed). */
  readonly lifetimeRewards = new Map<string, number>();
  /** Revenue ledger (USD): what's owed to the WOODENG buyback and what the team keeps. */
  readonly revenue = { buybackOwedUsd: 0, buybackFundedUsd: 0, teamUsd: 0, referrersUsd: 0, cryptoFeesUsd: 0, stockFeesUsd: 0 };
  /** Cash-out requests for rewards (referrals + fee rebates), paid by an admin to the user's Outcry wallet. */
  readonly rewardClaims = new Map<string, RewardClaim>();
  /** Leverage: paper positions (open / closed) and real Jupiter Perps orders, per user. */
  readonly paperPerps = new Map<string, import("./perps.js").PaperPerp[]>();
  readonly paperPerpsClosed = new Map<string, import("./perps.js").PaperPerpClose[]>();
  readonly perpTrades = new Map<string, import("./perps.js").PerpTrade[]>();
  /** Early rounds an admin added by hand (id -> round). */
  readonly earlyRounds = new Map<string, import("./early.js").ManualRound>();
  /** IPO watch: recent events per company (newest first, max 10). */
  readonly ipoEvents = new Map<string, { companyId: string; name: string; kind: string; text: string; at: string }[]>();
  /** AI fuel payments waiting for on-chain confirmation (withdrawal id -> order). Persisted so a restart can't lose one. */
  readonly fuelOrders = new Map<string, { userId: string; pack: string; mint: string | null; amount: number; used?: boolean; at: string }>();
  /** The user's active plan (free when none or expired). */
  planOf(userId: string, now = Date.now()): Plan {
    const s = this.subs.get(userId);
    return s && s.until > now ? PLANS[s.plan] : PLANS.free;
  }

  planFeeBps(userId: string) {
    const p = this.planOf(userId);
    return p.id === "free" ? undefined : p.feeBps;
  }

  /** Price for a plan: annual = 10 months. */
  static priceFor(plan: PlanId, months: 1 | 12) {
    return PLANS[plan].priceUsd * (months === 12 ? 10 : 1);
  }

  /** Activate (or extend) a plan after a confirmed payment. Upgrading replaces the plan from now. */
  activate(userId: string, plan: PlanId, months: 1 | 12, usd: number, signature?: string, now = Date.now()) {
    if (plan === "free") throw new Error("Nothing to pay for the free plan");
    const cur = this.subs.get(userId);
    const base = cur && cur.plan === plan && cur.until > now ? cur.until : now;
    const s: Subscription = { plan, until: base + months * 30 * DAY, payments: [...(cur?.payments ?? []), { at: nowIso(), usd, months, signature }] };
    this.subs.set(userId, s);
    return s;
  }

  volume30d(userId: string, now = Date.now()) {
    const l = this.volume.get(userId) ?? [];
    const cut = now - 30 * DAY;
    if (l.length && l[0]!.t < cut) this.volume.set(userId, l.filter((x) => x.t >= cut));
    return (this.volume.get(userId) ?? []).reduce((s, x) => s + x.usd, 0);
  }

  tierFor(userId: string, now = Date.now()) {
    const v = this.volume30d(userId, now);
    const tier = [...TIERS].reverse().find((t) => v >= t.minVolumeUsd) ?? TIERS[0]!;
    const plan = this.planFeeBps?.(userId);
    const feeBps = plan !== undefined ? Math.min(plan, tier.feeBps) : tier.feeBps;
    const next = TIERS.find((t) => t.minVolumeUsd > v);
    return {
      name: tier.name,
      feeBps,
      volume30dUsd: v,
      next: next ? { name: next.name, feeBps: next.feeBps, remainingUsd: next.minVolumeUsd - v } : null,
      rebateOwedUsd: this.rebates.get(userId) ?? 0,
      planApplied: plan !== undefined && plan < tier.feeBps,
    };
  }

  /**
   * Record a filled real trade. `chargedBps` is what was actually charged on-chain
   * (0 when the referral fee wasn't applied).
   */
  recordTrade(userId: string, usd: number, chargedBps: number, now = Date.now(), kind: FeeKind = "crypto") {
    if (!(usd > 0)) return { rebateUsd: 0, referralUsd: 0 };
    const tier = this.tierFor(userId, now);
    const l = this.volume.get(userId) ?? [];
    l.push({ t: now, usd });
    this.volume.set(userId, l);
    let rebateUsd = 0, referralUsd = 0;
    if (chargedBps > 0) {
      rebateUsd = (usd * Math.max(0, chargedBps - tier.feeBps)) / 10_000;
      if (rebateUsd > 0) this.rebates.set(userId, (this.rebates.get(userId) ?? 0) + rebateUsd);
      // Jupiter keeps 20% of the referral fee; the split is of what Outcry keeps after the rebate.
      const outcryNet = Math.max(0, (usd * chargedBps) / 10_000 * 0.8 - rebateUsd);
      referralUsd = this.split(userId, outcryNet, kind).referrerUsd;
    }
    return { rebateUsd, referralUsd };
  }

  /** Divide a fee Outcry kept between the referrer, the buyback and the team. */
  private split(userId: string, netUsd: number, kind: FeeKind, buybackPaidDirectly = false) {
    const ref = this.referredBy.get(userId);
    const s = splitFee(netUsd, kind, !!ref);
    if (ref && s.referrerUsd > 0) {
      this.referralRewards.set(ref, (this.referralRewards.get(ref) ?? 0) + s.referrerUsd);
      this.lifetimeRewards.set(ref, (this.lifetimeRewards.get(ref) ?? 0) + s.referrerUsd);
    }
    const r = this.revenue;
    r.referrersUsd += s.referrerUsd;
    r.teamUsd += s.teamUsd;
    r.buybackOwedUsd += s.buybackUsd;
    if (buybackPaidDirectly) r.buybackFundedUsd += s.buybackUsd;
    if (kind === "crypto") r.cryptoFeesUsd += netUsd; else r.stockFeesUsd += netUsd;
    return s;
  }

  /**
   * A fee Outcry collected in full (leverage: its perps fee or Phoenix builder fee, no
   * Jupiter cut): the referrer gets REFERRAL_SHARE of it.
   */
  creditFee(userId: string, feeUsd: number, kind: FeeKind = "crypto", buybackPaidDirectly = false) {
    if (!(feeUsd > 0)) return 0;
    return this.split(userId, feeUsd, kind, buybackPaidDirectly).referrerUsd;
  }

  /** Admin sent money to the buyback wallet by hand (for swap fees collected by Jupiter's referral account). */
  recordBuybackFunding(usd: number) {
    if (usd > 0) this.revenue.buybackFundedUsd += usd;
  }

  /** Who referred this user, if anyone (perps sends the buyback share straight to the buyback wallet). */
  isReferred(userId: string) {
    return this.referredBy.has(userId);
  }

  /** A new user arrived through `referrerId`'s link (once; no self-referral). */
  setReferrer(userId: string, referrerId: string) {
    if (userId === referrerId || this.referredBy.has(userId)) return false;
    this.referredBy.set(userId, referrerId);
    return true;
  }

  referralStats(userId: string) {
    let invited = 0, trading = 0;
    for (const [friend, r] of this.referredBy) {
      if (r !== userId) continue;
      invited++;
      if ((this.volume.get(friend) ?? []).length) trading++;
    }
    return { invited, trading, rewardsUsd: this.referralRewards.get(userId) ?? 0, lifetimeUsd: this.lifetimeRewards.get(userId) ?? 0, sharePct: REFERRAL_SHARE * 100 };
  }

  /** Unclaimed rewards: referral share plus volume-tier rebates. */
  claimable(userId: string) {
    const referralUsd = this.referralRewards.get(userId) ?? 0;
    const rebateUsd = this.rebates.get(userId) ?? 0;
    return { referralUsd, rebateUsd, usd: referralUsd + rebateUsd };
  }

  /** Move the unclaimed balance into a payout request to the user's own wallet. */
  claim(userId: string, handle: string | undefined, address: string, now = new Date()) {
    const c = this.claimable(userId);
    if (c.usd + 1e-9 < MIN_CLAIM_USD) throw new Error(`You can cash out from $${MIN_CLAIM_USD} (you have $${c.usd.toFixed(2)})`);
    const id = `rw_${now.getTime().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const r: RewardClaim = { id, userId, handle, usd: c.usd, referralUsd: c.referralUsd, rebateUsd: c.rebateUsd, address, at: now.toISOString(), status: "pending" };
    this.rewardClaims.set(id, r);
    this.referralRewards.set(userId, 0);
    this.rebates.set(userId, 0);
    return r;
  }

  claimsOf(userId: string) {
    return [...this.rewardClaims.values()].filter((c) => c.userId === userId).sort((a, b) => b.at.localeCompare(a.at));
  }

  pendingClaims() {
    return [...this.rewardClaims.values()].filter((c) => c.status === "pending").sort((a, b) => a.at.localeCompare(b.at));
  }

  markClaimPaid(id: string, signature: string) {
    const c = this.rewardClaims.get(id);
    if (!c) throw new Error("No such payout");
    c.status = "paid";
    c.paidAt = nowIso();
    c.signature = signature;
    this.rewardClaims.set(id, c);
    return c;
  }

  // --- live access -----------------------------------------------------------
  requestAccess(userId: string, handle: string | undefined, note: string) {
    const prev = this.access.get(userId);
    if (prev?.status === "approved") return prev;
    const r: AccessRequest = { userId, handle, note: note.slice(0, 280), at: nowIso(), status: "pending" };
    this.access.set(userId, r);
    return r;
  }

  decide(userId: string, approve: boolean, by: string) {
    const r = this.access.get(userId);
    if (!r) throw new Error("No request from this user");
    r.status = approve ? "approved" : "denied";
    r.decidedAt = nowIso();
    r.decidedBy = by;
    return r;
  }

  isApproved(userId: string) {
    return this.access.get(userId)?.status === "approved";
  }

  pending() {
    return [...this.access.values()].filter((r) => r.status === "pending").sort((a, b) => a.at.localeCompare(b.at));
  }
}
