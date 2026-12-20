import { lstat, open, readFile, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { issuePilotConfig } from "../../issue-pilot.config.ts";
import { DomainError } from "../domain/errors.ts";
import { executeLocalCommand } from "../process.ts";
import { KeyedSerialQueue } from "../serial.ts";
import { assertSharedCheckout, readGitPointer, repositoriesRoot, sharedCheckoutsRoot, workspacesRoot } from "./state.ts";

// Only a running server owns mounts. Standalone Git operations have no shutdown hook.
const owners = new Map<string, Map<string, string>>();
const mounts = new KeyedSerialQueue();
const environment = { PATH: "/usr/bin:/bin", LC_ALL: "C" };

export function manageCheckoutMounts(stateRoot: string) {
  const root = workspacesRoot(stateRoot);
  if (owners.has(root)) throw new Error("workspace_mount_owner_conflict");
  const active = new Map<string, string>();
  owners.set(root, active);
  return async () => {
    if (owners.get(root) !== active) return;
    const errors: unknown[] = [];
    for (const [workspace, store] of active) {
      try {
        await mounts.run(dirname(workspace), () => detachCheckout(store, workspace));
      } catch (error) {
        errors.push(error);
      }
    }
    owners.delete(root);
    if (errors.length) throw new AggregateError(errors, "workspace_unmount_failed");
  };
}

export function checkoutOverlay(store: string) {
  return store + ".overlay";
}

async function directory(path: string) {
  if (!(await lstat(path)).isDirectory() || (await realpath(path)) !== path) throw new Error("workspace_overlay_invalid");
  return path;
}

async function exists(path: string) {
  return lstat(path).then(
    () => true,
    (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return false;
      throw err;
    },
  );
}

export function useCheckoutOverlay(stateRoot: string) {
  return owners.has(workspacesRoot(stateRoot));
}

async function command(command: "fuse-overlayfs" | "fusermount3", args: string[]) {
  const result = await executeLocalCommand(command, args, { cwd: "/", environment, timeout: issuePilotConfig.limits.process.gitOperationMs });
  if (!result.killed && result.code !== 0 && command === "fusermount3" && result.stderr.includes("Device or resource busy")) throw new DomainError("workspace_mount_busy", "conflict");
  if (result.code !== 0 || result.killed) throw new Error("workspace_overlay_command_failed", { cause: new Error(result.stderr) });
}

async function mounted(workspace: string, upper: string) {
  const root = await lstat(workspace);
  if (root.dev === (await lstat(dirname(workspace))).dev) return false;
  const records = await readFile("/proc/self/mountinfo", "utf8");
  if (
    !records.split("\n").some((line) => line.includes(" - fuse.fuse-overlayfs ") && line.split(" ")[4]?.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8))) === workspace)
  )
    throw new Error("workspace_overlay_invalid");
  // A file hiding the lower .git directory may report that directory's inode after readdir.
  // Identify the mounted upper by the root inode, then verify the visible private pointer.
  if (root.ino !== (await lstat(upper)).ino) throw new Error("workspace_overlay_invalid");
  const [visible, original] = await Promise.all([readGitPointer(join(workspace, ".git")), readGitPointer(join(upper, ".git"))]);
  if (visible !== original) throw new Error("workspace_overlay_invalid");
  return true;
}

/** Resolve a bound checkout. Offline audits read the private pointer directly and never mount a directory. */
export async function mountCheckout(store: string, workspace: string, offline = false) {
  return mounts.run(dirname(workspace), async () => {
    const root = dirname(dirname(workspace));
    const active = owners.get(root);
    const layer = checkoutOverlay(store);
    if (!(await exists(layer))) {
      if (active?.has(workspace) || (await lstat(workspace)).dev !== (await lstat(dirname(workspace))).dev) throw new Error("workspace_overlay_invalid");
      return workspace;
    }
    if (dirname(store) !== join(dirname(workspace), ".issue-git") || !/^[0-9a-f]{20}$/.test(basename(store))) throw new Error("workspace_overlay_invalid");
    await directory(store);
    if ((await readdir(await directory(layer))).sort().join("/") !== "base/upper/work") throw new Error("workspace_overlay_invalid");
    await directory(workspace);
    const upper = await directory(join(layer, "upper"));
    const work = await directory(join(layer, "work"));
    const commit = await readGitPointer(join(layer, "base"));
    if (!/^[0-9a-f]{40}\n$/.test(commit)) throw new Error("workspace_overlay_invalid");
    const lower = await directory(join(sharedCheckoutsRoot(dirname(root), "bases"), basename(store), commit.trim()));
    await assertSharedCheckout(lower, commit.trim(), join(repositoriesRoot(dirname(root)), basename(store)));
    if (
      (await readGitPointer(join(store, "gitdir"))) !== relative(store, join(workspace, ".git")) + "\n" ||
      (await readGitPointer(join(upper, ".git"))) !== "gitdir: " + relative(workspace, store) + "\n"
    )
      throw new Error("workspace_overlay_invalid");
    if (!(await mounted(workspace, upper))) {
      if ((await readdir(workspace)).length || [lower, upper, work].some((p) => /[:,\\\n]/.test(p))) throw new Error("workspace_overlay_invalid");
      if (offline) return upper;
      if (!active) throw new Error("workspace_mount_unavailable");
      await using handle = await open(workspace, "r");
      try {
        await handle.chmod(0o700);
        await command("fuse-overlayfs", ["-o", `lowerdir=${lower},upperdir=${upper},workdir=${work},auto_unmount`, workspace]);
      } finally {
        await handle.chmod(0o500);
      }
      if (!(await mounted(workspace, upper))) throw new Error("workspace_mount_failed");
    }
    if (!offline) active?.set(workspace, store);
    return workspace;
  });
}

/** Readers must not remount between the clean unmount and the rename of the checkout or its Issue root. */
export function moveWithDetachedCheckouts<T>(root: string, move: (detach: typeof detachCheckout) => Promise<T>): Promise<T> {
  return mounts.run(root, () => move(detachCheckout));
}

async function detachCheckout(store: string, workspace: string) {
  const layer = checkoutOverlay(store);
  const active = owners.get(dirname(dirname(workspace)));
  if (!(await exists(layer))) {
    if (active?.has(workspace) || (await lstat(workspace)).dev !== (await lstat(dirname(workspace))).dev) throw new Error("workspace_overlay_invalid");
    return false;
  }
  await directory(layer);
  if (await mounted(workspace, join(layer, "upper"))) await command("fusermount3", ["-u", workspace]);
  if ((await readdir(workspace)).length) throw new Error("workspace_overlay_invalid");
  active?.delete(workspace);
  return true;
}
