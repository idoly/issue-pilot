-- Version development: a main Issue carries a version name; child Issues point at it. Approval records the
-- content revision it saw, and content (title, description, attachments) advances that revision.
ALTER TABLE `issues` ADD COLUMN `version_name` text;
--> statement-breakpoint
ALTER TABLE `issues` ADD COLUMN `parent_issue_id` text REFERENCES `issues`(`id`);
--> statement-breakpoint
ALTER TABLE `issues` ADD COLUMN `content_revision` integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE `issues` ADD COLUMN `approved_by_subject` text REFERENCES `subjects`(`subject`);
--> statement-breakpoint
ALTER TABLE `issues` ADD COLUMN `approved_at` integer;
--> statement-breakpoint
ALTER TABLE `issues` ADD COLUMN `approved_content_revision` integer;
--> statement-breakpoint
CREATE UNIQUE INDEX `issues_version_name_unique` ON `issues` (`version_name`) WHERE `version_name` IS NOT NULL;
--> statement-breakpoint
CREATE INDEX `issues_parent_idx` ON `issues` (`parent_issue_id`) WHERE `parent_issue_id` IS NOT NULL;
--> statement-breakpoint
-- Existing relations stay read-only references; depends_on orders sibling Issues of one version.
ALTER TABLE `issue_relations` ADD COLUMN `kind` text NOT NULL DEFAULT 'reference';
--> statement-breakpoint
CREATE TRIGGER `issue_relations_kind_valid_insert` BEFORE INSERT ON `issue_relations`
WHEN NEW.kind NOT IN ('reference', 'depends_on')
BEGIN SELECT RAISE(ABORT, 'invalid_issue_relation_kind'); END;
--> statement-breakpoint
CREATE TRIGGER `issue_relations_kind_valid_update` BEFORE UPDATE OF `kind` ON `issue_relations`
WHEN NEW.kind NOT IN ('reference', 'depends_on')
BEGIN SELECT RAISE(ABORT, 'invalid_issue_relation_kind'); END;
--> statement-breakpoint
CREATE TRIGGER `issues_content_revision` AFTER UPDATE OF `title`, `description` ON `issues`
WHEN OLD.title IS NOT NEW.title OR OLD.description IS NOT NEW.description
BEGIN UPDATE `issues` SET `content_revision` = `content_revision` + 1 WHERE `id` = NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER `issue_attachment_added_content_revision` AFTER INSERT ON `issue_attachments`
BEGIN UPDATE `issues` SET `content_revision` = `content_revision` + 1 WHERE `id` = NEW.issue_id; END;
--> statement-breakpoint
CREATE TRIGGER `issue_attachment_removed_content_revision` AFTER DELETE ON `issue_attachments`
BEGIN UPDATE `issues` SET `content_revision` = `content_revision` + 1 WHERE `id` = OLD.issue_id; END;
--> statement-breakpoint
CREATE TRIGGER `issues_version_parent_insert` BEFORE INSERT ON `issues`
WHEN NEW.parent_issue_id IS NOT NULL AND (NEW.version_name IS NOT NULL OR NOT EXISTS (
  SELECT 1 FROM `issues` AS `parent` WHERE `parent`.`id` = NEW.parent_issue_id AND `parent`.`version_name` IS NOT NULL AND `parent`.`resolved_at` IS NULL))
BEGIN SELECT RAISE(ABORT, 'version_parent_unavailable'); END;
--> statement-breakpoint
CREATE TRIGGER `issues_version_membership_immutable` BEFORE UPDATE OF `version_name`, `parent_issue_id` ON `issues`
WHEN OLD.version_name IS NOT NEW.version_name OR OLD.parent_issue_id IS NOT NEW.parent_issue_id
BEGIN SELECT RAISE(ABORT, 'version_membership_immutable'); END;
--> statement-breakpoint
CREATE TRIGGER `issues_version_resolve` BEFORE UPDATE OF `resolved_at` ON `issues`
WHEN NEW.resolved_at IS NOT NULL AND OLD.resolved_at IS NULL AND NEW.version_name IS NOT NULL
  AND EXISTS (SELECT 1 FROM `issues` AS `child` WHERE `child`.`parent_issue_id` = NEW.id AND `child`.`resolved_at` IS NULL)
BEGIN SELECT RAISE(ABORT, 'version_has_unresolved_children'); END;
--> statement-breakpoint
CREATE TRIGGER `issues_version_child_reopen` BEFORE UPDATE OF `resolved_at` ON `issues`
WHEN NEW.resolved_at IS NULL AND OLD.resolved_at IS NOT NULL AND NEW.parent_issue_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM `issues` AS `parent` WHERE `parent`.`id` = NEW.parent_issue_id AND `parent`.`resolved_at` IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'version_parent_resolved'); END;
