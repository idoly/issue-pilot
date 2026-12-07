-- Alibaba Cloud Agent Data Gateway (Dgate): one personal group per user (regional endpoint and access token,
-- both or neither) and one global switch that is off until an administrator enables it. Existing users get
-- no Dgate group and the switch starts off, so no Agent round sees Dgate tools after this migration.
ALTER TABLE `user_credentials` ADD COLUMN `dgate_endpoint` text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE `user_credentials` ADD COLUMN `dgate_token` text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE `application_settings` ADD COLUMN `dgate_enabled` integer NOT NULL DEFAULT false;
