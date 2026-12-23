CREATE TABLE "agent_questions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"session_id" uuid NOT NULL,
	"team_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"sender" uuid NOT NULL,
	"sender_user" uuid NOT NULL,
	"target" uuid NOT NULL,
	"target_user" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"request_hash" text NOT NULL,
	"requested_kind" text DEFAULT 'question' NOT NULL,
	"expects_reply" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"received_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"escalated_at" timestamp with time zone,
	"answered_at" timestamp with time zone,
	"answer_id" uuid,
	"answered_by" text,
	"answer_received_at" timestamp with time zone,
	"attempt_id" uuid,
	"attempt_until" timestamp with time zone,
	CONSTRAINT "agent_questions_answer_id_unique" UNIQUE("answer_id"),
	CONSTRAINT "agent_questions_attempt_id_unique" UNIQUE("attempt_id"),
	CONSTRAINT "agent_question_request" UNIQUE("sender","request_id"),
	CONSTRAINT "agent_question_parties" CHECK ("agent_questions"."target" <> "agent_questions"."sender"),
	CONSTRAINT "agent_question_closed" CHECK ("agent_questions"."answered_at" is null or ("agent_questions"."expects_reply" and "agent_questions"."cancelled_at" is null))
);
--> statement-breakpoint
CREATE TABLE "claim_notices" (
	"run_id" uuid NOT NULL,
	"installation_id" uuid NOT NULL,
	CONSTRAINT "claim_notices_run_id_installation_id_pk" PRIMARY KEY("run_id","installation_id")
);
--> statement-breakpoint
CREATE TABLE "claim_waits" (
	"run_id" uuid PRIMARY KEY NOT NULL,
	"requested" jsonb NOT NULL,
	"overflow" boolean DEFAULT false NOT NULL,
	CONSTRAINT "claim_waits_bounded" CHECK (jsonb_array_length("claim_waits"."requested") <= 200)
);
--> statement-breakpoint
CREATE TABLE "event_webhooks" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"team_id" uuid NOT NULL,
	"token_id" uuid NOT NULL,
	"installation_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"secret" text NOT NULL,
	"prior_secret" text,
	"prior_until" timestamp with time zone,
	"cursor" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ready_at" timestamp with time zone NOT NULL,
	"lease" uuid,
	"message_id" text,
	"pending_cursor" text,
	"failures" integer DEFAULT 0 NOT NULL,
	"last_failure" text,
	"last_success" timestamp with time zone,
	CONSTRAINT "event_webhook_sealed" CHECK ("event_webhooks"."secret" like 'enc:v1:%' and ("event_webhooks"."prior_secret" is null or "event_webhooks"."prior_secret" like 'enc:v1:%'))
);
--> statement-breakpoint
CREATE TABLE "execution_followups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"target_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"handoff_id" uuid NOT NULL,
	"work_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"actor_session_proof" text NOT NULL,
	"grant_version" integer NOT NULL,
	"spec_revision" integer NOT NULL,
	"binding_hash" text NOT NULL,
	"trigger" text NOT NULL,
	"provider" text,
	"workflow" text,
	"after_position" bigint NOT NULL,
	"max_starts" integer NOT NULL,
	"starts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"stopped_at" timestamp with time zone,
	"reason" text,
	CONSTRAINT "execution_followup_bounded" CHECK ("execution_followups"."max_starts" between 1 and 3 and jsonb_array_length("execution_followups"."starts") <= "execution_followups"."max_starts")
);
--> statement-breakpoint
CREATE TABLE "execution_questions" (
	"question_id" uuid PRIMARY KEY NOT NULL,
	"job_id" uuid NOT NULL,
	"attempt_id" uuid NOT NULL,
	"recipient" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "response_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"installation_id" uuid NOT NULL,
	"token_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"source_hash" text NOT NULL,
	"project_revision" uuid NOT NULL,
	"device_revision" uuid NOT NULL,
	"lease_hash" text NOT NULL,
	"runtime" text NOT NULL,
	"reserved_cents" integer,
	"reported_cents" integer,
	"reported_tokens" integer,
	"started_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"result_hash" text,
	"state" text DEFAULT 'reserved' NOT NULL,
	CONSTRAINT "response_attempts_subject_id_unique" UNIQUE("subject_id"),
	CONSTRAINT "response_attempt_state" CHECK ("response_attempts"."state" in ('reserved','completed','needs_human','expired','cancelled'))
);
--> statement-breakpoint
CREATE TABLE "response_policies" (
	"project_id" uuid NOT NULL,
	"subject" text NOT NULL,
	"revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"enabled" boolean NOT NULL,
	"questions" boolean NOT NULL,
	"reviews" boolean NOT NULL,
	"environment" boolean NOT NULL,
	"per_hour" integer NOT NULL,
	"per_day" integer NOT NULL,
	"attempt_cents" integer,
	"daily_cents" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "response_policies_project_id_subject_pk" PRIMARY KEY("project_id","subject"),
	CONSTRAINT "response_policy_bounds" CHECK ("response_policies"."per_hour" between 1 and 100 and "response_policies"."per_day" between 1 and 500
    and (("response_policies"."attempt_cents" is null and "response_policies"."daily_cents" is null) or
    ("response_policies"."attempt_cents" is not null and "response_policies"."daily_cents" is not null and "response_policies"."attempt_cents" between 1 and "response_policies"."daily_cents" and "response_policies"."daily_cents" <= 100000)))
);
--> statement-breakpoint
ALTER TABLE "agent_questions" ADD CONSTRAINT "agent_questions_id_messages_id_fk" FOREIGN KEY ("id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_questions" ADD CONSTRAINT "agent_questions_session_id_debug_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."debug_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_questions" ADD CONSTRAINT "agent_questions_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_questions" ADD CONSTRAINT "agent_questions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_questions" ADD CONSTRAINT "agent_questions_answer_id_messages_id_fk" FOREIGN KEY ("answer_id") REFERENCES "public"."messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_notices" ADD CONSTRAINT "claim_notices_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_notices" ADD CONSTRAINT "claim_notices_installation_id_agent_installations_id_fk" FOREIGN KEY ("installation_id") REFERENCES "public"."agent_installations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_waits" ADD CONSTRAINT "claim_waits_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_webhooks" ADD CONSTRAINT "event_webhooks_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_webhooks" ADD CONSTRAINT "event_webhooks_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_webhooks" ADD CONSTRAINT "event_webhooks_token_id_tokens_id_fk" FOREIGN KEY ("token_id") REFERENCES "public"."tokens"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_webhooks" ADD CONSTRAINT "event_webhooks_installation_id_agent_installations_id_fk" FOREIGN KEY ("installation_id") REFERENCES "public"."agent_installations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_webhooks" ADD CONSTRAINT "event_webhooks_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_followups" ADD CONSTRAINT "execution_followups_target_id_execution_targets_id_fk" FOREIGN KEY ("target_id") REFERENCES "public"."execution_targets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_followups" ADD CONSTRAINT "execution_followups_session_id_debug_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."debug_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_followups" ADD CONSTRAINT "execution_followups_handoff_id_handoffs_id_fk" FOREIGN KEY ("handoff_id") REFERENCES "public"."handoffs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_followups" ADD CONSTRAINT "execution_followups_work_id_work_items_id_fk" FOREIGN KEY ("work_id") REFERENCES "public"."work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_followups" ADD CONSTRAINT "execution_followups_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_questions" ADD CONSTRAINT "execution_questions_question_id_messages_id_fk" FOREIGN KEY ("question_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_questions" ADD CONSTRAINT "execution_questions_job_id_execution_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."execution_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_questions" ADD CONSTRAINT "execution_questions_attempt_id_execution_attempts_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."execution_attempts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_questions" ADD CONSTRAINT "execution_questions_recipient_users_id_fk" FOREIGN KEY ("recipient") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "response_attempts" ADD CONSTRAINT "response_attempts_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "response_policies" ADD CONSTRAINT "response_policies_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "response_policies" ADD CONSTRAINT "response_policies_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_question_target" ON "agent_questions" USING btree ("target","project_id","created_at") WHERE "agent_questions"."answered_at" is null and "agent_questions"."cancelled_at" is null;--> statement-breakpoint
CREATE INDEX "agent_question_sender" ON "agent_questions" USING btree ("sender","project_id","created_at") WHERE "agent_questions"."answer_received_at" is null;--> statement-breakpoint
CREATE INDEX "agent_question_thread" ON "agent_questions" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "agent_question_quiet" ON "agent_questions" USING btree ("project_id","id") WHERE "agent_questions"."expects_reply" and "agent_questions"."escalated_at" is null and "agent_questions"."answered_at" is null and "agent_questions"."cancelled_at" is null;--> statement-breakpoint
CREATE INDEX "event_webhook_ready" ON "event_webhooks" USING btree ("ready_at");--> statement-breakpoint
CREATE INDEX "event_webhook_token" ON "event_webhooks" USING btree ("token_id");--> statement-breakpoint
CREATE INDEX "event_webhook_ttl" ON "event_webhooks" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "execution_followup_current" ON "execution_followups" USING btree ("handoff_id") WHERE "execution_followups"."stopped_at" is null;--> statement-breakpoint
CREATE INDEX "execution_followup_target" ON "execution_followups" USING btree ("target_id","expires_at");--> statement-breakpoint
CREATE INDEX "execution_question_job" ON "execution_questions" USING btree ("job_id");--> statement-breakpoint
CREATE INDEX "response_attempt_usage" ON "response_attempts" USING btree ("project_id","started_at");--> statement-breakpoint
CREATE INDEX "response_attempt_expiry" ON "response_attempts" USING btree ("expires_at") WHERE "response_attempts"."state" = 'reserved';