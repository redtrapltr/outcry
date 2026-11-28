import { describe, expect, it } from "vitest";
import { PrivateMarkets, PRIVATE_COMPANIES, pickToken, parsePinned, type JupToken } from "../src/live/private.js";

const openai = PRIVATE_COMPANIES.find((c) => c.id === "openai")!;
const anthropic = PRIVATE_COMPANIES.find((c) => c.id === "anthropic")!;
const REAL = "PreweJYECqtQwBtpxHL171nL2K6umo692gTm7Q3rpgF";

describe("private markets", () => {
  it("only trusts the verified PreStocks token, never copycats", () => {
    const list: JupToken[] = [
      { id: "AaqG5QoR74KhzsHZw4PBtFMa7QE39pT9E36DMss6pump", name: "OpenAI PreStocks", symbol: "OPENAI", isVerified: false, liquidity: 9e6 },
      { id: "FP4woB4UR3TUGiHJ2T7fzWG8969rsaihQK1E4DW7pBQs", name: "OpenAI PreStocks", symbol: "OPENAI", isVerified: true, liquidity: 5e6 },
      { id: REAL, name: "OpenAI PreStocks", symbol: "OPENAI", isVerified: true, liquidity: 1e6 },
      { id: "PreFakeOpenAIxxxxxxxxxxxxxxxxxxxxxxxxxxxx1", name: "OpenAI Inu", symbol: "OPENAI", isVerified: true, liquidity: 8e6 },
    ];
    expect(pickToken(openai, list)?.id).toBe(REAL);
    expect(pickToken(openai, list.filter((t) => t.id !== REAL))).toBeUndefined();
  });

  it("offers a listed company's tokenized public share, not its old pre-IPO token", () => {
    const list: JupToken[] = [
      { id: "PreAnthropicOldTokenxxxxxxxxxxxxxxxxxxxx1", name: "Anthropic PreStocks", isVerified: true, liquidity: 9e6 },
      { id: "ANTpub11111111111111111111111111111111111", name: "Anthropic tokenized stock", symbol: "ANTx", isVerified: true, liquidity: 2e6 },
    ];
    expect(pickToken(anthropic, list)?.symbol).toBe("ANTx");
  });

  it("resolves chat names from the cache, honours pinned mints, and explains the risk", async () => {
    expect(parsePinned("openai=" + REAL + ", bad=xyz").get("openai")).toBe(REAL);
    const searches: string[] = [];
    const pm = new PrivateMarkets(async (q) => {
      searches.push(q);
      if (q === REAL) return [{ id: REAL, name: "OpenAI PreStocks", symbol: "OPENAI", usdPrice: 1700, isVerified: true }];
      return [];
    }, parsePinned("openai=" + REAL));
    await pm.refresh(true);
    expect(searches).toContain(REAL);
    for (const t of ["OpenAI", "openai pre-ipo", "$OPENAI", "open ai shares"]) expect(pm.mintFor(t), t).toBe(REAL);
    expect(pm.mintFor("SOL")).toBeUndefined();
    expect(pm.noteFor(REAL)).toMatch(/don't own OpenAI shares/);
    expect((await pm.list())[0]!.pinned).toBe(true);
  });
});

describe("IPO watch", () => {
  it("raises one 'listed' event when a verified public share appears, then offers conversion", async () => {
    let listed = false;
    const PRE = "PreOpenAIxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx1";
    const PUB = "OPAIpub1111111111111111111111111111111111111";
    const pm = new PrivateMarkets(async (q) => {
      const out: JupToken[] = [{ id: PRE, name: "OpenAI PreStocks", symbol: "OPENAI", isVerified: true, liquidity: 1e6, usdPrice: 1700 }];
      if (listed && !/prestocks/i.test(q)) out.push({ id: PUB, name: "OpenAI tokenized stock", symbol: "OPAIx", isVerified: true, liquidity: 3e6, usdPrice: 120 });
      return out;
    }, new Map(), 0);
    const events: string[] = [];
    pm.onEvent = (e) => events.push(`${e.kind}:${e.companyId}`);
    await pm.refresh(true);
    expect(pm.get("openai")!.isPublic).toBe(false);
    expect(pm.conversionFor(PRE)).toBeUndefined();
    listed = true;
    await pm.refresh(true);
    await pm.refresh(true);
    expect(events.filter((e) => e === "listed:openai")).toHaveLength(1);
    expect(pm.get("openai")!.mint).toBe(PUB); // new buys get the public share
    expect(pm.conversionFor(PRE)).toMatchObject({ toMint: PUB, toSymbol: "OPAIx" });
    expect(pm.noteFor(PRE)).toMatch(/Pre-IPO token/);
    expect(pm.noteFor(PUB)).toMatch(/Tokenized OpenAI share/);
  });
});
