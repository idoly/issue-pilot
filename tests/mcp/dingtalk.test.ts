import assert from "node:assert/strict";
import { test } from "node:test";
import { checkDingtalkAttachments, parseDingtalkTable, readDingtalkRecord, resolveDingtalkColumns } from "../../src/mcp/dingtalk.ts";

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

test("DingTalk checks even empty cells, handles links, and compares files by identity regardless of order", async () => {
  const table = parseDingtalkTable("https://alidocs.dingtalk.com/notable/record?dentryUuid=base&sheetId=sheet&rowId=row");
  const fields = [{ id: "n", name: "序号", type: "autoNumber" }];
  const columns = { number: "n", title: "n", description: "", attachments: "a" };
  const group = (item: unknown) => ({ groupKeys: [{ fieldId: "a", recordCount: 1, value: { value: { data: JSON.stringify([item]) } } }] });
  const check = (attachments: unknown[], results: unknown[]) =>
    checkDingtalkAttachments(
      { list: async () => [], close: async () => {}, call: async () => ({ content: [{ type: "text", text: JSON.stringify({ data: { results } }) }] }) },
      table,
      fields,
      columns,
      { recordId: "row", cells: { n: "123", a: attachments } },
    );
  const file = { resourceId: "doc", name: "card.md", size: 8 };
  const other = { ...file, resourceId: "another" };
  const link = { isLink: true, name: "guide" };
  const files = [file, link].map((entry) => ({ ...entry, filename: entry.name, url: "https://example.test/doc" }));
  assert.equal(await check([], [group({ resourceId: null, name: null, size: null })]), undefined);
  assert.deepEqual(await check([], [group(file)]), { status: "incomplete", missing: ["card.md"] });
  assert.equal(await check(files, [group(link), group(file)]), undefined);
  assert.deepEqual(await check(files, [group(other), group(link), group(file)]), { status: "incomplete", missing: ["card.md"] });
  const sameName = [file, { ...other, size: 12 }].map((entry) => ({ ...entry, filename: entry.name, url: "https://example.test/doc" }));
  const grouped = (recordCount: number, item = file, identifier = file.name) => ({
    groupKeys: [{ fieldId: "a", recordCount, value: { value: { identifier, data: JSON.stringify([item]) } } }],
  });
  assert.equal(await check(sameName, [grouped(2)]), undefined);
  assert.deepEqual(await check(sameName, [grouped(2), group({ ...file, name: "missing.html", resourceId: "html" })]), { status: "incomplete", missing: ["missing.html"] });
  for (const result of [grouped(1), grouped(3), grouped(2, other), grouped(2, file, "different"), grouped(2, { ...file, resourceId: "unknown" })])
    assert.deepEqual(await check(sameName, [result]), { status: "unverified" });
  assert.deepEqual(await check([sameName[0], sameName[0]], [grouped(2)]), { status: "unverified" });
  assert.deepEqual(await check(files, [grouped(2), group(link)]), { status: "unverified" });
  for (const groups of [
    [],
    [group(other)],
    [group({ ...file, size: 99 })],
    [group({ ...file, name: "../private" })],
    [group({})],
    [{ groupKeys: [{ fieldId: "a", recordCount: 1, value: { value: { data: "invalid" } } }] }],
  ])
    assert.deepEqual(await check(files, groups), { status: "unverified" });
});

test("custom fields cannot attribute another record's attachment groups to the selected record", async () => {
  const table = parseDingtalkTable("https://alidocs.dingtalk.com/notable/record?dentryUuid=base&sheetId=sheet&rowId=row");
  const columns = { number: "", title: "title", description: "", attachments: "a" };
  const record = { recordId: "row", cells: { title: "A title" } };
  const calls: string[] = [];
  const session = {
    list: async () => [],
    close: async () => {},
    call: async (name: string) => {
      calls.push(name);
      return { structuredContent: { status: "success", data: { records: [{ recordId: "other" }] } } };
    },
  };
  assert.equal(await checkDingtalkAttachments(session, table, [], { ...columns, attachments: "" }, record), undefined);
  assert.deepEqual(calls, []);
  assert.deepEqual(await checkDingtalkAttachments(session, table, [], columns, record), { status: "unverified" });
  assert.deepEqual(calls, ["query_records"]);
});
