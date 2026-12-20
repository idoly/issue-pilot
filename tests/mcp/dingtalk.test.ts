import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDingtalkTable, readDingtalkRecord, resolveDingtalkColumns } from "../../src/mcp/dingtalk.ts";

test("single-record links retain row selection and omit views and credentials", () => {
  assert.deepEqual(parseDingtalkTable("https://alidocs.dingtalk.com/notable/record?dentryUuid=base&rowId=row&sheetId=table&viewId=view&token=private"), {
    baseId: "base",
    tableId: "table",
    recordId: "row",
    url: "https://alidocs.dingtalk.com/notable/record?dentryUuid=base&rowId=row&sheetId=table",
  });
});
test("record import rejects table links, missing IDs and other origins", () => {
  for (const url of [
    "https://alidocs.dingtalk.com/i/nodes/base?sheetId=table",
    "https://alidocs.dingtalk.com/notable/record?dentryUuid=base&sheetId=table",
    "https://other.example.test/notable/record?dentryUuid=base&sheetId=table&rowId=row",
    "https://alidocs.dingtalk.com/notable/record?dentryUuid=base&sheetId=table&rowId=..%2Frow",
    "http://alidocs.dingtalk.com/notable/record?dentryUuid=base&sheetId=table&rowId=row",
  ])
    assert.throws(() => parseDingtalkTable(url), /invalid_dingtalk_record_url/);
});
test("single-record reads accept text and structured results but never another row or a partial page", async () => {
  const table = parseDingtalkTable("https://alidocs.dingtalk.com/notable/record?dentryUuid=base&sheetId=sheet&rowId=row");
  const row = { recordId: "row", cells: { title: "标题" } };
  const read = (result: unknown) => readDingtalkRecord({ list: async () => [], close: async () => {}, call: async () => result }, table, { title: "title", description: "", number: "" });
  const payload = { status: "success", data: { records: [row], nextCursor: "" } };
  assert.deepEqual(await read({ content: [{ type: "text", text: JSON.stringify(payload) }] }), row);
  assert.deepEqual(await read({ structuredContent: payload }), row);
  await assert.rejects(read({ isError: true, structuredContent: payload }), /dingtalk_read_failed/);
  for (const data of [{ records: [{ ...row, recordId: "other" }] }, { records: [row, row] }, { records: [row], nextCursor: "more" }])
    await assert.rejects(read({ structuredContent: { status: "success", data } }), /invalid_dingtalk_response/);
});

test("file field mappings resolve exact names or IDs and reject ambiguity", () => {
  const fields = [
    { id: "title", name: "工单标题", type: "text" },
    { id: "custom", name: "另一个标题", type: "text" },
  ];
  assert.equal(resolveDingtalkColumns(fields, { title: "另一个标题" }).title, "custom");
  assert.equal(resolveDingtalkColumns(fields, { title: "custom" }).title, "custom");
  assert.equal(resolveDingtalkColumns(fields, { attachments: "" }).attachments, "");
  assert.throws(() => resolveDingtalkColumns(fields, { title: "missing" }), /dingtalk_fields_changed/);
  assert.throws(() => resolveDingtalkColumns([...fields, { id: "duplicate", name: "另一个标题", type: "text" }], { title: "另一个标题" }), /dingtalk_fields_changed/);
});

test("only 提单人备注 is auto-selected; explicit mapping and skips still take precedence", () => {
  const note = { id: "note", name: "提单人备注", type: "text" };
  const other = { id: "other", name: "提出人备注", type: "text" };
  const fields = [other, note];
  assert.equal(resolveDingtalkColumns([other], {}).reporterNote, "");
  assert.equal(resolveDingtalkColumns(fields, {}).reporterNote, note.id);
  assert.equal(resolveDingtalkColumns(fields, { reporterNote: other.id }).reporterNote, other.id);
  assert.equal(resolveDingtalkColumns(fields, { reporterNote: "" }).reporterNote, "");
  assert.equal(resolveDingtalkColumns([...fields, { ...note, id: "duplicate" }], {}).reporterNote, "");
});

test("an explicitly cleared column is skipped instead of falling back to auto-detection", () => {
  const fields = [
    { id: "title", name: "序号", type: "text" },
    { id: "description", name: "描述", type: "text" },
    { id: "attachments", name: "附件", type: "attachment" },
  ];
  assert.deepEqual(resolveDingtalkColumns(fields, { title: "序号" }), { title: "title", description: "description", number: "title", attachments: "attachments", reporterNote: "" });
  assert.equal(resolveDingtalkColumns(fields, { description: "", attachments: "" }).description, "");
  assert.equal(resolveDingtalkColumns(fields, { description: "", attachments: "" }).attachments, "");
  assert.equal(resolveDingtalkColumns(fields, { description: "", attachments: "" }).title, "title");
});
