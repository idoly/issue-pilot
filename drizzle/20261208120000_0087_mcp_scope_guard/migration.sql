-- An MCP row belongs to a deployment (service tools), to a user (personal tools) or to neither (application-only),
-- never to both; and only an application row may launch a host process (stdio). The routes already refuse both, so
-- existing rows are left as they are; these triggers hold every later writer to the same scope rule.
CREATE TRIGGER `mcp_services_scope_insert` BEFORE INSERT ON `mcp_services`
WHEN (NEW.deployment_id IS NOT NULL AND NEW.owner_subject IS NOT NULL)
  OR (NEW.transport = 'stdio' AND (NEW.deployment_id IS NOT NULL OR NEW.owner_subject IS NOT NULL))
BEGIN SELECT RAISE(ABORT, 'mcp_scope_invalid'); END;
--> statement-breakpoint
CREATE TRIGGER `mcp_services_scope_update` BEFORE UPDATE OF `deployment_id`, `owner_subject`, `transport` ON `mcp_services`
WHEN (NEW.deployment_id IS NOT NULL AND NEW.owner_subject IS NOT NULL)
  OR (NEW.transport = 'stdio' AND (NEW.deployment_id IS NOT NULL OR NEW.owner_subject IS NOT NULL))
BEGIN SELECT RAISE(ABORT, 'mcp_scope_invalid'); END;
