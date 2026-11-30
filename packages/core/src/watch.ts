import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { credentialArgs, credentialEnv, issueReadAccess, resolveCredentials } from "./auth.js";
import { githubSlug, safeName, upstreamUrl } from "./config.js";
import { forkTip, landedByForklift } from "./context.js";
import { git } from "./git.js";
import { runBuildOnly, runPublishOnly, runSync, type SyncOptions } from "./sync.js";

/**
 * `all`: build and publish in this one process.
 * `build`: build only, and leave each result in the hand-off directory. Needs
 *   the agent's credentials and at most read access to the fork.
 * `publish`: publish what a builder left there. Needs the credentials that can
 *   push, and runs no code from the fork or from upstream.
 */
export type Role = "all" | "build" | "publish";

export interface WatchOptions {
  /** Forks to keep in sync: "owner/repo", a git URL, or a path to a clone. */
  repos: string[];
  /** Time between passes, in milliseconds. */
  everyMs: number;
  /**
   * While a sync is waiting on somebody (a pull request to merge, a conflict to
   * settle), how often to look at the fork's branch between passes. When
   * somebody has moved it, the next pass starts at once. Default: 5 minutes;
   * 0 turns this off.
   */
  checkEveryMs?: number;
  /** Run one pass and return. */
  once?: boolean;
  role?: Role;
  /** Directory shared by a builder and a publisher. Required for those roles. */
  handoff?: string;
  /**
   * Directory where a publisher running as a GitHub App leaves short-lived
   * read-only tokens, so a builder can fetch private forks without a
   * credential of its own. Default: $FORKLIFT_ACCESS.
   */
  access?: string;
  /** Where clones are kept. Default: $FORKLIFT_HOME or ~/.cache/forklift. */
  home?: string;
  sync?: Pick<SyncOptions, "dryRun" | "pullRequest" | "noAgent">;
  log?: (line: string) => void;
  signal?: AbortSignal;
}

export function forkliftHome(): string {
  return (
    process.env.FORKLIFT_HOME ??
    path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), ".cache"), "forklift")
  );
}

/** True when `dir` is a complete clone of `url`: it knows its remote, and its branch has a commit. */
async function usableClone(dir: string, url: string): Promise<boolean> {
  const exists = await fs.stat(path.join(dir, "HEAD")).then(() => true, () => false);
  if (!exists) return false;
  const origin = await git(dir, ["config", "--get", "remote.origin.url"], { allowFailure: true });
  if (origin.code !== 0 || origin.stdout.trim() !== url) return false;
  const head = await git(dir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { allowFailure: true });
  return head.code === 0;
}

