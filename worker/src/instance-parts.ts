import type { Context, Hono } from "hono";
import { instanceParts } from "./parts";

// biome-ignore lint/suspicious/noExplicitAny: the app's env type is generic here.
type C = Context<any>;

/**
 * `GET /api/v1/instance/parts` (TEMPRA-245): the instance's optional parts and which are on, in
 * plain words, for the owner's settings page (TEMPRA-323). The owner's alone, from a session, as
 * `/api/v1/instance/people` is: `owner` refuses anyone else the same way.
 */
export function registerInstanceParts(
  // biome-ignore lint/suspicious/noExplicitAny: mounted on the app whatever its env.
  app: Hono<any>,
  owner: (c: C) => Promise<unknown>,
) {
  app.get("/api/v1/instance/parts", async (c) => {
    await owner(c);
    return c.json({ parts: instanceParts(c.env as Env) });
  });
}
