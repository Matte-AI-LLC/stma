CREATE TABLE "account_test_labels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"actor_id" uuid,
	"category" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"superseded_at" timestamp with time zone,
	CONSTRAINT "account_test_category" CHECK ("account_test_labels"."category" in ('qa', 'demo', 'automation', 'none'))
);
--> statement-breakpoint
CREATE TABLE "user_countries" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"country_code" text NOT NULL,
	CONSTRAINT "user_country_alpha2" CHECK ("user_countries"."country_code" ~ '^[A-Z]{2}$')
);
--> statement-breakpoint
ALTER TABLE "account_test_labels" ADD CONSTRAINT "account_test_labels_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_test_labels" ADD CONSTRAINT "account_test_labels_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_countries" ADD CONSTRAINT "user_countries_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "current_account_test_label" ON "account_test_labels" USING btree ("user_id") WHERE "account_test_labels"."superseded_at" is null;--> statement-breakpoint
CREATE INDEX "account_test_history" ON "account_test_labels" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "account_test_actor" ON "account_test_labels" USING btree ("actor_id");--> statement-breakpoint
CREATE INDEX "user_country_code" ON "user_countries" USING btree ("country_code");