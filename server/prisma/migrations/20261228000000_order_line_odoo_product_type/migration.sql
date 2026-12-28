-- Odoo's product type for the line (storable | consumable | service), shown on
-- Information > Item. Informational only: item types and scheduling do not use it.
ALTER TABLE "order_products" ADD COLUMN "odoo_product_type" VARCHAR(20);
