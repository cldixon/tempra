import type { Me } from "../ui";

/*
 * The account's pages (TEMPRA-14; take 4): first run, Agents, Invitations and Account. The pure parts they share; each page is its own component beside this file.
 */

// ---------------------------------------------------------------- agents

export interface TokenRow {
  id: string;
  library: string;
  actor: string;
  scope: string;
  prefix: string | null;
  expires: string | null;
  mcp_tiers: string;
  created_by: string | null;
  revoked: string | null;
}

export interface Minted {
  secret: string;
  actor: string;
  library: string;
}

/** Apps connected over OAuth (claude.ai, Claude Code) and what each may reach. */
export interface AppGrant {
  id: string;
  app: string;
  actor: string | null;
  libraries: "all" | string[];
  access: "read" | "write";
  prefix: string | null;
  tiers: "all" | "files";
  /** May create libraries owned by the person (TEMPRA-100). */
  create_libraries?: boolean;
  created: string;
}

/** A token that can act now: not revoked, not expired. */
export const liveToken = (t: TokenRow, now: number) =>
  !t.revoked && (t.expires === null || Date.parse(t.expires) > now);

/**
 * The library New token starts on: `?library=` (owner/slug) when the person may mint on it (their
 * own libraries are listed by slug alone), else the first.
 */
export function chosenLibrary(
  libraries: string[],
  library: string | null,
  me: Me | null,
): string | undefined {
  if (!library) return libraries[0];
  if (libraries.includes(library)) return library;
  const own =
    me && library.startsWith(`${me.handle}/`) ? library.slice(me.handle.length + 1) : null;
  return own && libraries.includes(own) ? own : libraries[0];
}

// ---------------------------------------------------------------- invitations

export interface PendingInvitation {
  id: string;
  owner: string;
  slug: string;
  /** The library's title, if it has one. */
  title?: string | null;
  role: "read" | "write";
  /** Who invited. */
  handle: string;
  created?: string;
  expires: string;
}

// ---------------------------------------------------------------- the account page

export interface AccountData {
  email: string;
  handle: string;
  /** The account's name, or null (TEMPRA-54). */
  name: string | null;
  actor: string;
  sessions: {
    id: string;
    created: string;
    last_seen: string;
    user_agent: string | null;
    current: boolean;
  }[];
  /** The account's passkeys, newest first (TEMPRA-327). */
  passkeys: { id: string; name: string | null; created: string; last_used: string | null }[];
  usage: { libraries: number; tokens: number };
  limits: { libraries: number; tokens: number };
  /** Whether this instance sends mail: without it there is no email switch and no email change. */
  mail: boolean;
  /** Whether this is the instance's owner, whose account cannot be deleted. */
  owner: boolean;
}

export const DONE: Record<string, string> = {
  email: "Your email is changed.",
};

// ---------------------------------------------------------------- notification mail

/** The one email switch (TEMPRA-189): mentions and replies by email, or not. */
export interface MailPrefs {
  email: boolean;
}
