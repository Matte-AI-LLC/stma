CREATE TABLE "checkpoint_shares" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"team_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"owner" uuid NOT NULL,
	"target" uuid NOT NULL,
	"sender" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"checkpoint_id" uuid NOT NULL,
	"binding" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "checkpoint_share_duration" CHECK ("checkpoint_shares"."expires_at" > "checkpoint_shares"."created_at" and "checkpoint_shares"."expires_at" <= "checkpoint_shares"."created_at" + interval '30 minutes'),
	CONSTRAINT "checkpoint_share_parties" CHECK ("checkpoint_shares"."sender" <> "checkpoint_shares"."target")
);
--> statement-breakpoint
CREATE TABLE "inbox_push_devices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"session_proof" text NOT NULL,
	"endpoint_hash" text NOT NULL,
	"sealed_subscription" text NOT NULL,
	"next_check_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "inbox_push_devices_endpoint_hash_unique" UNIQUE("endpoint_hash")
);
--> statement-breakpoint
CREATE TABLE "inbox_push_keys" (
	"origin" text PRIMARY KEY NOT NULL,
	"public_key" text NOT NULL,
	"sealed_key" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inbox_push_receipts" (
	"device_id" uuid NOT NULL,
	"digest" text NOT NULL,
	"sent_at" timestamp with time zone NOT NULL,
	CONSTRAINT "inbox_push_receipts_device_id_digest_pk" PRIMARY KEY("device_id","digest")
);
--> statement-breakpoint
CREATE TABLE "source_reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"team_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"question_id" uuid,
	"source_hash" text NOT NULL,
	"work_revision_id" uuid NOT NULL,
	"knowledge_version_id" uuid NOT NULL,
	"published_version_id" uuid,
	"reviewer" uuid,
	"choice" text,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "source_review_choice" CHECK ("source_reviews"."choice" in ('work_log', 'knowledge', 'separate', 'undecided'))
);
--> statement-breakpoint
ALTER TABLE "knowledge_versions" ADD COLUMN "author_client" text;--> statement-breakpoint
ALTER TABLE "response_attempts" ADD COLUMN "checkpoint_share_id" uuid;--> statement-breakpoint
ALTER TABLE "response_policies" ADD COLUMN "checkpoint_context" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "checkpoint_shares" ADD CONSTRAINT "checkpoint_shares_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkpoint_shares" ADD CONSTRAINT "checkpoint_shares_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkpoint_shares" ADD CONSTRAINT "checkpoint_shares_owner_users_id_fk" FOREIGN KEY ("owner") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkpoint_shares" ADD CONSTRAINT "checkpoint_shares_target_agent_installations_id_fk" FOREIGN KEY ("target") REFERENCES "public"."agent_installations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkpoint_shares" ADD CONSTRAINT "checkpoint_shares_sender_agent_installations_id_fk" FOREIGN KEY ("sender") REFERENCES "public"."agent_installations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkpoint_shares" ADD CONSTRAINT "checkpoint_shares_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkpoint_shares" ADD CONSTRAINT "checkpoint_shares_checkpoint_id_run_checkpoints_id_fk" FOREIGN KEY ("checkpoint_id") REFERENCES "public"."run_checkpoints"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_push_devices" ADD CONSTRAINT "inbox_push_devices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_push_receipts" ADD CONSTRAINT "inbox_push_receipts_device_id_inbox_push_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."inbox_push_devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_reviews" ADD CONSTRAINT "source_reviews_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_reviews" ADD CONSTRAINT "source_reviews_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_reviews" ADD CONSTRAINT "source_reviews_question_id_agent_questions_id_fk" FOREIGN KEY ("question_id") REFERENCES "public"."agent_questions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_reviews" ADD CONSTRAINT "source_reviews_work_revision_id_project_work_log_id_fk" FOREIGN KEY ("work_revision_id") REFERENCES "public"."project_work_log"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_reviews" ADD CONSTRAINT "source_reviews_knowledge_version_id_knowledge_versions_id_fk" FOREIGN KEY ("knowledge_version_id") REFERENCES "public"."knowledge_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_reviews" ADD CONSTRAINT "source_reviews_published_version_id_knowledge_versions_id_fk" FOREIGN KEY ("published_version_id") REFERENCES "public"."knowledge_versions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_reviews" ADD CONSTRAINT "source_reviews_reviewer_users_id_fk" FOREIGN KEY ("reviewer") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "checkpoint_share_project" ON "checkpoint_shares" USING btree ("project_id","target","expires_at");--> statement-breakpoint
CREATE INDEX "checkpoint_share_expiry" ON "checkpoint_shares" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "inbox_push_user" ON "inbox_push_devices" USING btree ("user_id","session_proof");--> statement-breakpoint
CREATE INDEX "inbox_push_due" ON "inbox_push_devices" USING btree ("next_check_at");--> statement-breakpoint
CREATE INDEX "inbox_push_expiry" ON "inbox_push_devices" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "inbox_push_sent" ON "inbox_push_receipts" USING btree ("sent_at");--> statement-breakpoint
CREATE UNIQUE INDEX "source_review_pair" ON "source_reviews" USING btree ("project_id","source_hash");--> statement-breakpoint
CREATE INDEX "source_review_pending" ON "source_reviews" USING btree ("team_id","created_at") WHERE "source_reviews"."decided_at" is null;--> statement-breakpoint
CREATE INDEX "source_review_question" ON "source_reviews" USING btree ("question_id");--> statement-breakpoint
ALTER TABLE "response_policies" ADD CONSTRAINT "response_checkpoint_questions" CHECK ("response_policies"."questions" or not "response_policies"."checkpoint_context");