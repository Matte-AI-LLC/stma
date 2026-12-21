CREATE TABLE "budget_alerts" (
	"project_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"subject_id" uuid NOT NULL,
	"metric" text NOT NULL,
	"revision" uuid NOT NULL,
	"raised_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "budget_alerts_project_id_subject_id_metric_pk" PRIMARY KEY("project_id","subject_id","metric")
);
--> statement-breakpoint
CREATE TABLE "connection_checks" (
	"installation_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"first_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_at" timestamp with time zone DEFAULT now() NOT NULL,
	"check_id" uuid NOT NULL,
	"policy_hash" text NOT NULL,
	CONSTRAINT "connection_checks_installation_id_project_id_pk" PRIMARY KEY("installation_id","project_id")
);
--> statement-breakpoint
CREATE TABLE "improvement_decisions" (
	"project_id" uuid NOT NULL,
	"source_hash" text NOT NULL,
	"decision" text NOT NULL,
	"source_ids" jsonb NOT NULL,
	"actor_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "improvement_decisions_project_id_source_hash_pk" PRIMARY KEY("project_id","source_hash"),
	CONSTRAINT "improvement_decision_type" CHECK ("improvement_decisions"."decision" in ('knowledge', 'policy', 'dismissed'))
);
--> statement-breakpoint
CREATE TABLE "project_budgets" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"run_cents" integer,
	"run_tokens" bigint,
	"agent_cents" integer,
	"agent_tokens" bigint,
	"approve_dispatch" boolean DEFAULT false NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_work_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"log_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"team_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"user_id" uuid,
	"installation_id" uuid,
	"run_id" uuid,
	"decisions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"outputs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"agent" text NOT NULL,
	"username" text NOT NULL,
	"summary" text NOT NULL,
	"category" text NOT NULL,
	"status" text NOT NULL,
	"link" text,
	"request_id" uuid NOT NULL,
	"request_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_work_log_status" CHECK (status in ('in_progress', 'completed'))
);
--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "cost_reported_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "usage_tokens" bigint;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "usage_token_source" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "tokens_reported_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "budget_alerts" ADD CONSTRAINT "budget_alerts_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budget_alerts" ADD CONSTRAINT "budget_alerts_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connection_checks" ADD CONSTRAINT "connection_checks_installation_id_agent_installations_id_fk" FOREIGN KEY ("installation_id") REFERENCES "public"."agent_installations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connection_checks" ADD CONSTRAINT "connection_checks_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "improvement_decisions" ADD CONSTRAINT "improvement_decisions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "improvement_decisions" ADD CONSTRAINT "improvement_decisions_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_budgets" ADD CONSTRAINT "project_budgets_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_budgets" ADD CONSTRAINT "project_budgets_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_work_log" ADD CONSTRAINT "project_work_log_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_work_log" ADD CONSTRAINT "project_work_log_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_work_log" ADD CONSTRAINT "project_work_log_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_work_log" ADD CONSTRAINT "project_work_log_installation_id_agent_installations_id_fk" FOREIGN KEY ("installation_id") REFERENCES "public"."agent_installations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_work_log" ADD CONSTRAINT "project_work_log_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "project_work_log_revision" ON "project_work_log" USING btree ("log_id","revision");--> statement-breakpoint
CREATE UNIQUE INDEX "project_work_log_request" ON "project_work_log" USING btree ("installation_id","request_id");--> statement-breakpoint
CREATE INDEX "project_work_log_run" ON "project_work_log" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "project_work_log_recent" ON "project_work_log" USING btree ("project_id","created_at");