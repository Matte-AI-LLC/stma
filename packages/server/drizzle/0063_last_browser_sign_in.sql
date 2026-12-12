ALTER TABLE "users" ADD COLUMN "last_signed_in_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "activity_user_created" ON "activity" USING btree ("user_id","created_at");
