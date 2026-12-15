CREATE TABLE "storage_leader" (
	"id" smallint PRIMARY KEY NOT NULL,
	"holder_node_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"epoch" bigint NOT NULL,
	"draining" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "storage_leader_single_row" CHECK ("storage_leader"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "storage_node" (
	"id" text PRIMARY KEY NOT NULL,
	"internal_url" text NOT NULL,
	"heartbeat_at" timestamp with time zone NOT NULL,
	"missing_blobs" integer DEFAULT 0 NOT NULL,
	"oldest_missing_at" timestamp with time zone,
	"last_reconcile_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
