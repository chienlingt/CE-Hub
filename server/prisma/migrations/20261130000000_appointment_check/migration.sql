-- B.1 Stage A: result of the booking-time hard checks for the requested
-- date + session ({pass, failed[], date, session, checked_at}). Kept whether
-- the appointment was auto-confirmed or left 'requested' for an admin.
ALTER TABLE "orders" ADD COLUMN "appointment_check" JSONB;
