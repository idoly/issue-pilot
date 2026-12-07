-- Personal MCP connections: an MCP row now belongs to a deployment (service tools), to a user (tools in the Issues
-- that user owns as credential owner) or to neither (application-only, such as the DingTalk import). Names are unique
-- per owner; deployment and application rows keep sharing one namespace.
ALTER TABLE `mcp_services` ADD COLUMN `owner_subject` text REFERENCES `subjects`(`subject`) ON DELETE CASCADE;
--> statement-breakpoint
DROP INDEX `mcp_service_name_unique`;
--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_service_name_unique` ON `mcp_services` (ifnull(`owner_subject`, ''), `name`);
--> statement-breakpoint
CREATE INDEX `mcp_services_owner_idx` ON `mcp_services` (`owner_subject`) WHERE `owner_subject` IS NOT NULL;
--> statement-breakpoint
-- Dgate becomes an ordinary personal MCP connection. Each complete personal group moves to an enabled row named
-- "dgate"; the application still restricts any connection to an official Dgate host to its read-only tools.
INSERT INTO `mcp_services` (`id`, `owner_subject`, `name`, `url`, `transport`, `authorization`, `enabled`, `created_at`, `updated_at`)
SELECT
  lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-'
    || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))),
  `subject`, 'dgate', `dgate_endpoint`, 'streamable_http', 'Bearer ' || `dgate_token`, 1, unixepoch(), unixepoch()
FROM `user_credentials`
WHERE `dgate_endpoint` <> '' AND `dgate_token` <> '';
--> statement-breakpoint
ALTER TABLE `user_credentials` DROP COLUMN `dgate_endpoint`;
--> statement-breakpoint
ALTER TABLE `user_credentials` DROP COLUMN `dgate_token`;
--> statement-breakpoint
-- The global Dgate switch is retired: a user's own connection is the opt-in.
ALTER TABLE `application_settings` DROP COLUMN `dgate_enabled`;
--> statement-breakpoint
-- Write-only columns: session bindings are read only through session_file, and no code reads or writes the
-- attachment working file name (attachment originals are the only stored form).
ALTER TABLE `issue_pilot_sessions` DROP COLUMN `workspace_path`;
--> statement-breakpoint
ALTER TABLE `issue_attachments` DROP COLUMN `working_file_name`;
