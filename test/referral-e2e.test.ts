import { describe, expect, it } from "vitest";
import { buildServer } from "../src/api/server.js";
import { AccessGate } from "../src/api/gate.js";

describe("referral flow end to end (password gate on, like the live site)", () => {
  it("invite link survives the password page, links the friend, and pays on swaps and leverage fees", async () => {
    const s = await buildServer({ tickMs: 0, simLaunchEveryMs: 0, store: null, gate: new AccessGate(["letmein"]) });
    const join = async (ref?: string) => {
      const pass = await s.f.inject({ method: "POST", url: "/api/gate", payload: { password: "letmein" } });
      const cookie = String(pass.headers["set-cookie"]).split(";")[0]!;
      const sess = (await s.f.inject({ method: "POST", url: "/api/session", headers: { cookie }, payload: ref ? { ref } : {} })).json();
      return { cookie, h: { cookie, authorization: `Bearer ${sess.token}` }, id: sess.user.id as string };
    };

    // 1. The friend opens the invite link: the gate sends them to the password page and back to the same link.
    const open = await s.f.inject({ method: "GET", url: "/terminal.html?ref=redtrap" });
    expect(open.statusCode).toBe(302);
    expect(decodeURIComponent(String(open.headers.location))).toBe("/gate.html?next=/terminal.html?ref=redtrap");

    // 2. Thiago has an account with the handle; the friend arrives with ?ref=redtrap.
    const me = await join();
    await s.f.inject({ method: "PATCH", url: "/api/me", headers: me.h, payload: { handle: "redtrap" } });
    const friend = await join("redtrap");
    let r = (await s.f.inject({ method: "GET", url: "/api/rewards", headers: me.h })).json();
    expect(r).toMatchObject({ invited: 1, trading: 0, sharePct: 50 });

    // 3. The friend swaps $1,000 for real (0.5% charged on-chain through Jupiter's referral fee).
    s.app.growth.recordTrade(friend.id, 1_000, 50);
    // $5 fee, Jupiter keeps 20% -> $4 for Outcry, 50% of that -> $2 to Thiago, $2 to the WOODENG buyback.
    r = (await s.f.inject({ method: "GET", url: "/api/rewards", headers: me.h })).json();
    expect(r.trading).toBe(1);
    expect(r.rewardsUsd).toBeCloseTo(2, 6);

    // 4. A leverage open with a $0.25 Outcry fee: Thiago gets 50% of it (no Jupiter cut).
    s.app.growth.creditFee(friend.id, 0.25);
    r = (await s.f.inject({ method: "GET", url: "/api/rewards", headers: me.h })).json();
    expect(r.rewardsUsd).toBeCloseTo(2.125, 6);
    expect(s.app.growth.revenue).toMatchObject({ buybackOwedUsd: 2.125, teamUsd: 0 });

    // 5. Nobody can refer themselves or be re-assigned later.
    expect(s.app.growth.setReferrer(friend.id, friend.id)).toBe(false);
    expect(s.app.growth.setReferrer(friend.id, me.id)).toBe(false);
    await s.f.close();
  });
});
