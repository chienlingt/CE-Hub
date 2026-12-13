-- A product can override its item type's installer flag. null = follow the type.
ALTER TABLE "item_point_rates" ADD COLUMN "requires_installer" BOOLEAN;
