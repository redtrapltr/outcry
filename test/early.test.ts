import { describe, expect, it } from "vitest";
import { EarlyRounds, parseMetaDaoLaunches } from "../src/live/early.js";

const now = Date.parse("2026-12-02T12:00:00Z");

describe("early rounds", () => {
  it("reads MetaDAO launches defensively, in raw USDC units or dollars", () => {
    const r = parseMetaDaoLaunches({ launches: [
      { launchAddress: "L1", name: "Mori Finance", symbol: "MORI", minimumRaise: "100000000000", totalCommitted: "350000000000", committerCount: 412, endTime: Math.floor(now / 1000) + 86400 },
      { address: "L2", projectName: "Over", minimumRaise: 250000, totalCommitted: 90000, endsAt: "2026-12-05T00:00:00Z", url: "https://www.metadao.fi/projects/over", image: "https://x.example/o.png" },
      { name: "no id" },
      "junk",
    ] });
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ name: "Mori Finance", goalUsd: 100000, committedUsd: 350000, backers: 412 });
    expect(r[1]).toMatchObject({ name: "Over", goalUsd: 250000, committedUsd: 90000, url: "https://www.metadao.fi/projects/over" });
    expect(parseMetaDaoLaunches([{ id: "L3", tokenName: "Bare" }])[0]!.url).toMatch(/^https:\/\/www\.metadao\.fi\/projects\//);
    expect(parseMetaDaoLaunches({ nope: 1 })).toEqual([]);
  });

  it("drops ended raises, adds admin ones, sorts by soonest close, survives an API outage", async () => {
    let fail = false;
    const er = new EarlyRounds(async () => {
      if (fail) throw new Error("down");
      return [
        { id: "A", name: "Late", endTime: (now + 5 * 864e5) / 1000 },
        { id: "B", name: "Soon", endTime: (now + 1 * 864e5) / 1000 },
        { id: "C", name: "Over", endTime: (now - 864e5) / 1000 },
      ];
    }, () => [{ id: "manual:1", name: "Handpicked", url: "https://example.com", endsAt: new Date(now + 3 * 864e5).toISOString(), addedBy: "redtrap", at: new Date(now).toISOString() }], 0);
    const names = (await er.list(now)).map((r) => r.name);
    expect(names).toEqual(["Soon", "Handpicked", "Late"]);
    fail = true;
    expect((await er.list(now + 1)).map((r) => r.name)).toEqual(["Soon", "Handpicked", "Late"]);
    expect(er.status().lastError).toBe("down");
  });
});
