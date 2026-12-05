import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openDatabase } from "../../src/db/client.ts";
import { migrateBefore, migrateThrough } from "./migration-fixture.ts";

test("converts only the key for the current global provider into a personal model group", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-personal-model-migration-")),
    folder = path.join(root, "migrations");
  const db = openDatabase(path.join(root, "issues.db"));
  try {
    await migrateBefore(db, folder, "0067_personal_model_credentials");
    db.client.exec("INSERT INTO global_agent_configuration (id,provider,model,thinking_level,codemode,created_at,updated_at) VALUES (1,'global.provider','global-model','high','only',1,1)");
    for (const [subject, keys] of [
      ["matching", { "global.provider": "matching-key", other: "kept-history" }],
      ["other", { other: "other-key" }],
      ["empty", { "global.provider": "" }],
    ] as const) {
      db.client.prepare("INSERT INTO subjects (subject,created_at,updated_at) VALUES (?,1,1)").run(subject);
      db.client.prepare("INSERT INTO user_credentials (subject,revision,model_api_keys,updated_at) VALUES (?,3,?,1)").run(subject, JSON.stringify(keys));
    }
    // Stop before 0082: that later migration removes the retired key column after its offline export.
    await migrateThrough(db, path.join(root, "through-before-secret-retirement"), "0081_drop_issue_comments");
    const rows = Object.fromEntries(
      db.client
        .prepare("SELECT subject, revision, model_api_keys, model_credentials FROM user_credentials")
        .all()
        .map((row) => [row.subject, row]),
    );
    assert.deepEqual(JSON.parse(String(rows.matching!.model_credentials)), { provider: "global.provider", model: "global-model", thinkingLevel: "high", codemode: "only", apiKey: "matching-key" });
    assert.equal(rows.matching!.revision, 4);
    assert.deepEqual(JSON.parse(String(rows.matching!.model_api_keys)), { "global.provider": "matching-key", other: "kept-history" });
    for (const subject of ["other", "empty"]) {
      assert.equal(rows[subject]!.model_credentials, null);
      assert.equal(rows[subject]!.revision, 3);
    }
    assert.equal(db.client.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
    assert.equal(db.client.prepare("PRAGMA foreign_key_check").all().length, 0);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
