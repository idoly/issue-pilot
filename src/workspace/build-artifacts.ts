import { createHash } from "node:crypto";
import { lstat, open, readdir, readFile, realpath, rmdir, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import type { issueRepositories } from "../db/schema.ts";
import { DomainError } from "../domain/errors.ts";
import { OperationError } from "../operation-error.ts";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { isManagedIssueFile } from "./work-files.ts";
import { runGit } from "./git-command.ts";
import { issueRepositoryWorkspaceNames } from "./git.ts";
import { resolveRecordedRepository } from "./runtime.ts";
import { assertIssueRoot, classifyRepositoryState } from "./state.ts";

type Repository = typeof issueRepositories.$inferSelect;
type ArtifactFile = { file: string; identity: string; bytes: number };
const buildRoots = new Map([
  ["pom.xml", ["target"]],
  ["build.gradle", ["build"]],
  ["build.gradle.kts", ["build"]],
  ["package.json", ["dist", "build", ".next"]],
  ["tsconfig.json", ["dist"]],
]);

// Never recursively remove a directory by name. Only admit known generated files in a project's
// Git-ignored output tree. Keep sources, configuration, user archives and other unknown content.
const generated = /\.(?:class|jar|war|ear|o|obj|dex|apk|aab|js|cjs|mjs|css|html|map|tsbuildinfo|wasm|woff2?)$/i;
const stale = () => new DomainError("workspace_artifacts_changed", "conflict");

async function inspectFile(file: string) {
  const stat = await lstat(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || (await realpath(file)) !== file) return;
  return { file, identity: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"), bytes: Number(stat.blocks) * 512 };
}

async function buildOutputs(directory: string, groups: Map<string, ArtifactFile[]>) {
  const list = async (...args: string[]) => (await runGit(["-C", directory, "ls-files", "-z", ...args], { strictStdoutUtf8: true })).split("\0").filter(Boolean);
  const tracked = new Set(await list("--cached", "--with-tree=HEAD"));
  const roots = new Set<string>();
  for (const name of tracked) {
    for (const folder of buildRoots.get(path.basename(name)) ?? []) roots.add(path.join(path.dirname(name), folder));
  }
  if (!roots.size) return;
  const nested = new Map<string, boolean>();
  const insideRepository = async (dir: string): Promise<boolean> => {
    if (dir === directory) return false;
    if (!dir.startsWith(directory + path.sep)) return true;
    const known = nested.get(dir);
    if (known !== undefined) return known;
    const result =
      (await lstat(path.join(dir, ".git")).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return false;
          throw error;
        },
      )) || (await insideRepository(path.dirname(dir)));
    nested.set(dir, result);
    return result;
  };
  const ignored = await list("--others", "--ignored", "--exclude-per-directory=.gitignore", "--", ...[...roots].map((root) => ":(literal)" + root));
  for (const name of ignored) {
    if (tracked.has(name) || !generated.test(name) || name.split("/").some((part) => [".", "..", ".git", "node_modules", "src"].includes(part))) continue;
    let root = path.dirname(name);
    while (root !== "." && !roots.has(root)) root = path.dirname(root);
    if (root === ".") continue;
    const file = await inspectFile(path.join(directory, name));
    if (file && !(await insideRepository(path.dirname(file.file)))) {
      const target = path.join(directory, root);
      const group = groups.get(target) ?? [];
      group.push(file);
      groups.set(target, group);
    }
  }
}

type ScanBudget = { remaining: number; device: number; signal: AbortSignal };

async function entriesIn(directory: string, budget: ScanBudget) {
  budget.signal.throwIfAborted();
  if ((await realpath(directory)) !== directory || (await lstat(directory)).dev !== budget.device) return [];
  const entries = await readdir(directory, { withFileTypes: true });
  budget.remaining -= entries.length;
  if (budget.remaining < 0) throw new DomainError("workspace_artifact_scan_limit", "conflict");
  return entries.some((entry) => entry.name === ".git") ? [] : entries;
}

async function matchesChecksum(file: string, algorithm: "sha1" | "sha512", expected: string, signal: AbortSignal) {
  const hash = createHash(algorithm);
  await using handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  // The request can end during open(). Passing an already-aborted signal to ReadStream can leave its error event unhandled.
  signal.throwIfAborted();
  for await (const chunk of handle.createReadStream({ autoClose: false, signal })) hash.update(chunk);
  return hash.digest("hex") === expected;
}

