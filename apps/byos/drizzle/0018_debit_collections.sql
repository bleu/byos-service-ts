-- Keep historical operations unknown rather than assuming they were fully collected.
ALTER TABLE "debit_operations" ADD COLUMN "collected_amount" text;
--> statement-breakpoint
ALTER TABLE "debit_operations" ADD COLUMN "shortfall" text;
