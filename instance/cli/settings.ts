/**
 * Asking for an instance's settings and writing `tempra.config.json`, shared by `tempra setup`
 * (when the folder has none yet) and `bun create tempra`, which bundles this file.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { TempraFile } from "../../worker/config.ts";

export const CONFIG_FILE = "tempra.config.json";

const WORKER_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Asks one question; `null` (no terminal) and a blank answer both take the default. */
export type Ask = (question: string) => string | null;

/** Why `name` is not a Worker name, or null when it is one. */
export function workerNameProblem(name: string): string | null {
  return WORKER_NAME.test(name)
    ? null
    : "A Worker name is lowercase letters, digits and dashes, at most 63, not starting or ending with a dash.";
}

/** Why an instance has no business without a domain: what setup says to a blank one. */
export const DOMAIN_NEEDED =
  "An instance needs a domain in your Cloudflare account, such as docs.example.com: people sign in by email, and Cloudflare sends it only from a domain of yours.";

/** Why `domain` is not a hostname, or null when it is one. */
export function domainProblem(domain: string): string | null {
  if (!domain) return DOMAIN_NEEDED;
  return DOMAIN.test(domain) ? null : "A domain is a hostname such as docs.example.com.";
}

/** A Worker name made from a folder's name, or "tempra". */
export function workerNameFrom(folder: string): string {
  const name = folder
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/, "");
  return name && !workerNameProblem(name) ? name : "tempra";
}

/** Answers given up front (flags such as `--worker` and `--domain`): those are not asked. */
export interface Given {
  worker?: string;
  domain?: string;
}

/**
 * Asks for the Worker's name and its domain, offering `current` as the defaults and skipping what
 * `given` answers; asks again after an answer that is not valid. The render Worker is not part of
 * an instance yet, so it is not asked and `render` stays false.
 */
export function askSettings(
  ask: Ask,
  current: Partial<TempraFile> = {},
  given: Given = {},
): TempraFile {
  const worker =
    given.worker ??
    askUntil(
      ask,
      `Worker name (also names its database, bucket and queues) [${current.worker ?? "tempra"}]:`,
      current.worker ?? "tempra",
      workerNameProblem,
    );
  const givenProblem = given.worker === undefined ? null : workerNameProblem(given.worker);
  if (givenProblem) throw new Error(givenProblem);
  const domainAnswer =
    given.domain ??
    askUntil(
      ask,
      `Domain, in your Cloudflare account, such as docs.example.com${current.domain ? ` [${current.domain}]` : ""}:`,
      current.domain ?? "",
      (a) => domainProblem(a.toLowerCase()),
    );
  const domain = domainAnswer.trim().toLowerCase();
  const domainGivenProblem = given.domain === undefined ? null : domainProblem(domain);
  if (domainGivenProblem) throw new Error(domainGivenProblem);
  return {
    ...current,
    worker,
    domain,
    title: current.title ?? "Tempra",
    render: false,
  };
}

function askUntil(
  ask: Ask,
  question: string,
  fallback: string,
  problem: (answer: string) => string | null,
): string {
  for (let tries = 0; ; tries++) {
    const answer = ask(question)?.trim() || fallback;
    const why = problem(answer);
    if (!why) return answer;
    // With no terminal every answer is the default; asking again would never end.
    if (tries >= 4) throw new Error(why);
    console.log(why);
  }
}

/** The settings file at `path`, or null. */
export function readSettings(path: string): Partial<TempraFile> | null {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf-8")) as Partial<TempraFile>) : null;
}

/** Writes the settings file at `path`, keys in a fixed order. */
export function writeSettings(path: string, settings: Partial<TempraFile>): void {
  const order: (keyof TempraFile)[] = ["worker", "account", "domain", "title", "mail", "render"];
  const sorted: Record<string, unknown> = {};
  for (const key of order) if (settings[key] !== undefined) sorted[key] = settings[key];
  for (const [key, value] of Object.entries(settings)) if (!(key in sorted)) sorted[key] = value;
  writeFileSync(path, `${JSON.stringify(sorted, null, 2)}\n`);
}