// A Maven local repository can also contain unpublished artifacts. Only admit downloads that
// Resolver attributes to a remote repository and whose bytes match the accompanying checksum.
async function mavenDownloads(directory: string, files: ArtifactFile[], budget: ScanBudget) {
  const entries = await entriesIn(directory, budget);
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.name.startsWith(".")) await mavenDownloads(path.join(directory, entry.name), files, budget);
  }
  const marker = path.join(directory, "_remote.repositories");
  if (!entries.some((entry) => entry.name === "_remote.repositories" && entry.isFile()) || !(await inspectFile(marker))) return;
  if ((await lstat(marker)).size > 1024 * 1024) return;
  const sources = await readFile(marker, "utf8");
  for (const entry of entries) {
    if (!entry.isFile() || !/\.(?:jar|pom)$/.test(entry.name) || !entries.some((item) => item.name === entry.name + ".sha1" && item.isFile())) continue;
    const lines = sources.split(/\r?\n/).filter((line) => line.startsWith(entry.name + ">"));
    if (!lines.length || !lines.every((line) => /^[^>=]+>[^>=]+=$/.test(line))) continue;
    const file = await inspectFile(path.join(directory, entry.name));
    if (!file || !(await inspectFile(file.file + ".sha1")) || (await lstat(file.file + ".sha1")).size > 1024) continue;
    const expected = (await readFile(file.file + ".sha1", "utf8")).trim().split(/\s/)[0];
    if (expected && (await matchesChecksum(file.file, "sha1", expected, budget.signal))) files.push(file);
  }
}

export function packageCacheKind(name: string) {
  if ([".npm-cache", "npm-cache", ".npm"].includes(name)) return "npm";
  if (name === "store" || name === ".pnpm-store") return "pnpm";
}

// npm and pnpm split each digest across two or one prefix directories.
async function* hashEntries(dir: string, depth: number, budget: ScanBudget, prefix = ""): AsyncGenerator<{ file: string; key: string }> {
  for (const entry of await entriesIn(dir, budget)) {
    budget.signal.throwIfAborted();
    const file = path.join(dir, entry.name);
    if (depth && entry.isDirectory() && /^[a-f0-9]{2}$/.test(entry.name)) yield* hashEntries(file, depth - 1, budget, prefix + entry.name);
    else if (!depth && entry.isFile()) yield { file, key: prefix + entry.name };
  }
}

function integrityHash(integrity: unknown) {
  if (typeof integrity === "string" && /^sha512-[a-zA-Z0-9+/]{86}==$/.test(integrity)) return Buffer.from(integrity.slice(7), "base64").toString("hex");
}

// A missing npm blob can break the next install. Only remove intact registry
// fetch records together with all their blobs. pnpm can refill its store in place.
async function packageIndex(directory: string, npm: boolean, budget: ScanBudget, files: ArtifactFile[]) {
  const expected = new Set<string>();
  for await (const { file, key } of hashEntries(directory, npm ? 2 : 1, budget)) {
    if (!(npm ? /^[a-f0-9]{64}$/ : /^[a-f0-9]{128}-index\.json$/).test(key)) continue;
    const info = await inspectFile(file);
    if (!info || (await lstat(file)).size > 1024 * 1024) return;
    const text = await readFile(file, "utf8");
    try {
      if (npm) {
        const rows = text.split("\n").filter(Boolean);
        if (!rows.length) return;
        for (const row of rows) {
          const body = row.slice(41);
          if (row[40] !== "\t" || createHash("sha1").update(body).digest("hex") !== row.slice(0, 40)) return;
          const record: unknown = JSON.parse(body);
          if (!record || typeof record !== "object" || !("key" in record) || !("integrity" in record)) return;
          if (typeof record.key !== "string" || !record.key.startsWith("make-fetch-happen:request-cache:https://") || createHash("sha256").update(record.key).digest("hex") !== key) return;
          const digest = integrityHash(record.integrity);
          if (!digest) return;
          expected.add(digest);
        }
        files.push(info);
      } else {
        const index: unknown = JSON.parse(text);
        if (!index || typeof index !== "object" || !("files" in index) || !index.files || typeof index.files !== "object") return;
        for (const entry of Object.values(index.files) as unknown[]) {
          if (!entry || typeof entry !== "object" || !("integrity" in entry)) continue;
          const digest = integrityHash(entry.integrity);
          if (digest) expected.add(digest);
        }
      }
    } catch (error) {
      if (error instanceof SyntaxError) return;
      throw error;
    }
  }
  return expected;
}

