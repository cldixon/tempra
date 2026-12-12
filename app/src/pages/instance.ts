import { ApiError, api } from "../api";

/*
 * The instance's settings (TEMPRA-323; tempra-dev service/instances.md, Owner settings): the
 * owner's alone. What the page reads, and the pure parts of drawing it.
 */

/** GET /api/v1/instance. */
export interface InstanceInfo {
  signin: "email" | "access";
  agent: { on: boolean; daily_usd: number };
  /** Whether Analytics Engine is bound: Activity is shown only then. */
  activity: boolean;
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
  /** Null when Activity is off. */
  activity: ActivityCounts | null;
}

/** Everything the page shows, in one go. */
export async function loadInstance(): Promise<InstanceData> {
  const [instance, people, parts] = await Promise.all([
    api<InstanceInfo>("/api/v1/instance"),
    api<InstancePeople>("/api/v1/instance/people"),
    api<{ parts: Part[] }>("/api/v1/instance/parts").then(
      (r) => r.parts,
      (e: unknown) => {
        if (e instanceof ApiError && e.status === 404) return null;
        throw e;
      },
    ),
  ]);
  const activity = instance.activity
    ? await api<ActivityCounts>("/api/v1/instance/activity")
    : null;
  return { instance, people, parts, activity };
}

/** The sign-in method in people's words. */
export const SIGNIN_WORDS: Record<InstanceInfo["signin"], string> = {
  email: "Email links",
  access: "Cloudflare Access",
};

/** What the page says after an invitation, by the server's outcome. */
export function invitedWords(email: string, outcome: string, signin: InstanceInfo["signin"]) {
  switch (outcome) {
    case "invited":
      return `Invited ${email}. They have an email with a link that signs them in.`;
    case "already":
      return `${email} was invited already.`;
    case "mail_failed":
      return `Invited ${email}, but the email did not go out. They can sign in with this address.`;
    default:
      return signin === "access"
        ? `Invited ${email}. They sign in with this address through Cloudflare Access.`
        : `Invited ${email}. This instance sends no email: tell them to sign in with this address.`;
  }
}
