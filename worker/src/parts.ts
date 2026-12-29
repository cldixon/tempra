/**
 * The instance's optional parts (TEMPRA-245; tempra-dev: service/instances, Required and optional
 * parts): which are on, from the bindings and secrets the Worker was given, in plain words for the
 * owner's settings page (`GET /api/v1/instance/parts`). A minimal instance is the Worker, LIBRARY,
 * ACCOUNT_FEEDS, DB, BLOBS, OAUTH_KV, the daily cron and SWEEP_QUEUE; everything here may be
 * missing, and Tempra works a little less fully without it. Free of Worker APIs: it only looks.
 */

export type PartId = "email" | "agent" | "images" | "render" | "posters" | "limits" | "feedback";

export interface Part {
  id: PartId;
  on: boolean;
  label: string;
  /** What the owner gets with it on, or what is missing with it off. */
  detail: string;
}

/** The optional bindings, as present or not; the generated Env types them as always bound. */
export type OptionalBindings = Partial<
  Pick<
    Env,
    | "EMAIL"
    | "MAIL_QUEUE"
    | "AGENT_QUEUE"
    | "IMAGES"
    | "WRITE_LIMITER"
    | "REQUEST_LIMITER"
    | "SESSION_LIMITER"
  >
> & { RENDER?: unknown };

/** The Worker's env with its optional bindings typed as optional: read them only through this. */
export function optional(env: Env): OptionalBindings {
  return env as unknown as OptionalBindings;
}

/** Whether all three rate limiters are bound. */
export function limitersBound(env: Env): boolean {
  const o = optional(env);
  return !!(o.WRITE_LIMITER && o.REQUEST_LIMITER && o.SESSION_LIMITER);
}

/** Whether @tempra can be asked: a model (the key, or local dev's stand-in) and its queue. */
export function agentOn(env: Env): boolean {
  const model = !!env.ANTHROPIC_API_KEY || (env.AGENT_MODEL === "fake" && env.DEV_SIGNIN === "1");
  return model && !!optional(env).AGENT_QUEUE;
}

/** Whether mail can be sent: the EMAIL binding, a sending address and the mail queue. */
export function emailOn(env: Env): boolean {
  const o = optional(env);
  return !!(o.EMAIL && env.MAIL_FROM && o.MAIL_QUEUE);
}

/** Whether agents are offered the feedback tool: Brutal's address and an ingest key, both set. */
export function feedbackOn(env: Pick<Env, "BRUTAL_URL" | "BRUTAL_INGEST_KEY">): boolean {
  return !!(env.BRUTAL_URL?.trim() && env.BRUTAL_INGEST_KEY?.trim());
}

const pick = (on: boolean, yes: string, no: string) => (on ? yes : no);

/** Each optional part, on or off, in the order the settings page lists them. */
export function instanceParts(env: Env): Part[] {
  const o = optional(env);
  const email = emailOn(env);
  const agent = agentOn(env);
  const images = !!o.IMAGES;
  const render = !!o.RENDER;
  const limits = limitersBound(env);
  const feedback = feedbackOn(env);
  return [
    {
      id: "email",
      on: email,
      label: "Email",
      detail: pick(
        email,
        "Sign-in links, invitations and notifications are mailed.",
        "No mail is sent: invitations are links you copy, and notifications stay in the bell.",
      ),
    },
    {
      id: "agent",
      on: agent,
      label: "@tempra",
      detail: pick(
        agent,
        "@tempra answers comments that mention it, on this instance's Anthropic key.",
        "@tempra is off: a mention of it is plain text. It needs an Anthropic key and its queue.",
      ),
    },
    {
      id: "images",
      on: images,
      label: "Image resizing",
      detail: pick(
        images,
        "Images are scaled for readers and agents.",
        "Images are served as they were uploaded, and an agent can't be sent one over 2 MB.",
      ),
    },
    {
      id: "render",
      on: render,
      label: "Diagrams drawn on the server",
      detail: pick(
        render,
        "Agents see diagrams drawn, and writes are checked for diagrams that don't draw.",
        "Diagrams aren't drawn on the server; the app still draws them in the browser.",
      ),
    },
    {
      id: "posters",
      on: render,
      label: "Video posters",
      detail: pick(
        render,
        "Agents can make a video's poster from one of its frames.",
        "Agents can't make a video's poster; upload a poster image beside the video instead.",
      ),
    },
    {
      id: "limits",
      on: limits,
      label: "Per-minute limits",
      detail: pick(
        limits,
        "Writes and requests are limited per minute, so a runaway agent is slowed down.",
        "Nothing is limited per minute.",
      ),
    },
    {
      id: "feedback",
      on: feedback,
      label: "Agent feedback",
      detail: pick(
        feedback,
        "Agents can report problems with Tempra's tools. Reports go to your Brutal.",
        "Agents can't report problems with Tempra's tools. It needs the address and a key of a Brutal of yours.",
      ),
    },
  ];
}

const warned = new Set<string>();

/** Logs a missing part once per isolate, not once per request. */
export function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(JSON.stringify({ part_missing: key, message }));
}
