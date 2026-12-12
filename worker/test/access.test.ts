import { describe, expect, test } from "bun:test";
import { accessLogoutUrl, fetchedKeys, verifyAccessToken } from "../src/access";
import { AUD, claims, EMAIL, signer, TEAM } from "./access-jwt";

const app = { team: TEAM, aud: AUD };

describe("Access's token, checked by the Worker (TEMPRA-246)", async () => {
  const s = await signer();
  const keys = async () => [s.jwk];

  test("a valid token gives its email, lower-cased", async () => {
    expect(await verifyAccessToken(await s.sign(claims()), app, keys)).toEqual({
      ok: true,
      email: EMAIL,
    });
    const loud = await s.sign(claims(Date.now(), { email: " Owner@Example.COM " }));
    expect(await verifyAccessToken(loud, app, keys)).toEqual({ ok: true, email: EMAIL });
    // Any verified email: the Worker decides who comes in.
    const other = await s.sign(claims(Date.now(), { email: "someone@example.org" }));
    expect(await verifyAccessToken(other, app, keys)).toEqual({
      ok: true,
      email: "someone@example.org",
    });
  });

  test("everything else fails closed", async () => {
    const now = Date.now();
    const secs = Math.floor(now / 1000);
    const cases: [string, string | null, typeof app][] = [
      ["no token", null, app],
      ["malformed", "a.b", app],
      ["malformed", "x.y.z", app],
      ["not configured", await s.sign(claims()), { ...app, aud: "" }],
      ["not configured", await s.sign(claims()), { ...app, team: "" }],
      ["wrong audience", await s.sign(claims(now, { aud: ["other"] })), app],
      ["wrong audience", await s.sign(claims(now, { aud: undefined })), app],
      [
        "wrong issuer",
        await s.sign(claims(now, { iss: "https://evil.cloudflareaccess.com" })),
        app,
      ],
      ["wrong issuer", await s.sign(claims(now, { iss: TEAM })), app],
      ["expired", await s.sign(claims(now, { exp: secs - 1 })), app],
      ["expired", await s.sign(claims(now, { exp: undefined })), app],
      ["not yet valid", await s.sign(claims(now, { nbf: secs + 3600 })), app],
      ["no email", await s.sign(claims(now, { email: undefined })), app],
      ["no email", await s.sign(claims(now, { email: "not an email" })), app],
      ["unexpected algorithm", await s.sign(claims(), { alg: "HS256" }), app],
      ["unexpected algorithm", await s.sign(claims(), { alg: "none" }), app],
      ["unknown key", await s.sign(claims(), { kid: "other" }), app],
    ];
    for (const [why, token, a] of cases) {
      expect([why, await verifyAccessToken(token, a, keys, now)]).toEqual([
        why,
        { ok: false, why },
      ]);
    }
  });

  test("a token signed by another key, or altered, is refused", async () => {
    const other = await signer();
    const forged = await other.sign(claims());
    expect(await verifyAccessToken(forged, app, keys)).toEqual({
      ok: false,
      why: "bad signature",
    });
    const good = await s.sign(claims());
    const [h, , sig] = good.split(".");
    const p = Buffer.from(
      JSON.stringify(claims(Date.now(), { email: "intruder@example.com" })),
    ).toString("base64url");
    expect(await verifyAccessToken(`${h}.${p}.${sig}`, app, keys)).toEqual({
      ok: false,
      why: "bad signature",
    });
  });

  test("keys come from the team, are cached, and are fetched afresh for a new key id", async () => {
    const asked: string[] = [];
    let served = [s.jwk];
    const source = fetchedKeys(async (url) => {
      asked.push(url);
      return Response.json({ keys: served });
    });
    expect(await source(TEAM, false)).toEqual([s.jwk]);
    expect(await source(TEAM, false)).toEqual([s.jwk]);
    expect(asked).toEqual([`https://${TEAM}/cdn-cgi/access/certs`]);
    const rotated = await signer("key-2");
    served = [rotated.jwk];
    expect((await verifyAccessToken(await rotated.sign(claims()), app, source)).ok).toBe(true);
    expect(asked).toHaveLength(2);
  });

  test("a failing certs endpoint keeps the keys it had, or has none", async () => {
    let up = true;
    const source = fetchedKeys(async () =>
      up ? Response.json({ keys: [s.jwk] }) : new Response("down", { status: 502 }),
    );
    expect(await source(TEAM, true)).toEqual([s.jwk]);
    up = false;
    expect(await source(TEAM, true)).toEqual([s.jwk]);
    expect(await fetchedKeys(async () => new Response("", { status: 500 }))(TEAM, false)).toEqual(
      [],
    );
  });

  test("logout is the team's", () => {
    expect(accessLogoutUrl(TEAM)).toBe(`https://${TEAM}/cdn-cgi/access/logout`);
  });
});
