// A related Issue that changes while this Issue's round is preparing (before its session exists) must still retire
// the session that preparation creates, instead of letting a later round reuse roots captured before the change.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { peekAgent } from "../helpers/engine.ts";

const { createBareRemote } = await import("../helpers/git.ts");
const { registerTestRepositories } = await import("../helpers/repositories.ts");
const { claimIssueRoot } = await import("../../src/workspace/state.ts");
const { AgentEngine } = await import("../../src/agent/engine.ts");
const { openApplicationDatabase } = await import("../../src/db/bootstrap.ts");
const schema = await import("../../src/db/schema.ts");

test("a related Issue released during preparation retires the session that preparation creates", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ip-repro-scope-"));
  const stateRoot = path.join(root, "state");
  const database = await openApplicationDatabase(path.join(stateRoot, "issues.db"));
  let engine: InstanceType<typeof AgentEngine> | undefined;
  try {
    const { remote } = await createBareRemote(root, { branch: "develop", remote: "orders.git" });
    await database.db.insert(schema.globalAgentConfiguration).values({ id: 1, provider: "test-provider", model: "test-model", thinkingLevel: "medium" });
    await database.db.insert(schema.subjects).values({ subject: "tester", displayName: "Tester", role: "developer" });
    await database.db
      .insert(schema.userCredentials)
      .values({ subject: "tester", modelCredentials: { provider: "test-provider", model: "test-model", thinkingLevel: "medium", codemode: "on", apiKey: "fixture-key" } });
    const environmentRows = await database.db.select().from(schema.environments);
    const dev = environmentRows.find((environment: { kind: string }) => environment.kind === "dev")!;
    const prod = environmentRows.find((environment: { kind: string }) => environment.kind === "prod")!;
    await registerTestRepositories(database.db, [remote]);
    const [service] = await database.db.insert(schema.services).values({ key: "orders", name: "orders" }).returning();
    const [repository] = await database.db.insert(schema.serviceRepositories).values({ serviceId: service!.id, alias: "orders", url: remote }).returning();
    await database.db.insert(schema.serviceDeployments).values({ serviceId: service!.id, environmentId: dev.id, config: {} });
    const [prodDeployment] = await database.db.insert(schema.serviceDeployments).values({ serviceId: service!.id, environmentId: prod.id, config: {} }).returning();
    await database.db.insert(schema.serviceDeploymentRepositories).values({ deploymentId: prodDeployment!.id, repositoryId: repository!.id, baseBranch: "develop" });
    const [issue, related] = await database.db
      .insert(schema.issues)
      .values([
        { key: "ISSUE-20261119-001", title: "Reader", type: "defect_fix", serviceId: service!.id, environmentId: dev.id, reporterSubject: "tester" },
        { key: "ISSUE-20261119-002", title: "Evidence", type: "defect_fix", serviceId: service!.id, environmentId: dev.id, reporterSubject: "tester" },
      ])
      .returning();
    for (const row of [issue!, related!]) {
      await claimIssueRoot(stateRoot, row.key);
      await database.db.insert(schema.issueWorkspaces).values({ issueId: row.id });
    }
    await database.db.insert(schema.issueRelations).values({ issueId: issue!.id, relatedIssueId: related!.id });

    engine = new AgentEngine(database.db, stateRoot);
    const internal = engine as unknown as {
      piRuntime: { start(): Promise<unknown>; close(): Promise<void> };
      run(issueId: string): Promise<void>;
    };
    internal.piRuntime = {
      async start() {
        // Preparation has already read the related views. The related Issue is now released: its release marker is a
        // round input of this reader, although nothing tells this engine about it.
        await database.db.update(schema.issueWorkspaces).set({ releasedAt: new Date() }).where(eq(schema.issueWorkspaces.issueId, related!.id));
        return { session: {}, streaming: false, async prompt() {}, async stop() {} };
      },
      async close() {},
    };
    await internal.run(issue!.id);
    // The round itself completes, then retires the session it prepared: the next message re-prepares.
    assert.equal(Boolean(peekAgent(internal, issue!.id)?.session), false, "the session prepared before the change is retired");
  } finally {
    await engine?.close();
    await database.close();
    await rm(root, { recursive: true, force: true });
  }
});
