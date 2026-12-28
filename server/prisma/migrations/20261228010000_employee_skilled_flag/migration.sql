-- Staff who can handle large items (e.g. a 100-inch TV). The planner prefers a
-- team whose driver or assistant is skilled for products that need one.
ALTER TABLE "employees" ADD COLUMN "skilled_flag" BOOLEAN NOT NULL DEFAULT false;
