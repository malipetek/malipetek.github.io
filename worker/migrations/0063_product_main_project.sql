-- Product hierarchy: Product -> Projects -> Apps. Every product has one main
-- project (the website, mobile app or research topic); the rest are helper
-- apps and dashboards. Existing products backfill to their oldest project,
-- with the id breaking an exact created_at tie. Additive only.

ALTER TABLE products ADD COLUMN main_project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;

UPDATE products
SET main_project_id = (
  SELECT p.id
    FROM projects p
   WHERE p.product_id = products.id
   ORDER BY p.created_at ASC, p.id ASC
   LIMIT 1
)
WHERE EXISTS (SELECT 1 FROM projects p WHERE p.product_id = products.id);

CREATE INDEX IF NOT EXISTS projects_product_created ON projects(product_id, created_at, id);
