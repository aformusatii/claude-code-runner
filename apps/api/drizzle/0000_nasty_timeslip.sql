CREATE TABLE `session_events` (
	`session_id` text NOT NULL,
	`seq` integer NOT NULL,
	`at` text NOT NULL,
	`type` text NOT NULL,
	`text` text NOT NULL,
	`tool` text,
	`ok` integer,
	PRIMARY KEY(`session_id`, `seq`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `session_events_session_seq_idx` ON `session_events` (`session_id`,`seq`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`project` text NOT NULL,
	`cwd` text NOT NULL,
	`title` text NOT NULL,
	`status` text NOT NULL,
	`source_kind` text NOT NULL,
	`source_client` text,
	`permission_mode` text NOT NULL,
	`model` text,
	`max_turns` integer,
	`max_budget_usd` real,
	`claude_session_id` text,
	`last_text` text,
	`last_result_ok` integer,
	`last_result_text` text,
	`last_result_at` text,
	`cost_usd` real DEFAULT 0 NOT NULL,
	`error` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "sessions_status_check" CHECK("sessions"."status" IN ('running', 'waiting', 'idle', 'stopped', 'failed')),
	CONSTRAINT "sessions_source_kind_check" CHECK("sessions"."source_kind" IN ('web', 'api', 'mcp')),
	CONSTRAINT "sessions_permission_mode_check" CHECK("sessions"."permission_mode" IN ('default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions')),
	CONSTRAINT "sessions_cost_check" CHECK("sessions"."cost_usd" >= 0)
);
--> statement-breakpoint
CREATE INDEX `sessions_updated_at_idx` ON `sessions` (`updated_at`);