async function packageDownloads(directory: string, kind: "npm" | "pnpm", budget: ScanBudget, groups: Map<string, ArtifactFile[]>) {
  const npm = kind === "npm";
  for (const segment of npm ? ["_cacache", "content-v2", "sha512"] : ["v3", "files"]) {
    const entries = await entriesIn(directory, budget);
    if (!entries.some((e) => e.isDirectory() && e.name === segment)) return;
    if (segment === "content-v2" && !entries.some((e) => e.isDirectory() && e.name === "index-v5")) return;
    directory = path.join(directory, segment);
  }
  const group = npm ? path.resolve(directory, "../..") : directory;
  const files: ArtifactFile[] = [];
  const expected = await packageIndex(npm ? path.join(group, "index-v5") : group, npm, budget, files);
  if (!expected?.size) return;
  for await (const { file, key } of hashEntries(directory, npm ? 2 : 1, budget)) {
    const digest = npm ? key : key.replace(/-exec$/, "");
    if (!expected.has(digest)) continue;
    const info = await inspectFile(file);
    if (info && (await matchesChecksum(file, "sha512", digest, budget.signal))) {
      files.push(info);
      if (npm) expected.delete(digest);
    }
  }
  if (files.length && (!npm || !expected.size)) groups.set(group, files);
}

async function collectCaches(root: string, groups: Map<string, ArtifactFile[]>, budget: ScanBudget, repositories?: Set<string>) {
  const entries = await entriesIn(root, budget);
  // Only look one level down, alongside an existing Issue-local tool installation.
  if (!repositories && !entries.some((entry) => entry.isDirectory() && entry.name === "node_modules")) return;
  for (const entry of entries) {
    if (!entry.isDirectory() || repositories?.has(entry.name) || isManagedIssueFile(entry.name) || entry.name.startsWith(".related-issue-")) continue;
    const dir = path.join(root, entry.name);
    const kind = packageCacheKind(entry.name);
    if (repositories && entry.name === ".maven-cache") {
      const files: ArtifactFile[] = [];
      await mavenDownloads(dir, files, budget);
      if (files.length) groups.set(dir, files);
    } else if (kind) {
      await packageDownloads(dir, kind, budget, groups);
    } else if (repositories && entry.name.startsWith(".")) {
      await collectCaches(dir, groups, budget);
    }
  }
}

export async function workspaceArtifacts(stateRoot: string, issueKey: string, repositories: Repository[], subject: string, signal: AbortSignal) {
  const root = await assertIssueRoot(stateRoot, issueKey);
  const groups = new Map<string, ArtifactFile[]>();
  const names = issueRepositoryWorkspaceNames(repositories);
  await collectCaches(root, groups, { remaining: issuePilotConfig.workspace.artifactScanEntries, device: (await lstat(root)).dev, signal }, new Set(names.values()));
  if (classifyRepositoryState(repositories) === "development_workspace") {
    for (const repository of repositories) {
      const checkout = await resolveRecordedRepository(stateRoot, issueKey, repository, names.get(repository.url)!, "development_workspace");
      await buildOutputs(checkout.root, groups);
    }
  }
  return [...groups].map(([directory, files]) => {
    // Drop npm index-v5 entries before content-v2 so interruption leaves cache misses.
    files.sort((a, b) => b.file.localeCompare(a.file));
    const token = createHash("sha256")
      .update(JSON.stringify([subject, issueKey, directory, files]))
      .digest("hex");
    return {
      directory,
      files,
      summary: { path: path.relative(root, directory), fileCount: files.length, bytes: files.reduce((sum, file) => sum + file.bytes, 0), token },
    };
  });
}

export async function cleanWorkspaceArtifacts(groups: Awaited<ReturnType<typeof workspaceArtifacts>>, tokens: string[], signal: AbortSignal) {
  const selected = groups.filter(({ summary }) => tokens.includes(summary.token));
  if (!selected.length || selected.length !== tokens.length) throw stale();
  let releasedBytes = 0;
  let removed = 0;
  try {
    for (const { files, directory } of selected) {
      const parents = new Set<string>();
      for (const { file, identity, bytes } of files) {
        signal.throwIfAborted();
        const parent = path.dirname(file);
        await using handle = await open(parent, constants.O_DIRECTORY | constants.O_NOFOLLOW);
        const pinned = `/proc/self/fd/${handle.fd}`;
        if ((await realpath(pinned)) !== parent || (await inspectFile(file))?.identity !== identity) throw stale();
        await unlink(path.join(pinned, path.basename(file)));
        releasedBytes += bytes;
        removed++;
        for (let folder = parent; folder.startsWith(directory + "/"); folder = path.dirname(folder)) parents.add(folder);
      }
      // Only empty generated directories disappear. Never recurse into an unexpected entry.
      for (const folder of [...parents].sort().reverse()) {
        if ((await realpath(folder)) === folder && !(await readdir(folder)).length) await rmdir(folder);
      }
    }
  } catch (error) {
    if (removed) throw new OperationError("workspace_artifact_cleanup_incomplete", "unknown", { cause: error });
    throw error;
  }
  return { releasedBytes, removed };
}
