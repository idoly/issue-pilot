ALTER TABLE `user_credentials` ADD COLUMN `ticketops` text;
--> statement-breakpoint
CREATE TABLE `issue_imports` (
  `provider` text NOT NULL,
  `namespace` text NOT NULL,
  `collection` text NOT NULL,
  `record_id` text NOT NULL,
  `issue_id` text NOT NULL REFERENCES `issues`(`id`) ON DELETE CASCADE,
  `source_url` text NOT NULL,
  `imported_by` text NOT NULL REFERENCES `subjects`(`subject`),
  `created_at` integer NOT NULL,
  PRIMARY KEY (`provider`, `namespace`, `collection`, `record_id`)
);
--> statement-breakpoint
INSERT INTO `issue_imports` (provider, namespace, collection, record_id, issue_id, source_url, imported_by, created_at)
SELECT 'dingtalk', base_id, table_id, record_id, issue_id, source_url, imported_by, created_at FROM `dingtalk_issue_imports`;
--> statement-breakpoint
DROP TABLE `dingtalk_issue_imports`;
--> statement-breakpoint
CREATE INDEX `issue_imports_issue_idx` ON `issue_imports` (`issue_id`);
