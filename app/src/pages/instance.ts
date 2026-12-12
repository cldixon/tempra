import { ApiError, api } from "../api";

/*
 * The instance's settings (TEMPRA-323; tempra-dev service/instances.md, Owner settings): the
 * owner's alone. What the page reads, and the pure parts of drawing it.
 */

/** One of the owner's limits: in force (null: no limit), its default, and whether it is set. */
export interface LimitView {
  value: number | null;
  default: number;
  set: boolean;
}

/** The limits the owner sets, by their API names (PUT /api/v1/instance/limits). */
export type LimitName = "libraries" | "tokens" | "storage_mb";

/** GET /api/v1/instance. */
export interface InstanceInfo {
  signin: "email" | "access";
  agent: { on: boolean; daily_usd: number };
  limits: Record<LimitName, LimitView>;
}

/**
 * The Limits section's rows, in order: each limit's label and the one line on what it guards
 * against (tempra-dev service/limits).
 */
export const LIMIT_ROWS: { name: LimitName; label: string; guards: string }[] = [
  {
    name: "libraries",
    label: "Libraries per person",
    guards: "Keeps a runaway agent from making library after library.",
  },
  {
    name: "tokens",
    label: "Active tokens per person",
    guards: "Keeps forgotten or leaked tokens from piling up.",
  },
  {
    name: "storage_mb",
    label: "Storage per library, MB",
    guards: "Keeps a runaway agent from filling the storage you pay for.",
  },
];

/** A limit's field: its number, or empty for no limit. */
export const limitField = (l: LimitView) => (l.value === null ? "" : String(l.value));

/** A limit's hint: what it guards against, and its default. */
export const limitHint = (guards: string, l: LimitView) =>
  `${guards} Default ${l.default}; empty for no limit.`;

/** What a limit's field sends: empty is no limit (null), else the number as typed. */
export const limitValue = (raw: string): number | null =>
  raw.trim() === "" ? null : Number(raw.trim());

/** What the page says once a limit is saved. */
export function limitSaved(label: string, l: LimitView): string {
  return l.value === null ? `${label}: no limit.` : `${label}: ${l.value}.`;
}

/** GET /api/v1/instance/people. */
export interface InstancePeople {
  people: {
    handle: string;
    email: string;
    created: string;
    owner: boolean;
    create_libraries: boolean;
  }[];
  /** Emails on the invite list with no account yet, newest first. */
  invited: { email: string; invited: string }[];
}

/** One optional part (GET /api/v1/instance/parts, TEMPRA-245). */
export interface Part {
  id: string;
  on: boolean;
  label: string;
  detail: string;
}

/** GET /api/v1/instance/activity: totals, and people and agents seen in each window. */
export interface ActivityCounts {
  accounts: number;
  libraries: number;
  people: { day: number; week: number; month: number };
  agents: { day: number; week: number; month: number };
}

export interface InstanceData {
  instance: InstanceInfo;
  people: InstancePeople;
  /** Null where the instance does not list its parts (the route answers 404). */
  parts: Part[] | null;
  /** Counted from D1, so there whether or not Analytics Engine is bound. */
  activity: ActivityCounts;
}

/** Everything the page shows, in one go. */
export async function loadInstance(): Promise<InstanceData> {
  const [instance, people, parts, activity] = await Promise.all([
    api<InstanceInfo>("/api/v1/instance"),
    api<InstancePeople>("/api/v1/instance/people"),
    api<{ parts: Part[] }>("/api/v1/instance/parts").then(
      (r) => r.parts,
      (e: unknown) => {
        if (e instanceof ApiError && e.status === 404) return null;
        throw e;
      },
    ),
    api<ActivityCounts>("/api/v1/instance/activity"),
  ]);
  return { instance, people, parts, activity };
}

/** The sign-in method in people's words. */
export const SIGNIN_WORDS: Record<InstanceInfo["signin"], string> = {
  email: "Email links",
  access: "Cloudflare Access",
};

/** Whether the instance sends mail, by its optional parts; unknown (no parts route) is no. */
export function mailOn(parts: Part[] | null): boolean {
  return parts?.find((p) => p.id === "email")?.on ?? false;
}

/** How an invited person comes in: the instance's address, then sign-in with that email. */
function signInThere(origin: string, signin: InstanceInfo["signin"]): string {
  return `Send them ${origin}: they sign in there with this address${signin === "access" ? ", and Cloudflare mails them a one-time PIN" : ""}.`;
}

/**
 * What the page says after an invitation, by the server's outcome. Where no mail went out, it
 * says what to send the person: the instance's address, where they sign in with the email invited.
 */
export function invitedWords(
  email: string,
  outcome: string,
  signin: InstanceInfo["signin"],
  origin: string,
) {
  switch (outcome) {
    case "invited":
      return `Invited ${email}. They have an email with a link that signs them in.`;
    case "already":
      return `${email} was invited already.`;
    case "mail_failed":
      return `Invited ${email}, but the email did not go out. ${signInThere(origin, signin)}`;
    default:
      return `Invited ${email}. This instance sends no email. ${signInThere(origin, signin)}`;
  }
}
