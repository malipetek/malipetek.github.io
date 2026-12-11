-- Merging tickets: small requests on one project become one ticket that runs
-- once. A merged ticket is closed and points at the ticket that carries it on.
ALTER TABLE tickets ADD COLUMN merged_into INTEGER;
