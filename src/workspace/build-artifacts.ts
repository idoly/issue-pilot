import { createHash } from "node:crypto";
import { lstat, open, readdir, readFile, realpath, rmdir, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import type { issueRepositories } from "../db/schema.ts";
import { DomainError } from "../domain/errors.ts";
import { OperationError } from "../operation-error.ts";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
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

// A Maven local repository can also contain unpublished artifacts. Only admit downloads that
// Resolver attributes to a remote repository and whose bytes match the accompanying checksum.
async function mavenDownloads(directory: string, files: ArtifactFile[], budget: { remaining: number }) {
  const entries = await readdir(directory, { withFileTypes: true });
  if (entries.some((entry) => entry.name === ".git")) return;
  budget.remaining -= entries.length;
  if (budget.remaining < 0) throw new DomainError("workspace_artifact_scan_limit", "conflict");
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
    const hash = createHash("sha1");
    await using handle = await open(file.file, constants.O_RDONLY | constants.O_NOFOLLOW);
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    if (hash.digest("hex") === expected) files.push(file);
  }
}

export async function workspaceArtifacts(stateRoot: string, issueKey: string, repositories: Repository[], subject: string) {
  const root = await assertIssueRoot(stateRoot, issueKey);
  const groups = new Map<string, ArtifactFile[]>();
  const names = issueRepositoryWorkspaceNames(repositories);
  const cache = path.join(root, ".maven-cache");
  if (![...names.values()].includes(".maven-cache") && (await readdir(root, { withFileTypes: true })).some((entry) => entry.name === ".maven-cache" && entry.isDirectory())) {
    const downloads: ArtifactFile[] = [];
    await mavenDownloads(cache, downloads, { remaining: issuePilotConfig.workspace.artifactScanEntries });
    if (downloads.length) groups.set(cache, downloads);
  }
  if (classifyRepositoryState(repositories) === "development_workspace") {
    for (const repository of repositories) {
      const checkout = await resolveRecordedRepository(stateRoot, issueKey, repository, names.get(repository.url)!, "development_workspace");
      await buildOutputs(checkout.root, groups);
    }
  }
  return [...groups].map(([directory, files]) => {
    files.sort((a, b) => a.file.localeCompare(b.file));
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

export async function cleanWorkspaceArtifacts(groups: Awaited<ReturnType<typeof workspaceArtifacts>>, tokens: string[]) {
  const selected = groups.filter(({ summary }) => tokens.includes(summary.token));
  if (!selected.length || selected.length !== tokens.length) throw stale();
  let releasedBytes = 0;
  let removed = 0;
  try {
    for (const { files, directory } of selected) {
      const parents = new Set<string>();
      for (const { file, identity, bytes } of files) {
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