/** A local clone for `spec`, made on first use. */
export async function ensureClone(spec: string, home: string, log: (line: string) => void): Promise<string> {
  const asPath = path.resolve(spec);
  const isLocal = await fs.stat(asPath).then((s) => s.isDirectory(), () => false);
  if (isLocal) return asPath;

  const url = upstreamUrl(spec);
  const dir = path.join(home, "repos", `${safeName(spec)}.git`);
  if (await usableClone(dir, url)) return dir;

  // Not there, or left half-made by a clone that was cut short (a restart, a
  // dropped connection). Clone beside it and move the result into place, so
  // a directory at this path is always a whole clone.
  log(`cloning ${spec}`);
  const partial = `${dir}.cloning`;
  await fs.mkdir(path.dirname(dir), { recursive: true });
  await fs.rm(partial, { recursive: true, force: true });
  const credentials = await resolveCredentials(githubSlug(url));
  // Bare: Forklift works in its own workspace and never needs a second checkout.
  await git(path.dirname(dir), [...credentialArgs(credentials, url), "clone", "--quiet", "--bare", url, partial], {
    env: credentialEnv(credentials),
  });
  await fs.rm(dir, { recursive: true, force: true });
  await fs.rename(partial, dir);
  return dir;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    // Whichever comes first, the other is taken down: nothing is left on the signal.
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** A sync that cannot go further until the fork's branch moves. */
export interface Awaiting {
  /** The clone to look in. */
  cwd: string;
  /** The fork's commit the pass worked from. */
  head: string;
  /**
   * Waiting only to see what becomes of a build handed to a publisher. Over
   * once Forklift lands it; if it becomes a pull request, the wait goes on.
   */
  handedOver: boolean;
}

export interface PassResult {
  repo: string;
  /** What happened, in one line. */
  summary?: string;
  error?: string;
  /** Set when a change to the fork's branch is what this sync is waiting for. */
  awaiting?: Awaiting;
}

/** Outcomes of a whole sync that leave it waiting on a person. */
const WAITING_ON_SOMEBODY = new Set(["proposed", "needs-review", "pending", "blocked", "waiting"]);

/** Go through every repository once. One failing repository does not stop the others. */
export async function runPass(options: WatchOptions): Promise<PassResult[]> {
  const log = options.log ?? (() => {});
  const home = options.home ?? forkliftHome();
  const role = options.role ?? "all";
  if (role !== "all" && !options.handoff) {
    throw new Error(`The ${role} role needs a hand-off directory (--handoff or FORKLIFT_HANDOFF).`);
  }
  const results: PassResult[] = [];
  for (const repo of options.repos) {
    if (options.signal?.aborted) break;
    const tag = (line: string) => log(`[${repo}] ${line}`);
    try {
      const slug = githubSlug(upstreamUrl(repo));
      const access = options.access ?? process.env.FORKLIFT_ACCESS;
      // First of all, so a builder waiting on this is not kept waiting by a slow clone.
      if (role === "publish" && access && slug) await issueReadAccess(slug, access);
      const cwd = await ensureClone(repo, home, tag);
      const file = options.handoff ? path.join(options.handoff, `${safeName(repo)}.bundle`) : "";
      let summary: string;
      let awaiting: Awaiting | undefined;
      if (role === "build") {
        const report = await runBuildOnly({ cwd, out: file, noAgent: options.sync?.noAgent, log: tag });
        summary = report.skipped
          ? `${report.skipped.outcome}: ${report.skipped.summary}`
          : report.merge
            ? `built a merge of ${report.merge.commits} upstream commit${report.merge.commits === 1 ? "" : "s"}${report.openConflicts ? ", then blocked on a conflict" : ""}`
            : "blocked on a conflict; nothing could be merged";
        // Everything but "up to date" ends with the fork's branch about to
        // move: a publisher landing the build, or a person merging or fixing.
        if (report.skipped?.outcome !== "up-to-date") {
          awaiting = { cwd, head: report.fork, handedOver: !report.skipped && !report.openConflicts };
        }
      } else if (role === "publish") {
        const ready = await fs.stat(file).then(() => true, () => false);
        if (!ready) {
          summary = "no build to publish yet";
        } else {
          const result = await runPublishOnly({ cwd, file, ...options.sync, log: tag });
          summary = `${result.outcome}: ${result.summary}`;
        }
      } else {
        const result = await runSync({ cwd, ...options.sync, log: tag });
        summary = `${result.outcome}: ${result.summary}`;
        if (WAITING_ON_SOMEBODY.has(result.outcome)) awaiting = { cwd, head: result.fork, handedOver: false };
      }
      tag(summary);
      results.push({ repo, summary, awaiting });
    } catch (err) {
      const error = (err as Error).message;
      tag(`failed: ${error}`);
      results.push({ repo, error });
    }
  }
  return results;
}

const minutes = (ms: number): number => Math.max(1, Math.round(ms / 60_000));

/**
 * Wait for the next pass. Meanwhile, look now and then at the forks whose sync
 * is waiting on somebody, and give any that somebody has moved a pass of its
 * own straight away: a merged pull request should not sit until the timer.
 */
async function idle(options: WatchOptions, results: PassResult[], wait: number): Promise<void> {
  const log = options.log ?? (() => {});
  const checkMs = options.checkEveryMs ?? 5 * 60_000;
  const awaiting = new Map<string, Awaiting>();
  for (const result of results) if (result.awaiting) awaiting.set(result.repo, result.awaiting);

  const deadline = Date.now() + wait;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0 || options.signal?.aborted) return;
    const checking = checkMs > 0 && awaiting.size > 0;
    await sleep(checking ? Math.min(left, checkMs) : left, options.signal);
    if (!checking || options.signal?.aborted || Date.now() >= deadline) return;

    const moved: string[] = [];
    for (const [repo, state] of awaiting) {
      try {
        const head = await forkTip({ cwd: state.cwd });
        if (head === state.head) continue;
        if (await landedByForklift(state.cwd, head, state.head)) {
          // Forklift's own merge arriving is not somebody changing the fork.
          if (state.handedOver) awaiting.delete(repo);
          else state.head = head;
          continue;
        }
        moved.push(repo);
      } catch {
        // The network, or a token not issued yet. The next look, or the next pass, will tell.
      }
    }
    if (moved.length === 0) continue;

    for (const repo of moved) log(`[${repo}] the fork's branch has moved; not waiting for the next pass`);
    for (const result of await runPass({ ...options, repos: moved })) {
      // A pass that failed says nothing new: keep looking, and try again at the next look.
      if (result.error) continue;
      if (result.awaiting) awaiting.set(result.repo, result.awaiting);
      else awaiting.delete(result.repo);
    }
    if (deadline - Date.now() > 0) log(`next pass in ${minutes(deadline - Date.now())} min`);
  }
}

/** Keep going until stopped. */
export async function runWatch(options: WatchOptions): Promise<void> {
  const log = options.log ?? (() => {});
  if (options.repos.length === 0) {
    throw new Error("No repositories to watch. Pass them as arguments or set FORKLIFT_REPOS.");
  }
  for (;;) {
    const results = await runPass(options);
    if (options.once || options.signal?.aborted) return;
    // After a failure (the network, a token not issued yet) come back soon
    // instead of sitting out the whole interval.
    const wait = results.some((r) => r.error) ? Math.min(options.everyMs, 5 * 60_000) : options.everyMs;
    log(`next pass in ${minutes(wait)} min`);
    await idle(options, results, wait);
    if (options.signal?.aborted) return;
  }
}
