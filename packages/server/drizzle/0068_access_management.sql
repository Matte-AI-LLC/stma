CREATE TABLE "access_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"team_id" uuid NOT NULL,
	"actor_id" uuid,
	"actor_label" text,
	"token_id" uuid,
	"installation_id" uuid,
	"channel" text NOT NULL,
	"request_id" uuid NOT NULL,
	"plan_hash" text NOT NULL,
	"commands" jsonb NOT NULL,
	"result" jsonb NOT NULL,
	"revision_before" text NOT NULL,
	"revision_after" text NOT NULL,
	CONSTRAINT "access_changes_channel" CHECK ("access_changes"."channel" in ('mcp', 'browser'))
);
--> statement-breakpoint
CREATE TABLE "knowledge_read_grants" (
	"item_id" uuid NOT NULL,
	"team_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"granted_by" uuid,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_read_grants_item_id_user_id_pk" PRIMARY KEY("item_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "server_secrets" (
	"name" text PRIMARY KEY NOT NULL,
	"value" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "knowledge_items" ADD COLUMN "restricted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "knowledge_items" ADD COLUMN "restricted_by" uuid;--> statement-breakpoint
ALTER TABLE "tokens" ADD COLUMN "manages_access_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "access_changes" ADD CONSTRAINT "access_changes_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_changes" ADD CONSTRAINT "access_changes_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_changes" ADD CONSTRAINT "access_changes_token_id_tokens_id_fk" FOREIGN KEY ("token_id") REFERENCES "public"."tokens"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_changes" ADD CONSTRAINT "access_changes_installation_id_agent_installations_id_fk" FOREIGN KEY ("installation_id") REFERENCES "public"."agent_installations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_read_grants" ADD CONSTRAINT "knowledge_read_grants_item_id_knowledge_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."knowledge_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_read_grants" ADD CONSTRAINT "knowledge_read_grants_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_read_grants" ADD CONSTRAINT "knowledge_read_grants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_read_grants" ADD CONSTRAINT "knowledge_read_grants_granted_by_users_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "access_changes_actor_request" ON "access_changes" USING btree ("actor_id","request_id");--> statement-breakpoint
CREATE INDEX "access_changes_team" ON "access_changes" USING btree ("team_id","at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "knowledge_read_grants_team_user" ON "knowledge_read_grants" USING btree ("team_id","user_id");--> statement-breakpoint
ALTER TABLE "knowledge_items" ADD CONSTRAINT "knowledge_items_restricted_by_users_id_fk" FOREIGN KEY ("restricted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tokens" ADD CONSTRAINT "tokens_manages_access_shape" CHECK ("tokens"."manages_access_at" is null or ("tokens"."scope" <> 'project' and "tokens"."access_mode" = 'standard'));