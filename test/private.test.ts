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
    }, parsePinned("openai=" + REAL), 30 * 60_000, 0);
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
    }, new Map(), 0, 0);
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

describe("catalog and trust", () => {
  const OPENAI = "PreweJYECqtQwBtpxHL171nL2K6umo692gTm7Q3rpgF";
  const ISSUER = "PreStocksIssuer1111111111111111111111111111";
  const catalog: JupToken[] = [
    { id: OPENAI, name: "OpenAI PreStocks", symbol: "OPENAI", isVerified: true, dev: ISSUER, liquidity: 8e5 },
    { id: "PreSaron1111111111111111111111111111111111", name: "Saronic PreStocks", symbol: "SARONC", isVerified: false, dev: ISSUER, liquidity: 2e4 },
    { id: "PreFigure111111111111111111111111111111111", name: "Figure AI tokenized stock (PreStocks)", symbol: "FIGURE", isVerified: false, dev: ISSUER, liquidity: 5e4 },
    { id: "PreScam11111111111111111111111111111111111", name: "Groq PreStocks", symbol: "GROQ", isVerified: false, dev: "SomeoneElse111111111111111111111111111111111", liquidity: 9e6 },
  ];
  const meme: JupToken = { id: "38PgzpJYu2HkiYvV8qePFakB8tuobPdGm2FFEn7Dpump", name: "SpaceX", symbol: "SPACEX", isVerified: true, liquidity: 4e6 };
  const pm = () => new PrivateMarkets(async (q) => (q === "PreStocks" ? catalog : q === "SpaceX" ? [meme] : catalog.filter((t) => (t.name ?? "").toLowerCase().includes(q.toLowerCase()))), new Map(), 0, 0);

  it("finds companies beyond the built-in list, trusting tokens from the same issuer only", async () => {
    const m = pm();
    await m.refresh(true);
    const names = (await m.list()).map((x) => x.company.name);
    expect(names).toEqual(expect.arrayContaining(["OpenAI", "Saronic", "Figure AI"]));
    expect(names).not.toContain("Groq"); // unverified, unknown issuer
    expect(m.mintFor("saronic")).toBe("PreSaron1111111111111111111111111111111111");
  });

  it("never lists a meme coin as a company's public shares", async () => {
    const m = pm();
    await m.refresh(true);
    expect(m.get("spacex")).toBeUndefined();
    expect(pickToken(PRIVATE_COMPANIES.find((c) => c.id === "spacex")!, [meme])).toBeUndefined();
  });

  it("spots the company in a chat message", async () => {
    const m = pm();
    await m.refresh(true);
    expect(m.findInText("buy $20 of Figure AI pre-ipo")).toBe("Figure AI");
    expect(m.findInText("buy $5 of SOL")).toBeUndefined();
  });
});
