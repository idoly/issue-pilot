import { createBareRemote, git } from "../helpers/git.ts";
import { registerTestRepositories } from "../helpers/repositories.ts";
import assert from "node:assert/strict";
import { planServiceChange } from "../../src/workspace/issue-services.ts";
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";

import { AgentEngine } from "../../src/agent/engine.ts";
import { openApplicationDatabase } from "../../src/db/bootstrap.ts";
import {
  environments,
  globalAgentConfiguration,
  issueAttachments,
  issueRepositories,
  issueRelations,
  issues,
  issueWorkspaces,
  mcpServices,
  serviceDeploymentRepositories,
  serviceDeployments,
  serviceRepositories,
  services,
  subjects,
  userCredentials,
} from "../../src/db/schema.ts";
import { issueNativeTools } from "../../src/agent/native-tools.ts";
import { shellQuote } from "../../src/agent/issue-sandbox.ts";
import type { StartPiSessionOptions } from "../../src/agent/pi-session.ts";
import { repositoryWorkspaceNames, WorktreeManager } from "../../src/workspace/git.ts";
import { IssueProjectManager } from "../../src/workspace/project.ts";
import { claimIssueRoot, issueRoot, sharedCheckoutsRoot } from "../../src/workspace/state.ts";

async function createRemote(root: string): Promise<{ source: string; remotes: [string, string] }> {
  const { source, remote } = await createBareRemote(root, { branch: "prod", files: { "README.md": "production baseline\n" }, extraBranches: ["develop"] });
  const secondary = path.join(root, "secondary.git");
  await git(["clone", "--bare", source, secondary]);
  await git(["-C", source, "remote", "add", "origin", remote]);
  return { source, remotes: [remote, secondary] };
}

