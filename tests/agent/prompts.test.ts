import assert from "node:assert/strict";
import { test } from "node:test";

import { agentSystemPrompt, continuationPrompt, initialPrompt, promptWithRuntimeTime, runtimeTimeContext } from "../../src/agent/prompts.ts";

const now = new Date("2026-08-06T01:52:43.000Z");

const baseContext = {
  issueKey: "ISSUE-20261016-001",
  serviceKey: "service",
  environmentKey: "prod",
  model: { provider: "test", modelId: "test", thinkingLevel: "medium" as const },
  codemode: "off" as const,
  capabilities: [] as Array<"dms" | "sls">,
};

test("gates code modification, remote branch selection and coding guidelines on the environment kind", () => {
  for (const environmentKind of ["prod", "test", "dev"] as const) {
    const development = environmentKind === "dev";
    const prompt = agentSystemPrompt({ ...baseContext, environmentKey: environmentKind }, { environmentKind, mcpTools: false });
    assert.equal(prompt.match(/# Karpathy Guidelines/g)?.length ?? 0, development ? 1 : 0);
    assert.equal(prompt.includes("Commit or push only as explicitly requested"), development);
    assert.match(prompt, /tool availability and tool validation as hard authorization boundaries/);
    assert.match(prompt, /Reply to users in Simplified Chinese unless the user asks for another language/);
    // Native query and MCP guidance appear only when those tools are actually available.
    assert.doesNotMatch(prompt, /service_query|mcp__/);
    assert.match(prompt, /omitting repositories adds service context only/);
    assert.equal(prompt.includes("Development Git:"), development);
    assert.equal(prompt.includes("remoteBranch"), development);
    assert.equal(prompt.includes("workspace compare"), development);
    assert.doesNotMatch(prompt, /Development change review:|Write every Git commit/);
    assert.equal(prompt.includes("shared read-only snapshots of recorded baselines"), !development);
    assert.equal(prompt.includes("writable checkouts on this Issue's own branches"), development);
    assert.equal(prompt.includes("explicitly select the source environment for every query"), development);
    assert.equal(prompt.includes("Query and describe services only in the Issue's environment."), !development);
    assert.match(prompt, /Never change the shared host/);
  }
  const withTools = agentSystemPrompt({ ...baseContext, capabilities: ["dms"] }, { environmentKind: "prod", mcpTools: true });
  assert.match(withTools, /service_query/);
  assert.match(withTools, /MCP servers configured for this Issue's entry and included services, and the credential owner's personal MCP connections, expose separate mcp__ tools/);
  assert.doesNotMatch(withTools, /global MCP|every Issue environment/);
  // DMS pacing and backoff belong to the service_query tool guidelines, not the system prompt.
  assert.match(withTools, /resume from verified checkpoints/);
  assert.doesNotMatch(withTools, /serially with spacing|quota/);
});

test("allows a multi-step SQL draft in a read-only investigation without authorizing execution", () => {
  const prompt = agentSystemPrompt({ ...baseContext, capabilities: ["dms"] }, { environmentKind: "prod", workMode: "production_analysis", mcpTools: true });
  assert.match(prompt, /provide the requested SQL for human review, including UPDATE and DELETE/i);
  assert.match(prompt, /do not execute the drafted changes through any tool/i);
  assert.match(prompt, /provide the statements in dependency order even without a transaction/i);
});

test("injects the runtime time and gates repository and related-Issue workspace guidance", () => {
  const expected = new RegExp("2026-08-06T09:52:43\\+08:00");
  assert.match(runtimeTimeContext(now), expected);
  assert.match(promptWithRuntimeTime("sls latest record", now), /sls latest record/);
  assert.match(promptWithRuntimeTime("sls latest record", now), expected);

  const readOnlyRepositories = [{ url: "git@example/repo.git", branch: "main", baseBranch: "main", baseCommit: "1234567890abcdef1234567890abcdef12345678", path: "/workspace/repo", readOnly: true }];
  const continuation = continuationPrompt("ISSUE-20260810-001", readOnlyRepositories, "/issues/issue-20260810-001/attachments", undefined, now);
  assert.match(continuation, expected);
  assert.match(continuation, /\(main, read-only, recorded baseline/);
  assert.doesNotMatch(continuation, /Project checks|full npm or Maven builds/);
  assert.doesNotMatch(continuation, /workspace stage|commit or push/);
  const initial = initialPrompt(
    {
      issueKey: "ISSUE-20260810-001",
      title: "Latest log",
      description: "Read the latest SLS record",
      issueType: "smart_analysis",
      repositories: readOnlyRepositories,
      service: { key: "service", name: "Service" },
      attachmentPath: "/issues/issue-20260810-001/attachments",
    },
    now,
  );
  assert.match(initial, expected);
  assert.doesNotMatch(initial, /local changes/);
  assert.ok(initial.includes(`recorded baseline: ${readOnlyRepositories[0]!.baseCommit}`));
  assert.ok(initial.includes(`from ${readOnlyRepositories[0]!.baseBranch}`));

  const related = continuationPrompt("ISSUE-20260810-003", readOnlyRepositories, "/issues/issue-20260810-003/attachments", undefined, now, ["ISSUE-20260809-099"]);
  assert.match(related, /\.related-issue-20260809-099\.json/);
  assert.match(related, /read-only evidence/);
  assert.doesNotMatch(continuation, /related-issue/);

  const writable = continuationPrompt(
    "ISSUE-20260810-002",
    [{ ...readOnlyRepositories[0]!, branch: "issue-hotfix", baseBranch: "prod", readOnly: false }],
    "/issues/issue-20260810-002/attachments",
    undefined,
    now,
  );
  assert.match(writable, /issue-hotfix, writable, recorded baseline: .* from prod/);
  assert.doesNotMatch(writable, /read-only/);
  assert.doesNotMatch(writable, /Project checks|full npm or Maven builds/);
  const empty = continuationPrompt("ISSUE-20260810-002", [], "/attachments", "Read the implementation", now);
  assert.match(empty, /No repositories open.*workspace include/);
  assert.doesNotMatch(empty, /read-only|writable/);
});

test("selects the work-mode guidance without prescribing a fixed investigation sequence", () => {
  const prompt = (
    workMode: "production_analysis" | "test_analysis" | "development_fix" | "development_feature" | undefined,
    environmentKind: "prod" | "test" | "dev" = workMode?.startsWith("development") ? "dev" : "prod",
  ) => agentSystemPrompt({ ...baseContext, environmentKey: environmentKind }, { environmentKind, mcpTools: false, workMode });

  const analysis = prompt("production_analysis");
  assert.match(analysis, /keep code and data read-only/);
  assert.match(prompt("test_analysis"), /keep code and data read-only/);
  const fix = prompt("development_fix");
  assert.match(fix, /trace the reported symptom to its cause/);
  const feature = prompt("development_feature");
  assert.match(feature, /expected behavior and acceptance cases/);
  assert.match(prompt(undefined, "dev"), /Investigate only; do not modify code or data/);
  for (const value of [analysis, fix, feature]) {
    assert.match(value, /Verification policy:/);
    assert.match(value, /Report the checks actually run/);
    assert.doesNotMatch(value, /at least two plausible explanations|Change impact checklist/);
  }
});
