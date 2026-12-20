import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { fauxAssistantMessage, fauxProvider, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { ModelRuntime, type SessionManager } from "@earendil-works/pi-coding-agent";
import type { AgentSessionContext } from "../../src/agent/context.ts";
import { AgentEngine } from "../../src/agent/engine.ts";
import { sessionTranscript } from "../../src/agent/events.ts";
import { appendAgentMessage, pendingAgentMessages, startAgentMessage } from "../../src/agent/message-delivery.ts";
import { createPrivateSessionManager, PiSessionRuntime, syncSessionFile } from "../../src/agent/pi-session.ts";
import { agentSystemPrompt, continuationPrompt } from "../../src/agent/prompts.ts";
import { readIssueSessionHistory } from "../../src/agent/session-reset.ts";
import { claimIssueRoot, issueRoot } from "../../src/workspace/state.ts";
import { openApplicationDatabase } from "../../src/db/bootstrap.ts";
import { openDatabase } from "../../src/db/client.ts";
import { migrateBefore, migrateThrough } from "./migration-fixture.ts";
import { writeBatch } from "../helpers/sqlite.ts";

const issue = (id: string, key: string, extra = "", values = "") =>
  `INSERT INTO issues (id, key, title, description, type, service_id, environment_id, reporter_subject, created_at, updated_at${extra}) VALUES ('${id}', '${key}', 'Title', '', 'feature_development', 'service', 'env', 'owner', 1, 1${values})`;

const child = { id: "child", key: "ISSUE-20261201-007", serviceId: "service", environmentId: "env" };
const started = { id: "review", subject: "owner" };
const queued = { id: "follow-up", subject: "owner" };

async function childSession(root: string) {
  await claimIssueRoot(root, child.key);
  const cwd = issueRoot(root, child.key);
  const manager = await createPrivateSessionManager(cwd, cwd);
  const entry = appendAgentMessage(manager, child, "Review v8.6.0", [], started);
  startAgentMessage(manager, entry, child);
  manager.appendMessage({ role: "user", content: "Review v8.6.0. Require version approval before merging.", timestamp: Date.now() });
  // Synthetic retired tool declaration and a historical workspace selector, not live capabilities.
  manager.appendMessage({ role: "system", content: "", toolsAdded: [{ name: "version_approval", description: "Check version approval", parameters: {} }], timestamp: Date.now() });
  const calls = [fauxToolCall("version_approval", {}, { id: "approval" }), fauxToolCall("workspace", { operation: "sync", repository: "orders", source: "version" }, { id: "sync" })];
  manager.appendMessage(fauxAssistantMessage(calls, { stopReason: "toolUse" }));
  for (const call of calls)
    manager.appendMessage({ role: "toolResult", toolCallId: call.id, toolName: call.name, isError: false, content: [{ type: "text", text: `${call.id} recorded for v8.6.0` }], timestamp: Date.now() });
  manager.appendMessage(fauxAssistantMessage("Review complete."));
  appendAgentMessage(manager, child, "Summarize the review", [], queued);
  const file = manager.getSessionFile()!;
  await syncSessionFile(file);
  return { file, sessionId: manager.getSessionId(), bytes: await readFile(file) };
}

async function continueReview(manager: SessionManager, agentDirectory: string) {
  const context: AgentSessionContext = {
    issueKey: child.key,
    serviceKey: "orders",
    environmentKey: "dev",
    codemode: "off",
    capabilities: [],
    model: { provider: "fixture", modelId: "review", thinkingLevel: "off" },
  };
  const models = await ModelRuntime.create({ authPath: path.join(agentDirectory, "auth.json"), modelsPath: null, modelsStorePath: path.join(agentDirectory, "models.json"), refreshOnCreate: false });
  const faux = fauxProvider({ provider: context.model.provider, models: [{ id: context.model.modelId, contextWindow: 64000 }] });
  models.registerNativeProvider(faux.provider);
  const requests: TranscriptContext[] = [];
  faux.setResponses([
    (transcript) => {
      requests.push(transcript);
      return fauxAssistantMessage("Continued from archived evidence.");
    },
  ]);
  const executions: string[] = [];
  const runtime = new PiSessionRuntime(() => ({ load: async () => models, close: async () => {} }));
  const managed = await runtime.start({
    manager,
    context,
    deploymentConfig: {},
    modelApiKey: "fixture",
    workspaceRoot: manager.getCwd(),
    agentDirectory,
    systemPrompt: agentSystemPrompt(context, { environmentKind: "dev", mcpTools: false }),
    onEvent: (event) => {
      if (event.type === "tool_execution_start") executions.push(event.toolName);
    },
  });
  try {
    assert.ok(!managed.session.getActiveToolNames().includes("version_approval"));
    const [input] = pendingAgentMessages(manager);
    assert.ok(input);
    startAgentMessage(manager, input.id, child);
    await syncSessionFile(manager.getSessionFile()!);
    await managed.prompt(continuationPrompt(child.key, [], "attachments", input.message));
    assert.deepEqual(executions, []);
    assert.equal(faux.state.callCount, 1);
    const transcript = requests[0]!;
    const policy = JSON.stringify(transcript.messages.filter((message) => message.role === "system"));
    assert.match(policy, /Development code branches are independent/);
    assert.doesNotMatch(policy, /Require version approval/);
    assert.ok(transcript.messages.some((message) => message.role === "toolResult" && message.toolName === "version_approval"));
    const prompts = transcript.messages.filter((message) => message.role === "user");
    assert.equal(prompts.length, 2);
    assert.match(JSON.stringify(prompts[0]?.content), /Require version approval/);
    assert.match(JSON.stringify(prompts[1]?.content), /Summarize the review/);
  } finally {
    await managed.stop();
  }
}

test("0084 guards membership until 0088 archives it, preserving Issue data, bindings and resumable Pi history", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-versions-"));
  const file = path.join(root, "issues.db");
  const database = openDatabase(file);
  const previous = process.env.PI_CODING_AGENT_DIR;
  const agentDirectory = path.join(root, "pi");
  try {
    await mkdir(agentDirectory);
    process.env.PI_CODING_AGENT_DIR = agentDirectory;
    await migrateBefore(database, path.join(root, "before"), "0084_issue_versions");
    database.client.exec("PRAGMA foreign_keys = ON");
    writeBatch(database.client, [
      "INSERT INTO subjects (subject, role, active, created_at, updated_at) VALUES ('owner', 'developer', 1, 1, 1)",
      "INSERT INTO environments (id, key, name, kind, created_at, updated_at) VALUES ('env', 'dev', 'Dev', 'dev', 1, 1)",
      "INSERT INTO services (id, key, name, created_at, updated_at) VALUES ('service', 'orders', 'Orders', 1, 1)",
      "INSERT INTO service_deployments (id, service_id, environment_id, config, created_at, updated_at) VALUES ('deployment', 'service', 'env', '{}', 1, 1)",
      issue("old", "ISSUE-20261201-001"),
      issue("referenced", "ISSUE-20261201-002"),
      "INSERT INTO issue_relations (issue_id, related_issue_id, created_at) VALUES ('old', 'referenced', 1)",
    ]);
    await migrateThrough(database, path.join(root, "through"), "0084_issue_versions");
    const { client } = database;
    assert.deepEqual(
      { ...client.prepare("SELECT version_name, parent_issue_id, content_revision, approved_content_revision FROM issues WHERE id = 'old'").get() },
      {
        version_name: null,
        parent_issue_id: null,
        content_revision: 0,
        approved_content_revision: null,
      },
    );
    assert.equal(client.prepare("SELECT kind FROM issue_relations").get()?.kind, "reference");

    // Content is the title, description and attachments; assignment and priority do not advance it.
    const revision = () => Number(client.prepare("SELECT content_revision FROM issues WHERE id = 'old'").get()?.content_revision);
    client.exec("UPDATE issues SET priority = 'p1', assignee_subject = 'owner' WHERE id = 'old'");
    client.exec("UPDATE issues SET title = 'Title', description = '' WHERE id = 'old'");
    assert.equal(revision(), 0);
    client.exec("UPDATE issues SET description = 'Changed' WHERE id = 'old'");
    assert.equal(revision(), 1);
    client.exec(
      "INSERT INTO issue_attachments (id, issue_id, file_name, media_type, size, object_key, sha256, uploaded_by, created_at) VALUES ('attachment', 'old', 'a.txt', 'text/plain', 1, '.attachment-a', 'digest', 'owner', 1)",
    );
    assert.equal(revision(), 2);
    client.exec("DELETE FROM issue_attachments WHERE id = 'attachment'");
    assert.equal(revision(), 3);

    assert.throws(() => client.exec("INSERT INTO issue_relations (issue_id, related_issue_id, kind, created_at) VALUES ('referenced', 'old', 'blocks', 1)"), /invalid_issue_relation_kind/);
    client.exec("INSERT INTO issue_relations (issue_id, related_issue_id, kind, created_at) VALUES ('referenced', 'old', 'depends_on', 1)");

    client.exec(issue("version", "ISSUE-20261201-003", ", version_name", ", 'v8.6.0'"));
    assert.throws(() => client.exec(issue("duplicate", "ISSUE-20261201-004", ", version_name", ", 'v8.6.0'")), /UNIQUE/);
    // A child needs an unresolved main Issue, and cannot be a version itself.
    assert.throws(() => client.exec(issue("orphan", "ISSUE-20261201-005", ", parent_issue_id", ", 'old'")), /version_parent_unavailable/);
    assert.throws(() => client.exec(issue("nested", "ISSUE-20261201-006", ", parent_issue_id, version_name", ", 'version', 'v9'")), /version_parent_unavailable/);
    client.exec(issue(child.id, child.key, ", parent_issue_id", ", 'version'"));
    assert.throws(() => client.exec("UPDATE issues SET parent_issue_id = NULL WHERE id = 'child'"), /version_membership_immutable/);
    assert.throws(() => client.exec("UPDATE issues SET version_name = 'v8.6.1' WHERE id = 'version'"), /version_membership_immutable/);

    // The main Issue completes only after its children; a child reopens only under an open main Issue.
    const resolve = (id: string) => client.exec(`UPDATE issues SET status = 'resolved', resolved_at = 2 WHERE id = '${id}'`);
    const reopen = (id: string) => client.exec(`UPDATE issues SET status = 'open', resolved_at = NULL WHERE id = '${id}'`);
    assert.throws(() => resolve("version"), /version_has_unresolved_children/);
    resolve("child");
    resolve("version");
    assert.throws(() => client.exec(issue("late", "ISSUE-20261201-008", ", parent_issue_id", ", 'version'")), /version_parent_unavailable/);
    assert.throws(() => reopen("child"), /version_parent_resolved/);
    reopen("version");
    reopen("child");
    assert.deepEqual(client.prepare("PRAGMA foreign_key_check").all(), []);

    // Retiring the workflow keeps the Issue, original approvals and access to previously related evidence.
    client.exec("PRAGMA foreign_keys = OFF");
    await migrateBefore(database, path.join(root, "before-retirement"), "0088_retire_issue_versions");
    client.exec("PRAGMA foreign_keys = ON");
    writeBatch(client, [
      issue("sibling", "ISSUE-20261201-008", ", parent_issue_id", ", 'version'"),
      "INSERT INTO issue_relations (issue_id, related_issue_id, kind, created_at) VALUES ('child', 'sibling', 'depends_on', 3)",
      "UPDATE issues SET approved_at = 4, approved_by_subject = 'owner', approved_content_revision = content_revision WHERE id = 'child'",
      "UPDATE issues SET title = 'Revised' WHERE id = 'child'",
      "INSERT INTO issue_workspaces (issue_id, created_at, updated_at) SELECT id, 1, 1 FROM issues",
      "INSERT INTO issue_repositories (id, issue_id, url, base_branch, working_branch, local_path, commit_before, created_at, updated_at) VALUES ('repo', 'child', 'example', 'dev-v8.6.0', 'feature-old', 'local', 'original', 1, 1)",
    ]);
    const history = await childSession(root);
    client.prepare("INSERT INTO issue_pilot_sessions (issue_id, session_file, created_at, updated_at) VALUES ('child', ?, 1, 1)").run(history.file);
    const bindings = () =>
      ["issue_workspaces", "issue_pilot_sessions", "issue_repositories"].map((table) =>
        client.prepare(`SELECT * FROM ${table} WHERE issue_id NOT IN ('interrupted','ordinary') ORDER BY issue_id`).all(),
      );
    const before = bindings();
    const pairs = () => client.prepare("SELECT issue_id, related_issue_id, created_at FROM issue_relations ORDER BY issue_id").all();
    const beforePairs = pairs();
    client.exec("PRAGMA foreign_keys = OFF");
    writeBatch(client, [
      issue("interrupted", "ISSUE-20261201-009", ", version_name, status", ", 'next', 'in_progress'"),
      issue("ordinary", "ISSUE-20261201-010", ", status", ", 'in_progress'"),
      "INSERT INTO issue_workspaces (issue_id, status, created_at, updated_at) VALUES ('interrupted', 'running', 1, 1), ('ordinary', 'running', 1, 1)",
    ]);
    await openApplicationDatabase(file, () => database);
    assert.deepEqual(await readFile(history.file), history.bytes);
    const recovered = client.prepare("SELECT i.status, w.status AS workspace, w.last_error FROM issues i JOIN issue_workspaces w ON i.id = w.issue_id WHERE i.id = ?");
    for (const [id, status] of [
      ["interrupted", "pending"],
      ["ordinary", "open"],
    ] as const) {
      assert.deepEqual({ ...recovered.get(id) }, { status, workspace: "failed", last_error: "agent_interrupted_by_api_restart" });
    }
    resolve("interrupted");
    const archive = (id: string) => JSON.parse(String(client.prepare("SELECT record FROM retired_issue_versions WHERE issue_id = ?").get(id)?.record));
    assert.equal(archive("version").version_name, "v8.6.0");
    assert.equal(archive("version").status, "open");
    assert.deepEqual(archive("child"), {
      key: "ISSUE-20261201-007",
      status: "open",
      version_name: null,
      parent_issue_id: "version",
      content_revision: 1,
      approved_content_revision: 0,
      approved_by_subject: "owner",
      approved_at: 4,
      depends_on: [{ id: "sibling", created_at: 3 }],
    });
    assert.deepEqual(bindings(), before);
    assert.deepEqual(pairs(), beforePairs);

    assert.deepEqual(
      client
        .prepare("SELECT id FROM issues WHERE status = 'pending'")
        .all()
        .map((row) => row.id),
      ["version"],
    );
    resolve("version");
    resolve("child");
    reopen("child");
    client.exec("DELETE FROM issue_relations WHERE issue_id = 'child'");
    assert.equal(archive("child").depends_on[0].id, "sibling");
    assert.deepEqual(client.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(client.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");

    database.close();
    const restarted = await openApplicationDatabase(file);
    try {
      const readHistory = () => readIssueSessionHistory(restarted.db, root, child, history.sessionId);
      const manager = await readHistory();
      const events = sessionTranscript(manager, child.id).map(({ event }) => event);
      assert.deepEqual(
        events.filter((event) => event.type === "issue_user"),
        [
          { type: "issue_user", message: "Review v8.6.0" },
          { type: "issue_user", message: "Summarize the review", delivery: "queued" },
        ],
      );
      const review = events[1];
      assert.ok(review?.type === "message_end" && review.message.role === "assistant");
      assert.deepEqual(review.message.content, [
        { type: "toolCall", id: "approval", name: "version_approval", arguments: {} },
        { type: "toolCall", id: "sync", name: "workspace", arguments: { operation: "sync", repository: "orders", source: "version" } },
      ]);
      assert.deepEqual(
        events.flatMap((event) => (event.type === "message_end" && event.message.role === "toolResult" ? [[event.message.toolName, event.message.content]] : [])),
        [
          ["version_approval", [{ type: "text", text: "approval recorded for v8.6.0" }]],
          ["workspace", [{ type: "text", text: "sync recorded for v8.6.0" }]],
        ],
      );
      assert.deepEqual(
        pendingAgentMessages(manager).map((input) => input.message),
        ["Summarize the review"],
      );
      const engine = new AgentEngine(restarted.db, root);
      try {
        assert.equal(engine.isRunning(child.id), false);
        for (const [request, message, state] of [
          [started, "Review v8.6.0", "started"],
          [queued, "Summarize the review", "queued"],
        ] as const) {
          assert.deepEqual(await engine.messageReceipt(child, request, async () => {}), { state });
          await engine.send(child.id, message, undefined, [], undefined, request);
          assert.equal(engine.isRunning(child.id), false);
        }
      } finally {
        await engine.close();
      }
      assert.deepEqual(await readFile(history.file), history.bytes);

      // Only an explicit mock turn may advance the pending input, appending to the same session.
      await continueReview(manager, agentDirectory);
      assert.deepEqual((await readFile(history.file)).subarray(0, history.bytes.length), history.bytes);
      const continued = await readHistory();
      assert.deepEqual(pendingAgentMessages(continued), []);
      const last = sessionTranscript(continued, child.id).at(-1)?.event;
      assert.ok(last?.type === "message_end" && last.message.role === "assistant");
      assert.deepEqual(last.message.content, [{ type: "text", text: "Continued from archived evidence." }]);
    } finally {
      restarted.close();
    }
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    if (database.client.isOpen) database.close();
    await rm(root, { recursive: true, force: true });
  }
});