test("atomically switches development repository sets across preparation and finalization failures", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-engine-removal-"));
  const stateRoot = path.join(root, "state");
  const database = await openApplicationDatabase(path.join(stateRoot, "issues.db"));
  try {
    await database.db.insert(globalAgentConfiguration).values({ id: 1, provider: "test-provider", model: "test-model", thinkingLevel: "medium" });
    const { source, remotes: initialRemotes } = await createRemote(root);
    const thirdRemote = path.join(root, "tertiary.git");
    await git(["clone", "--bare", source, thirdRemote]);
    const remotes = [...initialRemotes, thirdRemote];
    const targetRemotes: [string, string] = [path.join(root, "target-a", "shared.git"), path.join(root, "target-b", "shared.git")];
    await Promise.all(
      targetRemotes.map(async (remote) => {
        await mkdir(path.dirname(remote), { recursive: true });
        await git(["clone", "--bare", source, remote]);
      }),
    );
    const [dev] = await database.db.select().from(environments).where(eq(environments.kind, "dev")).limit(1);
    await database.db.insert(subjects).values({ subject: "tester", displayName: "Tester", role: "developer" });
    await database.db
      .insert(userCredentials)
      .values({ subject: "tester", modelCredentials: { provider: "test-provider", model: "test-model", thinkingLevel: "medium", codemode: "on", apiKey: "fixture-key" } });
    const [service, extra] = await database.db
      .insert(services)
      .values([
        { key: "removal", name: "Removal" },
        { key: "additional", name: "Additional" },
      ])
      .returning();
    await registerTestRepositories(database.db, [...remotes, ...targetRemotes]);
    const [production] = await database.db.select().from(environments).where(eq(environments.kind, "prod"));
    const bind = async (serviceId: string, urls: string[]) => {
      const rows = await database.db
        .insert(serviceRepositories)
        .values(urls.map((url, index) => ({ serviceId, alias: "repository-" + index, url })))
        .returning();
      await database.db.insert(serviceDeployments).values({ serviceId, environmentId: dev!.id, config: {} });
      const [deployment] = await database.db.insert(serviceDeployments).values({ serviceId, environmentId: production!.id, config: {} }).returning();
      await database.db.insert(serviceDeploymentRepositories).values(rows.map((row) => ({ deploymentId: deployment!.id, repositoryId: row.id, baseBranch: "develop" })));
      return { deployment, rows };
    };
    // Only the extra service can be removed. Shared URLs and their collision-safe directory names must survive it.
    await bind(service!.id, [remotes[0]!, targetRemotes[0]]);
    const { deployment, rows } = await bind(extra!.id, [...remotes, ...targetRemotes]);
    const repositories = rows.slice(0, remotes.length);
    const targetRepositories = rows.slice(remotes.length);
    const [issue] = await database.db
      .insert(issues)
      .values({ key: "ISSUE-20260810-103", title: "Remove repositories", type: "defect_fix", serviceId: service!.id, environmentId: dev!.id, reporterSubject: "tester" })
      .returning();
    await claimIssueRoot(stateRoot, issue!.key);
    await database.db.insert(issueWorkspaces).values({ issueId: issue!.id });

    const projects = new IssueProjectManager(database.db, stateRoot);
    const select = (current: typeof issues.$inferSelect, rows: typeof repositories) =>
      projects.prepare(current, "dev", { change: planServiceChange(database.db, current, extra!.id, { operation: "include", repositories: rows.map((row) => row.alias) })! });
    const [unmanagedIssue] = await database.db
      .insert(issues)
      .values({ key: "ISSUE-20260810-104", title: "Preserve unmanaged workspace", type: "defect_fix", serviceId: service!.id, environmentId: dev!.id, reporterSubject: "tester" })
      .returning();
    await database.db.insert(issueWorkspaces).values({ issueId: unmanagedIssue!.id });
    const unmanagedEvidence = path.join(issueRoot(stateRoot, unmanagedIssue!.key), "operator-evidence.txt");
    await mkdir(path.dirname(unmanagedEvidence), { recursive: true });
    await writeFile(unmanagedEvidence, "preserve\n", "utf8");
    const collision = path.join(issueRoot(stateRoot, unmanagedIssue!.key), repositoryWorkspaceNames(remotes).get(remotes[0]!)!);
    await mkdir(collision);
    await writeFile(path.join(collision, "operator-file.txt"), "do not adopt");
    await assert.rejects(select(unmanagedIssue!, repositories), /workspace_path_already_exists/);
    assert.equal(await readFile(path.join(collision, "operator-file.txt"), "utf8"), "do not adopt");
    assert.equal((await database.db.select().from(issueRepositories).where(eq(issueRepositories.issueId, unmanagedIssue!.id))).length, 0);
    await rm(collision, { recursive: true });
    await select(unmanagedIssue!, repositories);
    assert.equal((await database.db.select().from(issueRepositories).where(eq(issueRepositories.issueId, unmanagedIssue!.id))).length, remotes.length);
    assert.equal(await readFile(unmanagedEvidence, "utf8"), "preserve\n");

    await select(issue!, repositories);
    const prepared = await database.db.select().from(issueRepositories).where(eq(issueRepositories.issueId, issue!.id));
    const preparedByUrl = new Map(prepared.map((repository) => [repository.url, repository]));
    const firstRemovedPath = preparedByUrl.get(remotes[1]!)!.localPath!;
    const dirtyRemovedPath = preparedByUrl.get(remotes[2]!)!.localPath!;
    await writeFile(path.join(dirtyRemovedPath, "untracked.txt"), "preserve\n", "utf8");
    const removeExtra = () => projects.prepare(issue!, "dev", { change: planServiceChange(database.db, issue!, extra!.id, { operation: "remove" })! });
    const targetNames = repositoryWorkspaceNames(targetRemotes);
    const targetPaths = targetRemotes.map((remote) => path.join(issueRoot(stateRoot, issue!.key), targetNames.get(remote)!));

    await assert.rejects(removeExtra(), /workspace_has_changes/);
    await Promise.all([access(firstRemovedPath), access(dirtyRemovedPath), ...targetPaths.map((targetPath) => assert.rejects(access(targetPath)))]);
    const retained = await database.db.select().from(issueRepositories).where(eq(issueRepositories.issueId, issue!.id));
    assert.deepEqual(retained.map((repository) => repository.url).sort(), [...remotes].sort());

    await rm(path.join(dirtyRemovedPath, "untracked.txt"));
    await database.db
      .update(serviceDeploymentRepositories)
      .set({ baseBranch: "missing" })
      .where(and(eq(serviceDeploymentRepositories.deploymentId, deployment!.id), eq(serviceDeploymentRepositories.repositoryId, targetRepositories[1]!.id)));
    await assert.rejects(select(issue!, targetRepositories));
    await Promise.all([...prepared.map((repository) => access(repository.localPath!)), ...targetPaths.map((targetPath) => assert.rejects(access(targetPath)))]);
    assert.deepEqual((await database.db.select().from(issueRepositories).where(eq(issueRepositories.issueId, issue!.id))).map((repository) => repository.url).sort(), [...remotes].sort());
    await database.db
      .update(serviceDeploymentRepositories)
      .set({ baseBranch: "develop" })
      .where(and(eq(serviceDeploymentRepositories.deploymentId, deployment!.id), eq(serviceDeploymentRepositories.repositoryId, targetRepositories[1]!.id)));
    const engineDatabase = database.db;
    const runTransaction = engineDatabase.transaction.bind(engineDatabase);
    let failRepositoryTransaction = true;
    engineDatabase.transaction = ((...args: Parameters<typeof runTransaction>) => {
      if (failRepositoryTransaction) {
        failRepositoryTransaction = false;
        throw new Error("simulated_repository_transaction_failure");
      }
      return runTransaction(...args);
    }) as typeof engineDatabase.transaction;
    await assert.rejects(select(issue!, targetRepositories), /simulated_repository_transaction_failure/);
    await Promise.all([...prepared.map((repository) => access(repository.localPath!)), ...targetPaths.map((targetPath) => assert.rejects(access(targetPath)))]);
    assert.deepEqual((await database.db.select().from(issueRepositories).where(eq(issueRepositories.issueId, issue!.id))).map((repository) => repository.url).sort(), [...remotes].sort());

    await select(issue!, targetRepositories);
    const switched = await database.db.select().from(issueRepositories).where(eq(issueRepositories.issueId, issue!.id));
    assert.deepEqual(switched.map((row) => row.url).sort(), [...remotes, ...targetRemotes].sort());
    const retainedTarget = switched.find((row) => row.url === targetRemotes[0])!;
    const retainedTargetName = retainedTarget.workspaceName!;
    assert.equal(retainedTargetName, targetNames.get(targetRemotes[0]));
    assert.equal(retainedTarget.localPath, targetPaths[0]);

    failRepositoryTransaction = true;
    await assert.rejects(removeExtra(), /simulated_repository_transaction_failure/);
    await Promise.all(switched.map((row) => access(row.localPath!)));
    assert.deepEqual(await database.db.select().from(issueRepositories).where(eq(issueRepositories.issueId, issue!.id)), switched);
    engineDatabase.transaction = runTransaction;
    await removeExtra();
    await Promise.all([firstRemovedPath, dirtyRemovedPath, targetPaths[1]!].map((file) => assert.rejects(access(file), { code: "ENOENT" })));
    assert.equal((await readdir(issueRoot(stateRoot, issue!.key))).includes(retainedTargetName), true);
    const reduced = await database.db.select().from(issueRepositories).where(eq(issueRepositories.issueId, issue!.id));
    assert.deepEqual(
      reduced.map((repository) => repository.url),
      [remotes[0], targetRemotes[0]],
    );
    assert.equal(reduced.find((repository) => repository.url === targetRemotes[0])!.localPath, retainedTarget.localPath);
    assert.equal(reduced.find((repository) => repository.url === targetRemotes[0])!.workspaceName, retainedTarget.workspaceName);

    // Configuration drift is not an explicit removal, even for a clean checkout.
    const lost = database.db
      .select()
      .from(serviceRepositories)
      .where(and(eq(serviceRepositories.serviceId, service!.id), eq(serviceRepositories.url, targetRemotes[0])))
      .get()!;
    await database.db.delete(serviceRepositories).where(eq(serviceRepositories.id, lost.id));
    await assert.rejects(projects.prepare(issue!, "dev"), /issue_repository_configuration_changed/);
    await access(retainedTarget.localPath!);
    assert.deepEqual(await database.db.select().from(issueRepositories).where(eq(issueRepositories.issueId, issue!.id)), reduced);
  } finally {
    await database.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("uses unified issue runtimes while preserving read-only and writable Agent workspaces", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-engine-repositories-"));
  const stateRoot = path.join(root, "state");
  const database = await openApplicationDatabase(path.join(stateRoot, "issues.db"));
  const starts: StartPiSessionOptions[] = [];
  let sessionStops = 0;
  try {
    await database.db.insert(globalAgentConfiguration).values({ id: 1, provider: "test-provider", model: "test-model", thinkingLevel: "medium" });
    const { source, remotes } = await createRemote(root);
    const environmentRows = await database.db.select().from(environments);
    const prod = environmentRows.find((environment) => environment.kind === "prod")!;
    const dev = environmentRows.find((environment) => environment.kind === "dev")!;
    await database.db.insert(subjects).values({ subject: "tester", displayName: "Tester", role: "developer" });
    await database.db
      .insert(userCredentials)
      .values({ subject: "tester", modelCredentials: { provider: "test-provider", model: "test-model", thinkingLevel: "medium", codemode: "on", apiKey: "fixture-key" } });
    await database.db.insert(mcpServices).values({ name: "Global tools", url: "https://tools.example.test/mcp", transport: "streamable_http", enabled: true }).returning();
    await database.db.insert(mcpServices).values({ name: "Disabled tools", url: "https://disabled.example.test/mcp", transport: "streamable_http", enabled: false });
    const [service] = await database.db.insert(services).values({ key: "orders", name: "Orders" }).returning();
    const extraRemote = path.join(root, "extra.git");
    await git(["clone", "--bare", source, extraRemote]);
    await registerTestRepositories(database.db, [...remotes, extraRemote]);
    const [extra] = await database.db.insert(services).values({ key: "extra", name: "Extra" }).returning();
    const [extraRepository] = await database.db.insert(serviceRepositories).values({ serviceId: extra!.id, alias: "extra", url: extraRemote }).returning();
    const [extraDeployment] = await database.db.insert(serviceDeployments).values({ serviceId: extra!.id, environmentId: prod.id, config: {} }).returning();
    await database.db.insert(serviceDeploymentRepositories).values({ deploymentId: extraDeployment!.id, repositoryId: extraRepository!.id, baseBranch: "prod" });
    const { workspacePath: extraCheckout } = await new WorktreeManager(stateRoot).prepareShared({ url: extraRemote, baseBranch: "prod" });
    const repositories = await database.db
      .insert(serviceRepositories)
      .values([
        { serviceId: service!.id, alias: "orders", url: remotes[0] },
        { serviceId: service!.id, alias: "orders-secondary", url: remotes[1] },
      ])
      .returning();
    const deployments = await database.db
      .insert(serviceDeployments)
      .values([
        { serviceId: service!.id, environmentId: prod.id, config: {} },
        { serviceId: service!.id, environmentId: dev.id, config: {} },
      ])
      .returning();
    const [ownedMcp] = await database.db
      .insert(mcpServices)
      .values({ name: "Orders tools", url: "https://orders-tools.example.test/mcp", transport: "streamable_http", enabled: true, deploymentId: deployments[0]!.id })
      .returning();
    // The DingTalk import connection is global; only deployment ownership makes a row a service tool.
    await database.db.insert(mcpServices).values({ name: "dingtalk", url: "https://imports.example.test/mcp", transport: "streamable_http", enabled: true });
    await database.db.insert(serviceDeploymentRepositories).values([
      { deploymentId: deployments[0]!.id, repositoryId: repositories[0]!.id, baseBranch: "prod" },
      { deploymentId: deployments[0]!.id, repositoryId: repositories[1]!.id, baseBranch: "develop" },
      { deploymentId: deployments[1]!.id, repositoryId: repositories[0]!.id, baseBranch: "develop" },
      { deploymentId: deployments[1]!.id, repositoryId: repositories[1]!.id, baseBranch: "prod" },
    ]);
    const [prodIssue, devIssue] = await database.db
      .insert(issues)
      .values([
        { key: "ISSUE-20260810-101", title: "Inspect prod", type: "smart_analysis", serviceId: service!.id, environmentId: prod.id, reporterSubject: "tester" },
        { key: "ISSUE-20260810-102", title: "Fix dev", type: "defect_fix", serviceId: service!.id, environmentId: dev.id, reporterSubject: "tester" },
      ])
      .returning();
    await claimIssueRoot(stateRoot, devIssue!.key);
    await database.db.insert(issueWorkspaces).values([{ issueId: prodIssue!.id }, { issueId: devIssue!.id }]);

    await database.db.insert(issueRelations).values({ issueId: devIssue!.id, relatedIssueId: prodIssue!.id });
    const bashFor = (options: StartPiSessionOptions) => {
      const bash = issueNativeTools({
        writeRoot: options.workspaceRoot,
        stateRoot,
        get readRoots() {
          return options.readRoots ?? [];
        },
      }).find(({ name }) => name === "bash")!;
      return async (command: string) => {
        const result = await bash.execute("git-scope", { command }, undefined, undefined, {} as never);
        assert.match(JSON.stringify(result.content), /SCOPE_OK/);
      };
    };

    const engine = new AgentEngine(database.db, stateRoot);
    const internal = engine as unknown as {
      piRuntime: { start(options: StartPiSessionOptions): Promise<unknown>; close(): Promise<void> };
      run(issueId: string): Promise<void>;
    };
    internal.piRuntime = {
      async start(options) {
        starts.push(options);
        return {
          session: {},
          streaming: false,
          async prompt(message: string) {
            const currentIssue = options.context.environmentKey === "dev" ? devIssue! : prodIssue!;
            const recorded = await database.db.select().from(issueRepositories).where(eq(issueRepositories.issueId, currentIssue.id));
            for (const repository of recorded) assert.ok(message.includes(`recorded baseline: ${repository.commitBefore} from ${repository.baseBranch}`));
            if (starts.length === 1 || starts.length === 3) {
              assert.deepEqual(recorded, []);
              await options.workspaceTool!.execute("include", { operation: "include", service: "orders", repositories: ["orders", "orders-secondary"] }, undefined, undefined, {} as never);
            }
            if (starts.length !== 1) return;
            const bash = bashFor(options);
            const direct = shellQuote(path.join(extraCheckout, "README.md"));
            await bash(`test ! -r ${direct} && printf SCOPE_OK`);
            // The actual workspace owner must retire existing mounts before publishing new repository bindings.
            const native = options.nativeTools!;
            native.begin();
            const read = issueNativeTools(
              {
                writeRoot: options.workspaceRoot,
                stateRoot,
                get readRoots() {
                  return options.readRoots ?? [];
                },
              },
              undefined,
              native,
            ).find((tool) => tool.name === "read")!;
            const proxies = async () => (await readdir(options.workspaceRoot)).filter((name) => name.startsWith(".runtime-proxy-"));
            try {
              await read.execute("initial", { path: "edited-source.csv" }, undefined, undefined, {} as never);
              assert.equal((await proxies()).length, 1);
              const included = await options.workspaceTool!.execute("include", { operation: "include", service: "extra", repositories: ["extra"] }, undefined, undefined, {} as never);
              assert.deepEqual(await proxies(), []);
              const result = included.structuredContent as { repositories: Array<{ name: string; baseCommit: string }> };
              const [extraBinding] = await database.db
                .select()
                .from(issueRepositories)
                .where(and(eq(issueRepositories.issueId, currentIssue.id), eq(issueRepositories.url, extraRemote)));
              assert.equal(result.repositories.find((repository) => repository.name === "extra")!.baseCommit, extraBinding!.commitBefore);
              await bash('test "$(git -C extra show HEAD:README.md)" = "production baseline" && printf SCOPE_OK');
              await read.execute("included", { path: "extra/README.md" }, undefined, undefined, {} as never);
              assert.equal((await proxies()).length, 1);
              await options.workspaceTool!.execute("remove", { operation: "remove", service: "extra" }, undefined, undefined, {} as never);
              assert.deepEqual(await proxies(), []);
              await bash(`test ! -r ${direct} && printf SCOPE_OK`);
            } finally {
              await native.close();
            }
          },
          async stop() {
            sessionStops += 1;
          },
        };
      },
      async close() {},
    };
    const prodRoot = issueRoot(stateRoot, prodIssue!.key);
    await mkdir(prodRoot, { recursive: true });
    const originals = [
      { name: ".attachment-untouched-source.csv", workingFileName: "untouched-source.csv", content: "id,value\n1,original\n" },
      { name: ".attachment-edited-source.csv", workingFileName: "edited-source.csv", content: "id,value\n2,original\n" },
    ];
    for (const original of originals) {
      const objectKey = path.join(prodRoot, original.name);
      await writeFile(objectKey, original.content);
      await chmod(objectKey, 0o400);
      await database.db.insert(issueAttachments).values({
        issueId: prodIssue!.id,
        fileName: original.workingFileName,
        mediaType: "text/csv",
        objectKey,
        size: Buffer.byteLength(original.content),
        sha256: createHash("sha256").update(original.content).digest("hex"),
        uploadedBy: "tester",
      });
    }
    await writeFile(path.join(prodRoot, "edited-source.csv"), "already edited evidence");
    const checkOriginalsAndWorkingFiles = async () => {
      await assert.rejects(stat(path.join(prodRoot, "untouched-source.csv")), { code: "ENOENT" });
      assert.equal(await readFile(path.join(prodRoot, "edited-source.csv"), "utf8"), "already edited evidence");
      for (const original of originals) {
        const file = path.join(prodRoot, original.name);
        assert.equal(await readFile(file, "utf8"), original.content);
        assert.equal((await stat(file)).mode & 0o7777, 0o400);
      }
    };
    await internal.run(prodIssue!.id);
    await checkOriginalsAndWorkingFiles();
    const prodRepositories = await database.db.select().from(issueRepositories).where(eq(issueRepositories.issueId, prodIssue!.id));
    const prodRepositoryByUrl = new Map(prodRepositories.map((repository) => [repository.url, repository]));
    const prodRepository = prodRepositoryByUrl.get(remotes[0])!;
    assert.deepEqual(
      prodRepositories.map(({ url, baseBranch }) => ({ url, baseBranch })).sort((left, right) => left.url.localeCompare(right.url)),
      [
        { url: remotes[0], baseBranch: "prod" },
        { url: remotes[1], baseBranch: "develop" },
      ],
    );
    const [prodWorkspace] = await database.db.select().from(issueWorkspaces).where(eq(issueWorkspaces.issueId, prodIssue!.id));
    assert.equal(prodRepository!.baseBranch, "prod");
    assert.equal(prodRepository!.workingBranch, null);
    assert.equal(prodRepository!.localPath, null);
    assert.equal(prodWorkspace!.runtimeReady, true);
    const prodRuntimeName = repositoryWorkspaceNames(remotes).get(remotes[0])!;
    assert.equal(sessionStops, 1);
    assert.equal(starts[0]!.workspaceRoot, issueRoot(stateRoot, prodIssue!.key));
    await writeFile(path.join(starts[0]!.workspaceRoot, "notes.txt"), "retain analysis");
    assert.equal(
      path.relative(sharedCheckoutsRoot(stateRoot), await git(["-C", path.join(issueRoot(stateRoot, prodIssue!.key), prodRuntimeName), "rev-parse", "--show-toplevel"])).startsWith(".."),
      false,
    );
    await access(issueRoot(stateRoot, prodIssue!.key));
    const oldCheckout = await git(["-C", path.join(prodRoot, prodRuntimeName), "rev-parse", "--show-toplevel"]);

    const firstProdCommit = prodRepository.commitBefore;
    const firstSecondaryCommit = prodRepositoryByUrl.get(remotes[1])!.commitBefore;
    await writeFile(path.join(source, "README.md"), "new production snapshot\n", "utf8");
    await git(["-C", source, "add", "."]);
    await git(["-C", source, "commit", "-m", "new snapshot"]);
    await git(["-C", source, "push", "origin", "prod"]);
    await internal.run(prodIssue!.id);
    await checkOriginalsAndWorkingFiles();
    const refreshedProdRepositories = await database.db.select().from(issueRepositories).where(eq(issueRepositories.issueId, prodIssue!.id));
    const refreshedProdRepositoryByUrl = new Map(refreshedProdRepositories.map((repository) => [repository.url, repository]));
    const refreshedProdRepository = refreshedProdRepositoryByUrl.get(remotes[0])!;
    assert.notEqual(refreshedProdRepository.commitBefore, firstProdCommit);
    assert.equal(refreshedProdRepository.commitBefore, await git(["-C", source, "rev-parse", "prod"]));
    assert.equal(refreshedProdRepositoryByUrl.get(remotes[1])!.commitBefore, firstSecondaryCommit);
    assert.equal(sessionStops, 2);
    assert.equal(await readFile(path.join(starts[1]!.workspaceRoot, "notes.txt"), "utf8"), "retain analysis");

    await internal.run(devIssue!.id);
    const devRepositories = await database.db.select().from(issueRepositories).where(eq(issueRepositories.issueId, devIssue!.id));
    const devRepository = devRepositories.find((repository) => repository.url === remotes[0])!;
    assert.deepEqual(
      devRepositories.map(({ url, baseBranch }) => ({ url, baseBranch })).sort((left, right) => left.url.localeCompare(right.url)),
      [
        { url: remotes[0], baseBranch: "prod" },
        { url: remotes[1], baseBranch: "develop" },
      ],
    );
    const [devWorkspace] = await database.db.select().from(issueWorkspaces).where(eq(issueWorkspaces.issueId, devIssue!.id));
    assert.equal(devRepository!.baseBranch, "prod");
    assert.equal(devRepository!.workingBranch, `hotfix-${devIssue!.key.toLowerCase()}`);
    assert.equal(devRepository!.localPath?.startsWith(issueRoot(stateRoot, devIssue!.key)), true);
    assert.equal(await git(["-C", devRepository!.localPath!, "branch", "--show-current"]), devRepository!.workingBranch);
    assert.equal(devWorkspace!.runtimeReady, true);
    const relatedCode = shellQuote(`.related-${prodIssue!.key.toLowerCase()}/${prodRuntimeName}`);
    const oldFile = shellQuote(path.join(oldCheckout, "README.md"));
    await bashFor(starts[2]!)(`test "$(git -C ${relatedCode} show HEAD:README.md)" = "new production snapshot" && test ! -r ${oldFile} && printf SCOPE_OK`);

    const currentCheckout = await git(["-C", path.join(prodRoot, prodRuntimeName), "rev-parse", "--show-toplevel"]);
    // Snapshot files share inodes across commits, so they stay read-only even outside the sandbox.
    await assert.rejects(writeFile(path.join(currentCheckout, "README.md"), "changed"), { code: "EACCES" });

    await database.db
      .update(serviceDeploymentRepositories)
      .set({ baseBranch: "develop" })
      .where(and(eq(serviceDeploymentRepositories.deploymentId, deployments[0]!.id), eq(serviceDeploymentRepositories.repositoryId, repositories[0]!.id)));
    await database.db
      .update(serviceDeploymentRepositories)
      .set({ baseBranch: "prod" })
      .where(and(eq(serviceDeploymentRepositories.deploymentId, deployments[0]!.id), eq(serviceDeploymentRepositories.repositoryId, repositories[1]!.id)));
    await internal.run(devIssue!.id);
    const repeatedDevRepositories = await database.db.select().from(issueRepositories).where(eq(issueRepositories.issueId, devIssue!.id));
    assert.deepEqual(
      repeatedDevRepositories.map(({ url, baseBranch }) => ({ url, baseBranch })).sort((left, right) => left.url.localeCompare(right.url)),
      [
        { url: remotes[0], baseBranch: "prod" },
        { url: remotes[1], baseBranch: "develop" },
      ],
    );

    for (const start of starts) {
      assert.deepEqual(
        start.mcpConfigurations?.map((row) => [row.id, row.url]),
        [["orders_tools", ownedMcp!.url]],
      );
    }
    const startsBeforeCorruption = starts.length;
    const corrupted = path.join(prodRoot, originals[0]!.name);
    await chmod(corrupted, 0o600);
    await writeFile(corrupted, originals[0]!.content.replace("original", "tampered"));
    await chmod(corrupted, 0o400);
    await assert.rejects(internal.run(prodIssue!.id), /attachment_integrity_check_failed/);
    assert.equal(starts.length, startsBeforeCorruption);
    assert.equal(await readFile(corrupted, "utf8"), originals[0]!.content.replace("original", "tampered"));
    await engine.close();
    assert.equal(sessionStops, 4);
  } finally {
    await database.close();
    await rm(root, { recursive: true, force: true });
  }
});
