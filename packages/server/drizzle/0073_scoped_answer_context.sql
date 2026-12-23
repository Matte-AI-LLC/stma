ALTER TABLE "response_attempts" ADD COLUMN "with_context" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "response_policies" ADD COLUMN "work_context" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "response_policies" ADD COLUMN "knowledge_context" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "response_policies" ADD CONSTRAINT "response_context_questions" CHECK ("response_policies"."questions" or not ("response_policies"."work_context" or "response_policies"."knowledge_context"));