import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import { git } from "../helpers/git.ts";
import { access, mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { eq } from "drizzle-orm";

import { issuePilotConfig } from "../../issue-pilot.config.ts";
import type { CommandExecutor } from "../../src/process.ts";
import { openApplicationDatabase } from "../../src/db/bootstrap.ts";
import { environments, issueRepositories, issues, issueWorkspaces, serviceDeployments, services, subjects } from "../../src/db/schema.ts";
import { prepareIssueRuntime } from "../../src/workspace/runtime.ts";
import { SourceBrowser } from "../../src/workspace/source-browser.ts";
import { issueRepositoryStorePath, withSharedCheckout, WorktreeManager } from "../../src/workspace/git.ts";
import { claimIssueRoot, issueRoot } from "../../src/workspace/state.ts";
import { openIssueWorkFile } from "../../src/workspace/work-files.ts";

test("browses only registered Issue repository content", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "issue-pilot-source-browser-"));
  const database = await openApplicationDatabase(path.join(root, "issues.db"));
  try {
    const [environment] = await database.db.select().from(environments).where(eq(environments.kind, "dev")).limit(1);
    assert.ok(environment);
    await database.db.insert(subjects).values({ subject: "source-tester" });
    const [service] = await database.db.insert(services).values({ key: "source-browser", name: "Source Browser" }).returning();
    await database.db.insert(serviceDeployments).values({ serviceId: service!.id, environmentId: environment.id, config: {} });
    const [issue] = await database.db
      .insert(issues)
      .values({
        key: "ISSUE-20260815-002",
        title: "Browse source",
        type: "defect_fix",
        serviceId: service!.id,
        environmentId: environment.id,
        reporterSubject: "source-tester",
      })
      .returning();
    const repository = path.join(issueRoot(root, issue!.key), "application");
    await mkdir(path.join(repository, "src"), { recursive: true, mode: 0o700 });
    await writeFile(path.join(repository, "README.md"), "# Application\n", "utf8");
    await writeFile(path.join(repository, "src", "index.ts"), "export const ready = true;\n", "utf8");
    await database.db.insert(issueRepositories).values({
      issueId: issue!.id,
      url: "https://git.example.test/application.git",
      baseBranch: "main",
      workingBranch: "hotfix-issue-20260815-002",
      localPath: repository,
      workspaceName: "application",
      commitBefore: "a".repeat(40),
    });
    await database.db.insert(issueWorkspaces).values({ issueId: issue!.id, status: "ready", runtimeReady: true });
    await prepareIssueRuntime(root, issue!.key, [{ name: "application", repositoryPath: repository }], "write");
    const store = issueRepositoryStorePath(root, issue!.key, "https://git.example.test/application.git"),
      gitDirectory = path.join(store, "worktrees", "application");
    await mkdir(gitDirectory, { recursive: true });
    await writeFile(path.join(store, "config"), "[core]\n\tbare = true\n");
    await writeFile(path.join(repository, ".git"), `gitdir: ${gitDirectory}\n`);
    await writeFile(path.join(gitDirectory, "gitdir"), path.join(repository, ".git"));
    await writeFile(path.join(gitDirectory, "commondir"), "../..\n");
    await writeFile(path.join(gitDirectory, "HEAD"), "ref: refs/heads/hotfix-issue-20260815-002\n");

    const commands: Array<{ command: string; args: string[]; cwd?: string; maxOutputBytes?: number | null }> = [];
    const executor: CommandExecutor = {
      async execute(command, args, options) {
        commands.push({ command, args, ...(options?.cwd ? { cwd: options.cwd } : {}), ...(options?.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}) });
        if (command === "rg")
          return {
            code: 0,
            stderr: "",
            killed: false,
            stdout: `${JSON.stringify({ type: "match", data: { path: { text: "./src/index.ts" }, lines: { text: "export const ready = true;\n" }, line_number: 1, submatches: [{ start: 13 }] } })}\n`,
          };
        if (args.includes("--git-common-dir")) return { code: 0, stderr: "", killed: false, stdout: `${gitDirectory}\n${store}\n${repository}\nhotfix-issue-20260815-002\n` };
        if (args.includes("rev-parse")) return { code: 0, stderr: "", killed: false, stdout: `${"b".repeat(40)}\n` };
        if (args.includes("log")) return { code: 0, stderr: "", killed: false, stdout: `${"b".repeat(40)}\x00${"a".repeat(40)}\x00Test User\x002026-08-15T08:00:00+08:00\x00Fix source browser\x00\n` };
        if (args.includes("blame"))
          return {
            code: 0,
            stderr: "",
            killed: false,
            stdout: `${"b".repeat(40)} 1 1 1\nauthor Test User\nauthor-mail <test@example.test>\nauthor-time 1786752000\nauthor-tz +0800\nsummary Fix source browser\nfilename src/index.ts\n\texport const ready = true;\n`,
          };
        if (args.includes("merge-base")) return { code: args.includes("c".repeat(40)) ? 1 : 0, stderr: "", killed: false, stdout: "" };
        if (args.includes("rev-list")) return { code: 0, stderr: "", killed: false, stdout: `${"b".repeat(40)} ${"a".repeat(40)}\n` };
        if (args.includes("--name-status")) return { code: 0, stderr: "", killed: false, stdout: "M\0src/index.ts\0R100\0README.md\0GUIDE.md\0" };
        if (args.includes("cat-file") && args.includes("blob"))
          return { code: 0, stderr: "", killed: false, stdout: /^(a|:)/.test(args.at(-1)!) ? "export const ready = false;\n" : "export const ready = true;\n" };
        if (args.includes("ls-files") && !args.includes("--others")) return { code: 0, stderr: "", killed: false, stdout: "src/index.ts\0" };
        return { code: 0, stderr: "", killed: false, stdout: "" };
      },
    };
    const browser = new SourceBrowser(database.db, root, executor);
    assert.deepEqual(await browser.repositories(issue!), [
      { name: "application", url: "https://git.example.test/application.git", branch: "hotfix-issue-20260815-002", baseCommit: "a".repeat(40), access: "write" },
    ]);
    const tree = await browser.tree(issue!, "application");
    assert.deepEqual(
      tree.entries.map(({ name, type }) => ({ name, type })),
      [
        { name: "src", type: "directory" },
        { name: "README.md", type: "file" },
      ],
    );
    const sourceFile = await browser.file(issue!, "application", "src/index.ts");
    assert.equal(sourceFile.content, "export const ready = true;\n");
    assert.match(sourceFile.sha256, /^[a-f0-9]{64}$/);
    const savedFile = await browser.writeFile(issue!, "application", "src/index.ts", "export const ready = false;\n", sourceFile.sha256);
    assert.equal(savedFile.content, "export const ready = false;\n");
    assert.equal(await readFile(path.join(repository, "src", "index.ts"), "utf8"), "export const ready = false;\n");
    await assert.rejects(browser.writeFile(issue!, "application", "src/index.ts", "stale\n", sourceFile.sha256), /source_file_changed/);
    await assert.rejects(browser.writeFile(issue!, "application", "src/missing.ts", "new\n", savedFile.sha256), /source_path_not_found/);
    await browser.writeFile(issue!, "application", "src/index.ts", "export const ready = true;\n", savedFile.sha256);
    await browser.createDirectory(issue!, "application", "generated");
    await browser.createFile(issue!, "application", "generated/value.ts", "export const value = 1;\n");
    await browser.renamePath(issue!, "application", "generated/value.ts", "generated/result.ts", false);
    assert.equal(await readFile(path.join(repository, "generated", "result.ts"), "utf8"), "export const value = 1;\n");
    await browser.renamePath(issue!, "application", "generated/result.ts", "generated/result.ts", true);
    assert.equal(await readFile(path.join(repository, "generated", "result.ts"), "utf8"), "export const value = 1;\n");
    await browser.createFile(issue!, "application", "generated/replacement.ts", "replacement\n");
    const rename = fsPromises.rename;
    let replacements = 0;
    fsPromises.rename = async (source, destination) => {
      if (String(source).endsWith("/replacement.ts")) {
        // An observer must still see the old destination until the atomic replacement occurs.
        assert.equal(await readFile(destination, "utf8"), "export const value = 1;\n");
        replacements++;
      }
      return rename(source, destination);
    };
    syncBuiltinESMExports();
    try {
      await browser.renamePath(issue!, "application", "generated/replacement.ts", "generated/result.ts", true);
    } finally {
      fsPromises.rename = rename;
      syncBuiltinESMExports();
    }
    assert.equal(replacements, 1);
    assert.equal(await readFile(path.join(repository, "generated/result.ts"), "utf8"), "replacement\n");
    await assert.rejects(browser.renamePath(issue!, "application", "generated/missing.ts", "generated/result.ts", true), /source_path_not_found/);
    assert.equal(await readFile(path.join(repository, "generated/result.ts"), "utf8"), "replacement\n");
    await browser.createDirectory(issue!, "application", "generated/child");
    await browser.createFile(issue!, "application", "generated/child/evidence.txt", "preserve\n");
    await assert.rejects(browser.renamePath(issue!, "application", "generated", "generated/child", true), /invalid_source_path/);
    assert.equal(await readFile(path.join(repository, "generated", "child", "evidence.txt"), "utf8"), "preserve\n");
    await assert.rejects(browser.deletePath(issue!, "application", "generated", false), /source_path_not_empty/);
    await assert.rejects(browser.deletePath(issue!, "application", "generated/missing.ts", false), /source_path_not_found/);
    await assert.rejects(browser.renamePath(issue!, "application", "generated/missing.ts", "generated/other.ts", false), /source_path_not_found/);
    const longName = `${"文".repeat(83)}.ts`;
    const longFile = await browser.createFile(issue!, "application", `generated/${longName}`, "before\n");
    assert.equal((await browser.writeFile(issue!, "application", `generated/${longName}`, "after\n", longFile.sha256)).content, "after\n");
    await browser.createDirectory(issue!, "application", "..notes");
    const dottedFile = await browser.createFile(issue!, "application", "..notes/value.ts", "notes\n");
    assert.equal((await browser.file(issue!, "application", "..notes/value.ts")).sha256, dottedFile.sha256);
    await browser.renamePath(issue!, "application", "..notes/value.ts", "..notes/renamed.ts", false);
    await browser.deletePath(issue!, "application", "..notes", true);
    const largeSource = "x".repeat(2 * 1024 * 1024 + 1);
    const largeFile = await browser.createFile(issue!, "application", "generated/large.txt", largeSource);
    assert.equal(largeFile.size, Buffer.byteLength(largeSource));
    assert.equal((await browser.file(issue!, "application", "generated/large.txt")).content.length, largeSource.length);
    const tooLarge = path.join(repository, "generated", "too-large.txt");
    await writeFile(tooLarge, "");
    await truncate(tooLarge, issuePilotConfig.limits.sourceBrowser.fileBytes + 1);
    await assert.rejects(browser.file(issue!, "application", "generated/too-large.txt"), /source_file_too_large/);
    await rm(tooLarge);
    for (const operation of ["read", "save"] as const) {
      await context.test(`bounds ${operation} even when a source file grows after stat`, async (subtest) => {
        const relative = "generated/growing.txt";
        const target = path.join(repository, relative);
        await writeFile(target, "initial");
        const original = await browser.file(issue!, "application", relative);
        const open = fsPromises.open;
        subtest.mock.method(fsPromises, "open", async (...args: Parameters<typeof open>) => {
          const handle = await open(...args);
          if (String(args[0]).endsWith("/growing.txt")) {
            const stat = handle.stat.bind(handle);
            subtest.mock.method(handle, "stat", async () => {
              const metadata = await stat();
              await truncate(target, issuePilotConfig.limits.sourceBrowser.fileBytes + 1);
              return metadata;
            });
          }
          return handle;
        });
        syncBuiltinESMExports();
        try {
          await assert.rejects(
            operation === "read" ? browser.file(issue!, "application", relative) : browser.writeFile(issue!, "application", relative, "replacement", original.sha256),
            /source_file_too_large/,
          );
          assert.equal((await fsPromises.stat(target)).size, issuePilotConfig.limits.sourceBrowser.fileBytes + 1, "a rejected save must preserve the competing writer's file");
        } finally {
          subtest.mock.restoreAll();
          syncBuiltinESMExports();
          await rm(target);
        }
      });
    }
    await browser.deletePath(issue!, "application", "generated", true);
    await assert.rejects(readFile(path.join(repository, "generated", "result.ts")), /ENOENT/);
    await browser.stage(issue!, "application", ["src/index.ts"]);
    await browser.unstage(issue!, "application", ["src/index.ts"]);
    await browser.discard(issue!, "application", ["src/index.ts"]);
    await browser.createCommit(issue!, "application", "Update source browser", { name: "Test User", email: "test@example.test" });
    assert.deepEqual(await browser.search(issue!, "application", "ready"), {
      matches: [{ path: "src/index.ts", line: 1, column: 14, preview: "export const ready = true;" }],
      truncated: false,
    });
    await browser.search(issue!, "application", "ready", { caseSensitive: false, wordMatch: true });
    const completeSearchBrowser = new SourceBrowser(database.db, root, {
      async execute(_command, _args, options) {
        assert.equal(options?.maxOutputBytes, issuePilotConfig.limits.sourceBrowser.commandOutputBytes);
        const matches = Array.from({ length: 250 }, (_, index) =>
          JSON.stringify({ type: "match", data: { path: { text: `./src/result-${index}.ts` }, lines: { text: "export const ready = true;\n" }, line_number: index + 1, submatches: [{ start: 13 }] } }),
        );
        return { code: 0, stderr: "", killed: false, stdout: `${matches.join("\n")}\n` };
      },
    });
    const completeSearch = await completeSearchBrowser.search(issue!, "application", "ready");
    assert.equal(completeSearch.matches.length, 250);
    assert.deepEqual(completeSearch.matches.at(-1), { path: "src/result-249.ts", line: 250, column: 14, preview: "export const ready = true;" });
    assert.equal(completeSearch.truncated, false);
    const unicodeSearch = new SourceBrowser(database.db, root, {
      async execute() {
        return {
          code: 0,
          stderr: "",
          killed: false,
          stdout: JSON.stringify({ type: "match", data: { path: { text: "./src/index.ts" }, lines: { text: "订单😀 ready\n" }, line_number: 1, submatches: [{ start: 11 }] } }) + "\n",
        };
      },
    });
    assert.deepEqual((await unicodeSearch.search(issue!, "application", "ready")).matches, [{ path: "src/index.ts", line: 1, column: 6, preview: "订单😀 ready" }]);
    assert.deepEqual(await browser.blame(issue!, "application", "src/index.ts", 1), {
      path: "src/index.ts",
      line: 1,
      commit: "b".repeat(40),
      shortCommit: "b".repeat(8),
      author: "Test User",
      date: "2026-08-15T00:00:00.000Z",
      subject: "Fix source browser",
    });
    const endOfFile = await browser.blame(issue!, "application", "src/index.ts", 2);
    assert.equal(endOfFile.subject, "文件末尾");
    assert.equal(endOfFile.commit, null);
    await assert.rejects(browser.blame(issue!, "application", "src/index.ts", 3), /invalid_source_line/);
    const untrackedBlame = new SourceBrowser(database.db, root, {
      async execute(_command, args) {
        return { code: args.includes("blame") ? 128 : 1, stdout: "", stderr: "", killed: false };
      },
    });
    assert.equal((await untrackedBlame.blame(issue!, "application", "src/index.ts", 1)).subject, "未提交变更");
    assert.deepEqual(await browser.history(issue!, "application"), {
      commits: [{ hash: "b".repeat(40), shortHash: "b".repeat(8), parents: ["a".repeat(40)], author: "Test User", date: "2026-08-15T08:00:00+08:00", subject: "Fix source browser" }],
      truncated: false,
      nextCursor: null,
    });
    const separatorHistory = new SourceBrowser(database.db, root, {
      async execute(command, args, options) {
        const result = await executor.execute(command, args, options);
        if (!args.includes("log")) return result;
        return { ...result, stdout: `${"b".repeat(40)}\x00${"a".repeat(40)}\x00Test\x1fUser\x002026-08-15T08:00:00+08:00\x00subject\x1fwith\x1eseparators\x00\n` };
      },
    });
    assert.deepEqual((await separatorHistory.history(issue!, "application")).commits[0], {
      hash: "b".repeat(40),
      shortHash: "b".repeat(8),
      parents: ["a".repeat(40)],
      author: "Test\x1fUser",
      date: "2026-08-15T08:00:00+08:00",
      subject: "subject\x1fwith\x1eseparators",
    });
    assert.deepEqual(await browser.commit(issue!, "application", "b".repeat(40)), {
      files: [
        { status: "modified", path: "src/index.ts", previousPath: null },
        { status: "renamed", path: "GUIDE.md", previousPath: "README.md" },
      ],
      truncated: false,
    });
    assert.deepEqual(await browser.commitFile(issue!, "application", "b".repeat(40), "src/index.ts"), {
      file: { status: "modified", path: "src/index.ts", previousPath: null },
      before: { path: "src/index.ts", revision: "a".repeat(40), content: "export const ready = false;\n" },
      after: { path: "src/index.ts", revision: "b".repeat(40), content: "export const ready = true;\n" },
    });
    assert.deepEqual(await browser.diff(issue!, "application"), {
      files: [
        { status: "modified", path: "src/index.ts", previousPath: null },
        { status: "renamed", path: "GUIDE.md", previousPath: "README.md" },
      ],
      truncated: false,
    });
    assert.deepEqual(await browser.diffFile(issue!, "application", "src/index.ts"), {
      file: { status: "modified", path: "src/index.ts", previousPath: null },
      before: { path: "src/index.ts", version: "index", content: "export const ready = false;\n" },
      after: { path: "src/index.ts", version: "working-tree", content: "export const ready = true;\n" },
    });
    const searchCommands = commands.filter(({ command }) => command === "rg");
    assert.equal(searchCommands[0]!.cwd, repository);
    assert.ok(searchCommands[0]!.args.includes("--json"));
    assert.ok(searchCommands[0]!.args.includes("--fixed-strings"));
    assert.ok(searchCommands[0]!.args.includes("--max-columns-preview"));
    assert.ok(!searchCommands[0]!.args.includes("--max-filesize"));
    assert.equal(searchCommands[0]!.args[searchCommands[0]!.args.indexOf("--max-columns") + 1], "1000");
    assert.ok(!searchCommands[0]!.args.includes("--ignore-case"));
    assert.ok(searchCommands[1]!.args.includes("--ignore-case"));
    assert.ok(searchCommands[1]!.args.includes("--word-regexp"));
    const blameCommand = commands.find(({ args }) => args.includes("blame"))!;
    assert.deepEqual(blameCommand.args.slice(-4), ["-L", "1,1", "--", "src/index.ts"]);
    const historyCommand = commands.find(({ args }) => args.includes("log"))!;
    assert.match(
      historyCommand.args.find((argument) => argument.startsWith("--format="))!,
      /%H%x00%P/,
    );
    const commitDiffCommand = commands.find(({ args }) => args.includes("--name-status"))!;
    assert.ok(commitDiffCommand.args.includes("--no-ext-diff"));
    assert.ok(commitDiffCommand.args.includes("--no-textconv"));
    assert.ok(commands.some(({ args, maxOutputBytes }) => args.includes("cat-file") && args.includes("blob") && maxOutputBytes === issuePilotConfig.limits.sourceBrowser.fileBytes));
    const workspaceDiffCommand = commands.find(({ args }) => args.includes("diff") && args.includes("--name-status") && !args.includes("a".repeat(40)))!;
    assert.ok(workspaceDiffCommand.args.includes("--no-ext-diff"));
    assert.ok(workspaceDiffCommand.args.includes("--no-textconv"));
    assert.ok(commands.some(({ args }) => args.at(-1) === ":0:src/index.ts"));
    assert.ok(commands.some(({ args }) => args.includes("add") && args.includes("src/index.ts")));
    assert.ok(commands.some(({ args }) => args.includes("reset") && args.includes("HEAD")));
    assert.ok(commands.some(({ args }) => args.includes("checkout") && args.includes("src/index.ts")));
    assert.ok(commands.some(({ args }) => args.includes("clean") && args.includes("-fd")));
    assert.ok(commands.some(({ args }) => args.includes("commit") && args.includes("Update source browser")));

    await assert.rejects(browser.file(issue!, "application", "../outside.txt"), /invalid_source_path/);
    await assert.rejects(browser.createFile(issue!, "application", ".git/alternate-control", "must not write Git metadata\n"), /invalid_source_path/);
    assert.equal(await readFile(path.join(repository, ".git"), "utf8"), `gitdir: ${gitDirectory}\n`);
    const outside = path.join(root, "outside.txt");
    await writeFile(outside, "secret\n", "utf8");
    await symlink(outside, path.join(repository, "outside-link"));
    await assert.rejects(browser.file(issue!, "application", "outside-link"), /source_path_outside_repository/);
    await assert.rejects(browser.tree(issue!, "unknown"), /source_repository_not_found/);
    await assert.rejects(browser.commit(issue!, "application", "c".repeat(40)), /source_commit_not_found/);

    const [readOnlyIssue] = await database.db
      .insert(issues)
      .values({
        key: "ISSUE-20260815-003",
        title: "Read source",
        type: "defect_fix",
        serviceId: service!.id,
        environmentId: environment.id,
        reporterSubject: "source-tester",
      })
      .returning();
    const remote = path.join(root, "read-only-remote");
    await git(["init", "-b", "main", remote]);
    await writeFile(path.join(remote, "README.md"), "# Snapshot\n", "utf8");
    await symlink(".", path.join(remote, "same-directory"));
    await git(["-C", remote, "add", "README.md", "same-directory"]);
    await git(["-C", remote, "commit", "-m", "snapshot"]);
    const worktrees = new WorktreeManager(root);
    const { workspacePath: readOnlyRepository, cachePath, baseCommit } = await worktrees.prepareShared({ url: remote, baseBranch: "main" });
    await database.db.insert(issueRepositories).values({
      issueId: readOnlyIssue!.id,
      url: remote,
      baseBranch: "main",
      commitBefore: baseCommit,
      workspaceName: "application",
    });
    await database.db.insert(issueWorkspaces).values({ issueId: readOnlyIssue!.id, status: "ready", runtimeReady: true });
    await claimIssueRoot(root, readOnlyIssue!.key);
    await prepareIssueRuntime(root, readOnlyIssue!.key, [{ name: "application", repositoryPath: readOnlyRepository }], "read");
    const snapshot = await browser.file(readOnlyIssue!, "application", "README.md");
    await assert.rejects(browser.writeFile(readOnlyIssue!, "application", "README.md", "changed\n", snapshot.sha256), /source_read_only/);
    await symlink(readOnlyRepository, path.join(repository, "snapshot-link"), "dir");
    await assert.rejects(browser.writeFile(issue!, "application", "snapshot-link/README.md", "must not replace snapshot\n", snapshot.sha256), /source_path_outside_repository/);
    assert.equal(await readFile(path.join(readOnlyRepository, "README.md"), "utf8"), "# Snapshot\n");
    await assert.rejects(browser.createFile(readOnlyIssue!, "application", "new.txt", "new\n"), /source_read_only/);
    await assert.rejects(browser.stage(readOnlyIssue!, "application", ["README.md"]), /source_read_only/);
    await assert.rejects(browser.createCommit(readOnlyIssue!, "application", "Not allowed", { name: "Test User", email: "test@example.test" }), /source_read_only/);
    const realBrowser = new SourceBrowser(database.db, root);
    const snapshotTree = await realBrowser.tree(readOnlyIssue!, "application");
    const snapshotHistory = await realBrowser.history(readOnlyIssue!, "application");
    assert.equal(await worktrees.evictSharedCheckout({ checkout: readOnlyRepository, commonDirectory: cachePath, commit: baseCommit }), true);
    assert.deepEqual(await realBrowser.tree(readOnlyIssue!, "application"), snapshotTree);
    assert.deepEqual(await realBrowser.file(readOnlyIssue!, "application", "README.md"), snapshot);
    assert.deepEqual(await realBrowser.history(readOnlyIssue!, "application"), snapshotHistory);
    await assert.rejects(realBrowser.file(readOnlyIssue!, "application", "missing.txt"), /source_path_not_found/);
    await assert.rejects(realBrowser.file(readOnlyIssue!, "application", "README.md/missing.txt"), /source_path_not_found/);
    await assert.rejects(realBrowser.tree(readOnlyIssue!, "application", "missing/directory"), /source_path_not_found/);
    await assert.rejects(realBrowser.tree(readOnlyIssue!, "application", "README.md"), /source_path_not_directory/);
    await assert.rejects(access(readOnlyRepository), { code: "ENOENT" });
    await withSharedCheckout(async () => {
      assert.equal((await realBrowser.file(readOnlyIssue!, "application", "same-directory/README.md")).content, snapshot.content);
      const file = await openIssueWorkFile(root, readOnlyIssue!.key, "application/README.md", { repositories: await realBrowser.workFileRepositories(readOnlyIssue!) });
      try {
        assert.equal(await file.handle.readFile("utf8"), snapshot.content);
        assert.equal(await worktrees.evictSharedCheckout({ checkout: readOnlyRepository, commonDirectory: cachePath, commit: baseCommit }), false);
      } finally {
        await file.handle.close();
      }
    });

    await database.db.update(issueWorkspaces).set({ runtimeReady: false }).where(eq(issueWorkspaces.issueId, issue!.id));
    await assert.rejects(browser.repositories(issue!), /source_browser_unavailable/);
    // A resolved Issue keeps its recorded worktree until release, but source mutations refuse it.
    await database.db.update(issueWorkspaces).set({ runtimeReady: true }).where(eq(issueWorkspaces.issueId, issue!.id));
    await database.db.update(issues).set({ status: "resolved", resolvedAt: new Date() }).where(eq(issues.id, issue!.id));
    assert.deepEqual(await browser.repositories(issue!), [
      { name: "application", url: "https://git.example.test/application.git", branch: "hotfix-issue-20260815-002", baseCommit: "a".repeat(40), access: "read" },
    ]);
  } finally {
    await database.close();
    await rm(root, { recursive: true, force: true });
  }
});
