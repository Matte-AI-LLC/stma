ALTER TABLE "handoffs" ADD COLUMN "reproducibility_policy" jsonb;--> statement-breakpoint
ALTER TABLE "handoffs" ADD COLUMN "reproducibility_result" jsonb;--> statement-breakpoint
ALTER TABLE "run_checkpoints" ADD COLUMN "reproducibility" jsonb;