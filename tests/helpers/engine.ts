/** Test access to the engine's per-Issue records; production code reaches them only through AgentEngine. */
interface AgentRecord {
  key?: string;
  session?: unknown;
  checkoutLease?: unknown;
  personalGit?: unknown;
  personalIdentity: boolean;
  reserved: boolean;
}

interface EngineInternals {
  agents: Map<string, AgentRecord>;
  agent(issueId: string): AgentRecord;
}

const internals = (engine: unknown) => engine as EngineInternals;

/** The Issue's record, created when absent (as the engine does when work starts). */
export function agentRecord(engine: unknown, issueId: string): AgentRecord {
  return internals(engine).agent(issueId);
}

/** The Issue's record if the engine currently holds one. */
export function peekAgent(engine: unknown, issueId: string): AgentRecord | undefined {
  return internals(engine).agents.get(issueId);
}

export function reservedIssueCount(engine: unknown): number {
  return [...internals(engine).agents.values()].filter((agent) => agent.reserved).length;
}
