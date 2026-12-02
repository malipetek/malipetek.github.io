-- Software Factory v3 Wave 2A hardening: shared-catalog uniqueness, event
-- drain indexing, and operational metadata for per-node tokens.
--
-- SQLite UNIQUE(tenant_id, slug) treats NULL tenant ids as distinct, so shared
-- catalog connectors need this partial unique index.
CREATE UNIQUE INDEX IF NOT EXISTS connectors_shared_slug ON connectors(slug) WHERE tenant_id IS NULL;

-- Global pending-event drain filters first by status and then reads oldest first.
CREATE INDEX IF NOT EXISTS events_status_created ON events(status, created_at);

-- Node tokens are operational credentials: tenant and label metadata let the
-- super-admin control plane list and audit them without ever storing plaintext.
ALTER TABLE node_tokens ADD COLUMN tenant_id TEXT;
ALTER TABLE node_tokens ADD COLUMN label TEXT;
CREATE INDEX IF NOT EXISTS node_tokens_tenant_node ON node_tokens(tenant_id, node_id);
