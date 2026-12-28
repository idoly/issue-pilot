export interface DingtalkTable {
  baseId: string;
  tableId: string;
  recordId: string;
  url: string;
}
export interface DingtalkField {
  id: string;
  name: string;
  type: string;
}
export const DINGTALK_COLUMNS = ["title", "description", "number", "attachments", "reporterNote"] as const;
export type DingtalkColumns = Record<"title" | "description" | "number", string> & Partial<Record<"attachments" | "reporterNote", string>>;
export interface DingtalkRecord {
  recordId: string;
  cells: Record<string, unknown>;
}
export interface DingtalkIssueRecord {
  recordId: string;
  title: string;
  description: string;
  number: string;
  attachments?: Array<{ id: string; fileName: string; size: number }>;
  creatable: boolean;
  reason?: string;
}
