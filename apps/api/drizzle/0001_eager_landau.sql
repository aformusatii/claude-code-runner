ALTER TABLE `sessions` RENAME COLUMN "claude_session_id" TO "harness_session_id";--> statement-breakpoint
CREATE TABLE `settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `sessions` ADD `harness` text DEFAULT 'claude' NOT NULL;