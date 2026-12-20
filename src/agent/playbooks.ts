import type { IssueWorkMode } from "../domain/contracts.ts";

// These are goals, not an execution script. Tool owners enforce access at use time.
const analysis =
  "Investigation: keep code and data read-only. Distinguish code behavior from what actually happened. Give the evidence, affected scope and next useful check; describe a fix if asked.";
const methods: Record<IssueWorkMode, string> = {
  production_analysis: analysis,
  test_analysis: analysis,
  development_fix: "Defect fix: trace the reported symptom to its cause. Reproduce it if possible; distinguish mitigation from a fix. Check affected callers and verify the result.",
  development_feature:
    "Feature development: establish the expected behavior and acceptance cases. Extend existing patterns; account for permissions, existing data, failure and cancellation where relevant.",
};

export function workModePlaybook(mode: IssueWorkMode | undefined): string {
  return mode ? methods[mode] : "No matching work mode. Investigate only; do not modify code or data.";
}
