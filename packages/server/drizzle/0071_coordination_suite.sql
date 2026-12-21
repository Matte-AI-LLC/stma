CREATE TABLE "project_event_heads" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"position" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inbox_callbacks" (
	"digest" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inbox_intents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"pairing_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"ref" uuid NOT NULL,
	"snapshot" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inbox_pairings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"actor" text NOT NULL,
	"code_hash" text,
	"user_id" uuid,
	"session_proof" text,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "inbox_pairings_code_hash_unique" UNIQUE("code_hash")
);
--> statement-breakpoint
CREATE TABLE "linear_hooks" (
	"connection_id" uuid PRIMARY KEY NOT NULL,
	"secret" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"position" bigint NOT NULL,
	"name" text NOT NULL,
	"subject" uuid NOT NULL,
	"user_id" uuid,
	"installation_id" uuid,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "provider_posts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"work_id" uuid NOT NULL,
	"actor_id" uuid,
	"connection_id" uuid,
	"provider" text NOT NULL,
	"target" text NOT NULL,
	"digest" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "run_telemetry" (
	"run_id" uuid NOT NULL,
	"digest" text NOT NULL,
	"kind" text NOT NULL,
	"tool" text,
	"outcome" text,
	"duration_ms" integer,
	"reported_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_telemetry_run_id_digest_pk" PRIMARY KEY("run_id","digest")
);
--> statement-breakpoint
CREATE TABLE "work_peer_reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"work_id" uuid NOT NULL,
	"delivery_id" uuid NOT NULL,
	"spec_revision" integer NOT NULL,
	"commit_sha" text NOT NULL,
	"repository" text NOT NULL,
	"reviewer_id" uuid,
	"reviewer_user_id" uuid,
	"reviewer_client" text NOT NULL,
	"requested_by" uuid,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"outcome" text,
	"findings" jsonb,
	"reported_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "agent_installations" ADD COLUMN "run_generation" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "generation" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "handed_off_at" timestamp with time zone;--> statement-breakpoint
UPDATE "agent_runs" AS r SET "handed_off_at" = events.transferred_at
FROM (
  SELECT "run_id", min("created_at") AS transferred_at
  FROM "agent_events" WHERE "type" = 'work_handed_off' GROUP BY "run_id"
) AS events WHERE events.run_id = r.id;
--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "waiting_for_ground" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "usage_input" bigint;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "cache_read" bigint;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "loop_alert" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "loop_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "execution_jobs" ADD COLUMN "max_cost_cents" integer;--> statement-breakpoint
ALTER TABLE "execution_targets" ADD COLUMN "max_cost_cents" integer;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "inbox_reply_to" uuid;--> statement-breakpoint
ALTER TABLE "work_claims" ADD COLUMN "operation" text;--> statement-breakpoint
ALTER TABLE "project_event_heads" ADD CONSTRAINT "project_event_heads_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_intents" ADD CONSTRAINT "inbox_intents_pairing_id_inbox_pairings_id_fk" FOREIGN KEY ("pairing_id") REFERENCES "public"."inbox_pairings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_pairings" ADD CONSTRAINT "inbox_pairings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "linear_hooks" ADD CONSTRAINT "linear_hooks_connection_id_team_integrations_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."team_integrations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_events" ADD CONSTRAINT "project_events_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_events" ADD CONSTRAINT "project_events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_events" ADD CONSTRAINT "project_events_installation_id_agent_installations_id_fk" FOREIGN KEY ("installation_id") REFERENCES "public"."agent_installations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_posts" ADD CONSTRAINT "provider_posts_work_id_work_items_id_fk" FOREIGN KEY ("work_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_posts" ADD CONSTRAINT "provider_posts_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_posts" ADD CONSTRAINT "provider_posts_connection_id_team_integrations_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."team_integrations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_telemetry" ADD CONSTRAINT "run_telemetry_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_peer_reviews" ADD CONSTRAINT "work_peer_reviews_work_id_work_items_id_fk" FOREIGN KEY ("work_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_peer_reviews" ADD CONSTRAINT "work_peer_reviews_delivery_id_work_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."work_deliveries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_peer_reviews" ADD CONSTRAINT "work_peer_reviews_reviewer_id_agent_installations_id_fk" FOREIGN KEY ("reviewer_id") REFERENCES "public"."agent_installations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_peer_reviews" ADD CONSTRAINT "work_peer_reviews_reviewer_user_id_users_id_fk" FOREIGN KEY ("reviewer_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_peer_reviews" ADD CONSTRAINT "work_peer_reviews_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "inbox_callback_expiry" ON "inbox_callbacks" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "inbox_intent_expiry" ON "inbox_intents" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "inbox_pending" ON "inbox_intents" USING btree ("pairing_id","kind","ref");--> statement-breakpoint
CREATE UNIQUE INDEX "inbox_paired_actor" ON "inbox_pairings" USING btree ("provider","actor");--> statement-breakpoint
CREATE INDEX "inbox_expiry" ON "inbox_pairings" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "project_event_order" ON "project_events" USING btree ("project_id","position");--> statement-breakpoint
CREATE INDEX "project_event_age" ON "project_events" USING btree ("at");--> statement-breakpoint
CREATE UNIQUE INDEX "single_provider_post" ON "provider_posts" USING btree ("work_id","provider","target","digest");--> statement-breakpoint
CREATE INDEX "run_telemetry_retention" ON "run_telemetry" USING btree ("recorded_at");--> statement-breakpoint
CREATE UNIQUE INDEX "peer_review_once" ON "work_peer_reviews" USING btree ("delivery_id","commit_sha","reviewer_id");--> statement-breakpoint
CREATE INDEX "peer_review_pending" ON "work_peer_reviews" USING btree ("reviewer_id","requested_at") WHERE reported_at is null;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_inbox_reply_to_messages_id_fk" FOREIGN KEY ("inbox_reply_to") REFERENCES "public"."messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "inbox_question_answer" ON "messages" USING btree ("inbox_reply_to") WHERE inbox_reply_to is not null;