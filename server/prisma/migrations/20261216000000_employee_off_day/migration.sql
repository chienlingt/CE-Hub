-- Weekly off day moves from the lorry to each staff member, so a driver and
-- an assistant can have different days off.
ALTER TABLE "employees" ADD COLUMN "off_day" VARCHAR(255);

-- Carry each lorry's off day over to its driver and assistant. trucks.off_day
-- is kept (no longer read) so an older build on the same database keeps working.
UPDATE "employees" e
SET "off_day" = btrim(t."off_day")
FROM "trucks" t
WHERE (t."driver_id" = e."id" OR t."assistant_id" = e."id")
  AND t."off_day" IS NOT NULL
  AND btrim(t."off_day") <> ''
  AND e."off_day" IS NULL;
