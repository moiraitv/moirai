ALTER TABLE schedule_templates ADD COLUMN intro_credit_skipping TEXT;
--> statement-breakpoint
ALTER TABLE schedule_slots ADD COLUMN intro_credit_skipping TEXT;
--> statement-breakpoint
UPDATE schedule_slots
SET intro_credit_skipping = json_patch(
	CASE WHEN skip_intro = 1 THEN '{"intro":"skip"}' ELSE '{}' END,
	CASE WHEN skip_credits = 1 THEN '{"credits":"skip"}' ELSE '{}' END
)
WHERE skip_intro = 1 OR skip_credits = 1;
