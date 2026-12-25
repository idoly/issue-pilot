import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { type FileHandle, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { workspaceArtifacts } from "../../src/workspace/build-artifacts.ts";
import { claimIssueRoot, issueRoot } from "../../src/workspace/state.ts";

for (const phase of ["open", "read"]) {
  test(`cancelling a Maven checksum during ${phase} closes the file and allows another scan`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "issue-pilot-artifacts-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const key = "ISSUE-20261225-001";
    await claimIssueRoot(root, key);
    const directory = join(issueRoot(root, key), ".maven-cache/repo");
    const file = join(directory, "example.jar");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "_remote.repositories"), "example.jar>central=\n");
    await writeFile(file, "download");
    await writeFile(file + ".sha1", createHash("sha1").update("download").digest("hex"));

    const scan = (signal: AbortSignal) => workspaceArtifacts(root, key, [], "admin", signal);
    const controller = new AbortController();
    const open = fs.open;
    let opened: FileHandle | undefined;
    try {
      t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
        const handle = await open(...args);
        if (args[0] === file) {
          opened = handle;
          if (phase === "open") controller.abort();
          else setImmediate(() => controller.abort());
        }
        return handle;
      });
      syncBuiltinESMExports();
      await assert.rejects(scan(controller.signal), { name: "AbortError" });
      assert.equal(opened?.fd, -1);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(await readFile(file, "utf8"), "download");
    const groups = await scan(new AbortController().signal);
    assert.deepEqual(
      groups.flatMap((group) => group.files.map((entry) => entry.file)),
      [file],
    );
  });
}
