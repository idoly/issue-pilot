import { issuePilotConfig } from "../../issue-pilot.config.ts";
import type { TicketOpsCredentials } from "../configuration/contracts.ts";
import { openTicketOps, ticketOpsObject } from "../configuration/ticketops.ts";
import { DomainError } from "../domain/errors.ts";
import type { ImportAttachment } from "../http/import-attachments.ts";
import type { IssueImportClaim } from "./create.ts";

const positiveId = (id: unknown): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0;
const numberPattern = /^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,254}$/u;
const value = (field: unknown) => (typeof field === "string" ? field.trim() : "");

function reference(site: string, input: string) {
  if (numberPattern.test(input)) return { bug: /^bug/i.test(input), number: input };
  const link = URL.parse(input);
  if (link && !link.username && !link.password && link.href.startsWith(site + "/")) {
    const match = /^\/(tickets|bugs)\/([^/?#]+)\/?(?:[?#]|$)/.exec(link.href.slice(site.length));
    if (match) {
      let id: string;
      try {
        id = decodeURIComponent(match[2]!);
      } catch {
        throw new DomainError("invalid_ticketops_url", "bad_request");
      }
      if (match[1] === "tickets" && numberPattern.test(id)) return { bug: false, number: id };
      if (match[1] === "bugs" && /^[1-9]\d*$/.test(id) && positiveId(Number(id))) return { bug: true, id: Number(id) };
    }
  }
  throw new DomainError("invalid_ticketops_url", "bad_request");
}

async function bugId(client: Awaited<ReturnType<typeof openTicketOps>>, number: string) {
  let id: number | undefined;
  for (let page = 1; ; page++) {
    const query = new URLSearchParams({ keyword: number, page: String(page), page_size: "100" });
    const result = await client.read("bugs?" + query);
    if (!Array.isArray(result.items)) throw new DomainError("invalid_ticketops_response", "upstream");
    const matches = result.items.map(ticketOpsObject).filter((item) => value(item.bug_no).toUpperCase() === number.toUpperCase());
    for (const match of matches) {
      if (!positiveId(match.id)) throw new DomainError("invalid_ticketops_response", "upstream");
      if (id && match.id !== id) throw new DomainError("ticketops_bug_ambiguous", "conflict");
      id = match.id;
    }
    const size = positiveId(result.page_size) ? result.page_size : 100;
    if (!result.items.length || !positiveId(result.total) || page * size >= result.total) break;
  }
  if (!id) throw new DomainError("ticketops_record_not_found", "not_found");
  return id;
}

export async function readTicketOps(credentials: TicketOpsCredentials, input: string, signal: AbortSignal) {
  const site = credentials.baseUrl;
  const ref = reference(site, input);
  const client = await openTicketOps(credentials, signal);
  const bug = ref.bug;
  const collection = bug ? "bugs" : "tickets";
  const id = bug ? (ref.id ?? (await bugId(client, ref.number!))) : undefined;
  const row = await client.read(collection + "/" + encodeURIComponent(id ?? ref.number!));
  const number = value(bug ? row.bug_no : row.ticket_no);
  const title = value(row.title);
  if (!title || !numberPattern.test(number) || (ref.number && number.toUpperCase() !== ref.number.toUpperCase()) || (bug && row.id !== id))
    throw new DomainError("invalid_ticketops_response", "upstream");

  const recordId = String(id ?? number);
  const sourceUrl = site + "/" + collection + "/" + encodeURIComponent(recordId);
  const source: IssueImportClaim = { provider: "ticketops", namespace: site, collection, recordId, sourceUrl };
  // Import only fields visible in the report. Do not copy workflow internals, events or signed URLs.
  const fields = bug
    ? { 关联工单: row.ticket_no, 发现阶段: row.stage, 严重程度: row.severity, 环境: row.environment, 构建: row.build, 复现步骤: row.steps, 实际结果: row.actual, 预期结果: row.expected }
    : { 项目: row.project, 模块: row.module, 问题类型: row.issue_type, 描述: row.description };
  const lines = Object.entries({ 状态: row.status, 原优先级: row.priority, ...fields })
    .filter(([, field]) => value(field))
    .map(([label, field]) => label + "：" + value(field));
  const description = [...lines, "TicketOps 来源：" + sourceUrl].join("\n\n");
  const issueTitle = number + " " + title;
  if (issueTitle.length > 300 || description.length > 10_000) throw new DomainError("ticketops_record_too_long", "bad_request");

  const items = bug ? row.evidence : row.attachments;
  if (!Array.isArray(items)) throw new DomainError("invalid_ticketops_attachments", "upstream");
  const files: ImportAttachment[] = [],
    missing: string[] = [];
  for (const item of items) {
    const file = ticketOpsObject(item);
    const fileName = value(file.name);
    const key = value(file.object_key);
    if (bug ? !positiveId(file.id) : !key) {
      missing.push(fileName || "未命名附件");
      continue;
    }
    const size = file.size;
    if (!fileName || !positiveId(size) || size > issuePilotConfig.limits.ticketops.attachmentBytes) throw new DomainError("invalid_ticketops_attachments", "upstream");
    const path = bug ? "bugs/evidence/" + file.id : "tickets/attachments/content?" + new URLSearchParams({ ticket_no: number, object_key: key });
    files.push({ fileName, size, download: () => client.get(path) });
  }
  return { source, title: issueTitle, description, manualTitles: [issueTitle, number, title], files, missing };
}
