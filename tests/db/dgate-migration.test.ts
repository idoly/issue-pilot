import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openDatabase } from "../../src/db/client.ts";
import { loadDgateEnabled } from "../../src/configuration/dgate.ts";
import { migrateBefore, migrateThrough } from "./migration-fixture.ts";

test("the Dgate migration gives existing users no Dgate group and leaves the switch off", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "issue-pilot-dgate-migration-"));
  const db = openDatabase(path.join(root, "issues.db"));
  try {
    await migrateBefore(db, path.join(root, "before"), "0085_dgate");
    db.client.exec("INSERT INTO subjects (subject,created_at,updated_at) VALUES ('owner',1,1)");
    db.client.exec(
      "INSERT INTO user_credentials (subject,revision,production_dms_url,production_dms_authorization,git_private_key,updated_at) VALUES ('owner',7,'https://dms.example.test/sse','Bearer fixture-dms','fixture-key',1)",
    );
    db.client.exec('INSERT INTO application_settings (id,shared_sls_credentials,shared_sls_revision) VALUES (1,\'{"accessKeyId":"fixture-id","accessKeySecret":"fixture-secret"}\',2)');
    const before = db.client.prepare("SELECT * FROM user_credentials").get();
    await migrateThrough(db, path.join(root, "through"), "0085_dgate");

    const after = db.client.prepare("SELECT * FROM user_credentials").get()!;
    assert.deepEqual({ ...after, dgate_endpoint: undefined, dgate_token: undefined }, { ...before, dgate_endpoint: undefined, dgate_token: undefined });
    assert.deepEqual([after.dgate_endpoint, after.dgate_token, after.revision], ["", "", 7], "an existing group is untouched and no session is invalidated");
    const settings = db.client.prepare("SELECT dgate_enabled, shared_sls_revision FROM application_settings WHERE id = 1").get()!;
    assert.deepEqual([settings.dgate_enabled, settings.shared_sls_revision], [0, 2]);
    assert.equal(loadDgateEnabled(db.db), false);
    assert.equal(db.client.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
    assert.equal(db.client.prepare("PRAGMA foreign_key_check").all().length, 0);

    // Without a settings row (a fresh installation) the switch also reads as off.
    db.client.exec("DELETE FROM application_settings");
    assert.equal(loadDgateEnabled(db.db), false);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
