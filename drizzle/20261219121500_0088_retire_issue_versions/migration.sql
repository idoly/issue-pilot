-- Preserve historical membership, approval and ordering outside the live Issue model.
-- Keys remain intelligible even if the owner later deletes an Issue. No runtime reads this archive.
CREATE TABLE retired_issue_versions (
  issue_id text PRIMARY KEY NOT NULL,
  record text NOT NULL CHECK(json_valid(record))
);
--> statement-breakpoint
INSERT INTO retired_issue_versions (issue_id, record)
SELECT i.id, json_object(
  'key', i.key, 'status', i.status,
  'version_name', i.version_name, 'parent_issue_id', i.parent_issue_id,
  'content_revision', i.content_revision, 'approved_content_revision', i.approved_content_revision,
  'approved_by_subject', i.approved_by_subject, 'approved_at', i.approved_at,
  'depends_on', (SELECT json_group_array(json_object('id', r.related_issue_id, 'created_at', r.created_at) ORDER BY r.created_at, r.related_issue_id)
                 FROM issue_relations AS r WHERE r.issue_id = i.id AND r.kind = 'depends_on')
)
FROM issues AS i
WHERE i.version_name IS NOT NULL OR i.parent_issue_id IS NOT NULL OR i.approved_content_revision IS NOT NULL
   OR i.approved_by_subject IS NOT NULL OR i.approved_at IS NOT NULL OR i.content_revision <> 0
   OR EXISTS (SELECT 1 FROM issue_relations AS r WHERE r.issue_id = i.id AND r.kind = 'depends_on');
--> statement-breakpoint
-- A main Issue could be resolved without a round. Keep it closable via the ordinary pending -> resolved action.
-- This upgrade runs before bootstrap. Preserve the restart diagnostic without letting ordinary
-- recovery reopen these mains after their membership has been archived.
UPDATE issue_workspaces
SET status = 'failed', released_at = NULL, last_error = coalesce(last_error, 'agent_interrupted_by_api_restart'), updated_at = unixepoch()
WHERE status IN ('preparing', 'running') AND issue_id IN (SELECT id FROM issues WHERE version_name IS NOT NULL);
--> statement-breakpoint
UPDATE issues SET status = 'pending', updated_at = unixepoch()
WHERE version_name IS NOT NULL AND status IN ('open', 'in_progress');
--> statement-breakpoint
DROP TRIGGER issues_version_child_reopen;
--> statement-breakpoint
DROP TRIGGER issues_version_resolve;
--> statement-breakpoint
DROP TRIGGER issues_version_membership_immutable;
--> statement-breakpoint
DROP TRIGGER issues_version_parent_insert;
--> statement-breakpoint
DROP TRIGGER issue_attachment_removed_content_revision;
--> statement-breakpoint
DROP TRIGGER issue_attachment_added_content_revision;
--> statement-breakpoint
DROP TRIGGER issues_content_revision;
--> statement-breakpoint
DROP TRIGGER issue_relations_kind_valid_update;
--> statement-breakpoint
DROP TRIGGER issue_relations_kind_valid_insert;
--> statement-breakpoint
DROP INDEX issues_version_name_unique;
--> statement-breakpoint
DROP INDEX issues_parent_idx;
--> statement-breakpoint
-- Both relation kinds already granted the same read-only context. Preserve every pair and its timestamp.
ALTER TABLE issue_relations DROP COLUMN kind;
--> statement-breakpoint
ALTER TABLE issues DROP COLUMN approved_content_revision;
--> statement-breakpoint
ALTER TABLE issues DROP COLUMN approved_at;
--> statement-breakpoint
ALTER TABLE issues DROP COLUMN approved_by_subject;
--> statement-breakpoint
ALTER TABLE issues DROP COLUMN content_revision;
--> statement-breakpoint
ALTER TABLE issues DROP COLUMN parent_issue_id;
--> statement-breakpoint
ALTER TABLE issues DROP COLUMN version_name;
