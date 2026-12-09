import { afterEach, describe, expect, it, vi } from "vitest";

import { issuePilotConfig } from "../../../../issue-pilot.config";
import {
  approveIssue,
  fetchAttachment,
  fetchIssueWorkFile,
  applyIssueScopeTransition,
  createIssue,
  currentUserSubject,
  deleteService,
  listIssuePins,
  loadCatalog,
  loadConfig,
  loadCurrentUser,
  loadUsers,
  loadSourceBlame,
  loadSourceCommit,
  loadSourceCommitFile,
  loadSourceDiff,
  loadSourceDiffFile,
  loadSourceIssueDiff,
  loadSourceFile,
  planIssueScopeTransition,
  saveSourceFile,
  searchSource,
  sendAgentMessage,
  setCurrentUserSubject,
  setIdentityLocked,
  setIssuePinned,
  updateIssue,
  updateService,
} from "./client";

describe("API client", () => {
  afterEach(() => {
    setCurrentUserSubject(null);
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  for (const read of [fetchAttachment, fetchIssueWorkFile]) {
    it(`${read.name} enforces the streamed preview budget and cancels oversized responses`, async () => {
      const cancel = vi.fn<NonNullable<UnderlyingSource<Uint8Array>["cancel"]>>();
      let pulls = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulls++;
            if (pulls === 4) controller.close();
            else controller.enqueue(new Uint8Array(issuePilotConfig.web.filePreviewBytes / 2));
          },
          cancel,
        },
        { highWaterMark: 0 },
      );
      const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(body, { headers: { "content-type": "text/plain", "content-length": "1" } }));
      vi.stubGlobal("fetch", fetchMock);
      setCurrentUserSubject("alice");
      await expect(read("ISSUE-1", "file.txt")).rejects.toThrow("file_preview_too_large");
      expect(cancel).toHaveBeenCalledOnce();
      expect(pulls).toBe(3);
      expect(new Headers(fetchMock.mock.calls[0]![1]?.headers).get("X-Issue-Pilot-Subject")).toBe("alice");
    });

    it(`${read.name} rejects a declared oversized body without reading and preserves ordinary errors`, async () => {
      const cancel = vi.fn<NonNullable<UnderlyingSource<Uint8Array>["cancel"]>>(),
        pull = vi.fn<NonNullable<UnderlyingSource<Uint8Array>["pull"]>>((controller) => controller.close());
      const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 });
      const fetchMock = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(new Response(body, { headers: { "content-length": String(issuePilotConfig.web.filePreviewBytes + 1) } }))
        .mockResolvedValueOnce(Response.json({ error: "managed_issue_file_private" }, { status: 403 }));
      vi.stubGlobal("fetch", fetchMock);
      await expect(read("ISSUE-1", "file.txt")).rejects.toThrow("file_preview_too_large");
      expect(pull).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledOnce();
      await expect(read("ISSUE-1", "file.txt")).rejects.toThrow("managed_issue_file_private");
    });

    it(`${read.name} cancels a partially read response when its preview is aborted`, async () => {
      const cancel = vi.fn<NonNullable<UnderlyingSource<Uint8Array>["cancel"]>>(),
        controller = new AbortController(),
        reason = new Error("preview_closed");
      const body = new ReadableStream<Uint8Array>(
        {
          pull(stream) {
            stream.enqueue(new Uint8Array([1]));
            controller.abort(reason);
          },
          cancel,
        },
        { highWaterMark: 0 },
      );
      const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(body));
      vi.stubGlobal("fetch", fetchMock);
      await expect(read("ISSUE-1", "file.txt", controller.signal)).rejects.toBe(reason);
      expect(fetchMock.mock.calls[0]![1]?.signal).toBe(controller.signal);
      expect(cancel).toHaveBeenCalledOnce();
    });

    it(`${read.name} accepts the exact budget, preserves MIME type and rejects pre-cancelled work`, async () => {
      const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(new Uint8Array(issuePilotConfig.web.filePreviewBytes), { headers: { "content-type": "application/pdf" } }));
      vi.stubGlobal("fetch", fetchMock);
      const file = await read("ISSUE-1", "file.pdf");
      expect(file.size).toBe(issuePilotConfig.web.filePreviewBytes);
      expect(file.type).toBe("application/pdf");
      const controller = new AbortController();
      controller.abort();
      await expect(read("ISSUE-1", "file.pdf", controller.signal)).rejects.toThrow(controller.signal.reason);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  }

  it("keeps this page's request identity when another tab changes the remembered user", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ subject: "bob", name: "Bob", email: "bob@example.test", role: "developer" }));
    vi.stubGlobal("fetch", fetch);
    setCurrentUserSubject("alice");
    localStorage.setItem("issue-pilot.current-user", "bob");
    await setIssuePinned("ISSUE-20260810-001", true);
    expect(currentUserSubject()).toBe("alice");
    expect(new Headers(fetch.mock.calls[0]![1]?.headers).get("X-Issue-Pilot-Subject")).toBe("alice");
    setCurrentUserSubject("bob");
    await loadCurrentUser();
    expect(new Headers(fetch.mock.calls[1]![1]?.headers).get("X-Issue-Pilot-Subject")).toBe("bob");
  });

  it("sends no page-selected subject while the gateway locks identity", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);
    setCurrentUserSubject("alice");
    try {
      setIdentityLocked(true);
      expect(localStorage.getItem("issue-pilot.current-user")).toBeNull();
      await setIssuePinned("ISSUE-20260810-001", true);
      expect(new Headers(fetch.mock.calls[0]![1]?.headers).has("X-Issue-Pilot-Subject")).toBe(false);
      // The in-memory subject remains a late-response guard, not a request identity.
      expect(currentUserSubject()).toBe("alice");
    } finally {
      setIdentityLocked(false);
    }
    await setIssuePinned("ISSUE-20260810-001", true);
    expect(new Headers(fetch.mock.calls[1]![1]?.headers).get("X-Issue-Pilot-Subject")).toBe("alice");
  });

  it("creates an issue and its initial attachments in one request", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(JSON.stringify({ id: "ISSUE-20260810-001" }), { status: 201 }));
    vi.stubGlobal("fetch", fetch);
    const file = new File(["evidence"], "evidence.txt", { type: "text/plain" });

    await createIssue(
      {
        title: "Investigate",
        description: "Details",
        priority: "p1",
        workMode: "production_analysis",
        serviceKey: "service-a",
        assigneeSubject: null,
        ccSubjects: [],
        relatedIssueKeys: ["ISSUE-20260809-099"],
        parentIssueKey: "ISSUE-20260801-001",
        dependencyIssueKeys: ["ISSUE-20260802-001"],
      },
      [file],
    );

    const [, init] = fetch.mock.calls[0]!;
    expect(init?.method).toBe("POST");
    expect(init?.body).toBeInstanceOf(FormData);
    expect((init!.body as FormData).get("issue")).toContain('"title":"Investigate"');
    expect(JSON.parse(String((init!.body as FormData).get("issue")))).toMatchObject({
      relatedIssueKeys: ["ISSUE-20260809-099"],
      parentIssueKey: "ISSUE-20260801-001",
      dependencyIssueKeys: ["ISSUE-20260802-001"],
    });
    const submittedFile = (init!.body as FormData).get("files") as File;
    expect(submittedFile.name).toBe("evidence.txt");
    expect(submittedFile.type).toBe("text/plain");
    expect(await submittedFile.text()).toBe("evidence");
  });

  it("approves a child Issue at the content revision the approver saw", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ id: "ISSUE-20260810-002" }));
    vi.stubGlobal("fetch", fetch);
    setCurrentUserSubject("alice");
    await approveIssue("ISSUE-20260810-002", 4);
    const [path, init] = fetch.mock.calls[0]!;
    expect(path).toBe("/api/issues/ISSUE-20260810-002/approval");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ contentRevision: 4 });
    expect(new Headers(init?.headers).get("X-Issue-Pilot-Subject")).toBe("alice");
  });

  it("accepts only a known post-commit code and a valid Issue key as a creation receipt", async () => {
    const issueKey = "ISSUE-20260810-123";
    const body = { error: "issue_created_summary_unavailable", outcome: "committed", issueKey };
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal("fetch", fetch);
    const post = () =>
      createIssue({ title: "fixture", description: "", priority: "p2", workMode: "test_analysis", serviceKey: "example", assigneeSubject: null, ccSubjects: [], relatedIssueKeys: [] });
    fetch.mockResolvedValueOnce(Response.json(body, { status: 500 }));
    await expect(post()).rejects.toMatchObject({ issueKey, outcome: "committed", message: body.error });
    for (const invalid of [
      { ...body, issueKey: "not-an-issue" },
      { ...body, error: "other_error" },
      { ...body, outcome: "unknown" },
    ]) {
      fetch.mockResolvedValueOnce(Response.json(invalid, { status: 500 }));
      await expect(post()).rejects.not.toHaveProperty("issueKey");
    }
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("updates issue metadata and attachment changes in one request", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(JSON.stringify({ id: "ISSUE-20260810-001" }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const file = new File(["new evidence"], "new.txt", { type: "text/plain" });
    const input = { title: "Updated", description: "Details", priority: "p2" as const, assigneeSubject: null, ccSubjects: [], relatedIssueKeys: [], expectedEditVersion: "a".repeat(64) };

    await updateIssue("ISSUE-20260810-001", input, ["attachment-1"], [file]);

    const [, init] = fetch.mock.calls[0]!;
    expect(init?.method).toBe("PATCH");
    expect(init?.body).toBeInstanceOf(FormData);
    expect(JSON.parse(String((init!.body as FormData).get("issue")))).toEqual({ ...input, removedAttachmentIds: ["attachment-1"] });
    expect(((init!.body as FormData).get("files") as File).name).toBe("new.txt");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("sends the pinned reset version in JSON and multipart and treats a lost edit receipt as unknown", async () => {
    const key = "ISSUE-20260810-001",
      expectedResetVersion = "b".repeat(64);
    const input = { title: "Updated", description: "", priority: "p2" as const, assigneeSubject: null, ccSubjects: [], relatedIssueKeys: [], expectedEditVersion: "a".repeat(64) };
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal("fetch", fetch);
    for (const files of [[], [new File(["abc"], "abc.txt")]]) {
      fetch.mockResolvedValueOnce(Response.json({ id: key }));
      await updateIssue(key, input, [], files, expectedResetVersion);
      const body = fetch.mock.calls.at(-1)?.[1]?.body;
      expect(JSON.parse(String(body instanceof FormData ? body.get("issue") : body))).toMatchObject({ resetSession: true, expectedResetVersion });
    }
    fetch
      .mockRejectedValueOnce(new TypeError("connection closed"))
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(new Response("gateway timeout", { status: 504 }));
    for (let i = 0; i < 3; i++) await expect(updateIssue(key, input)).rejects.toMatchObject({ message: "issue_edit_unconfirmed", outcome: "unknown" });
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it("sends the selected user identity with API requests", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response(JSON.stringify({ subject: "lyz5613@xianhengguoji.com", name: "刘宜展", email: "lyz5613@xianhengguoji.com" }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    setCurrentUserSubject("lyz5613@xianhengguoji.com");

    await loadCurrentUser();

    const [, init] = fetch.mock.calls[0]!;
    expect((init!.headers as Headers).get("X-Issue-Pilot-Subject")).toBe("lyz5613@xianhengguoji.com");
  });

  it("loads the non-secret configuration catalog independently", async () => {
    const catalog = { environments: [{ key: "prod", name: "正式" }], services: [{ key: "orders", name: "Orders", deployments: [{ environmentKey: "prod" }] }] };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(JSON.stringify(catalog), { status: 200 }));
    vi.stubGlobal("fetch", fetch);

    await expect(loadCatalog()).resolves.toEqual(catalog);
    expect(fetch).toHaveBeenCalledWith("/api/catalog", expect.any(Object));
  });

  it("sends direct Service configuration writes", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);

    await updateService("orders", { expectedRevision: 0, name: "Orders", description: "", repositories: [], deployments: [] });
    await deleteService("orders");

    expect(fetch.mock.calls[0]![1]).toMatchObject({ method: "PATCH" });
    expect(fetch.mock.calls[1]![1]).toMatchObject({ method: "DELETE" });
  });

  it("passes cancellation to application resource and list reads", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response("[]", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();

    for (const read of [listIssuePins, loadCatalog, loadConfig, loadUsers, loadCurrentUser]) await read(controller.signal);
    for (const path of ["/api/issue-pins", "/api/catalog", "/api/config", "/api/users", "/api/me"]) {
      expect(fetch).toHaveBeenCalledWith(path, expect.objectContaining({ signal: controller.signal }));
    }
  });

  it("uses idempotent per-Issue pin endpoints", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);

    await setIssuePinned("ISSUE-20260810-001", true);
    await setIssuePinned("ISSUE-20260810-001", false);

    expect(fetch.mock.calls[0]![0]).toBe("/api/issues/ISSUE-20260810-001/pin");
    expect(fetch.mock.calls[0]![1]).toEqual(expect.objectContaining({ method: "PUT" }));
    expect(fetch.mock.calls[1]![1]).toEqual(expect.objectContaining({ method: "DELETE" }));
  });

  it("keeps source paths and search queries out of request URLs", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/source/commit-file"))
        return new Response(
          JSON.stringify({
            file: { status: "modified", path: "src/订单.ts", previousPath: null },
            before: { path: "src/订单.ts", revision: "b".repeat(40), content: "before" },
            after: { path: "src/订单.ts", revision: "a".repeat(40), content: "after" },
          }),
          { status: 200 },
        );
      if (url.endsWith("/source/commit")) return new Response(JSON.stringify({ files: [{ status: "modified", path: "src/订单.ts", previousPath: null }], truncated: false }), { status: 200 });
      if (url.endsWith("/source/diff-file"))
        return new Response(
          JSON.stringify({
            file: { status: "modified", path: "src/订单.ts", previousPath: null },
            before: { path: "src/订单.ts", version: "head", content: "before" },
            after: { path: "src/订单.ts", version: "working-tree", content: "after" },
          }),
          { status: 200 },
        );
      if (url.endsWith("/source/diff")) return new Response(JSON.stringify({ files: [{ status: "modified", path: "src/订单.ts", previousPath: null }], truncated: false }), { status: 200 });
      if (url.endsWith("/source/blame"))
        return new Response(
          JSON.stringify({ path: "src/订单.ts", line: 7, commit: "a".repeat(40), shortCommit: "a".repeat(8), author: "Fixture", date: "2026-08-15T00:00:00.000Z", subject: "Fix order" }),
          { status: 200 },
        );
      return new Response(JSON.stringify({ path: "src/index.ts", content: "", size: 0 }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetch);

    await loadSourceFile("ISSUE-20260810-001", "orders", "src/订单.ts");
    await searchSource("ISSUE-20260810-001", "orders", "客户编号");
    await loadSourceCommit("ISSUE-20260810-001", "orders", "a".repeat(40), "src/订单.ts");
    await loadSourceCommitFile("ISSUE-20260810-001", "orders", "a".repeat(40), "src/订单.ts");
    await loadSourceBlame("ISSUE-20260810-001", "orders", "src/订单.ts", 7);
    await loadSourceDiff("ISSUE-20260810-001", "orders", "src/订单.ts");
    await loadSourceDiffFile("ISSUE-20260810-001", "orders", "src/订单.ts");

    expect(fetch.mock.calls[0]![0]).toBe("/api/issues/ISSUE-20260810-001/source/file");
    expect((fetch.mock.calls[0]![1]!.headers as Headers).get("X-Issue-Pilot-Repository")).toBe("orders");
    expect((fetch.mock.calls[0]![1]!.headers as Headers).get("X-Issue-Pilot-Path")).toBe("src%2F%E8%AE%A2%E5%8D%95.ts");
    expect(fetch.mock.calls[1]![0]).toBe("/api/issues/ISSUE-20260810-001/source/search");
    expect((fetch.mock.calls[1]![1]!.headers as Headers).get("X-Issue-Pilot-Query")).toBe("%E5%AE%A2%E6%88%B7%E7%BC%96%E5%8F%B7");
    expect((fetch.mock.calls[1]![1]!.headers as Headers).get("X-Issue-Pilot-Case-Sensitive")).toBe("true");
    expect((fetch.mock.calls[1]![1]!.headers as Headers).get("X-Issue-Pilot-Word-Match")).toBe("false");
    expect(fetch.mock.calls[2]![0]).toBe("/api/issues/ISSUE-20260810-001/source/commit");
    expect((fetch.mock.calls[2]![1]!.headers as Headers).get("X-Issue-Pilot-Revision")).toBe("a".repeat(40));
    expect((fetch.mock.calls[2]![1]!.headers as Headers).get("X-Issue-Pilot-Path")).toBe("src%2F%E8%AE%A2%E5%8D%95.ts");
    expect(fetch.mock.calls[3]![0]).toBe("/api/issues/ISSUE-20260810-001/source/commit-file");
    expect((fetch.mock.calls[3]![1]!.headers as Headers).get("X-Issue-Pilot-Revision")).toBe("a".repeat(40));
    expect((fetch.mock.calls[3]![1]!.headers as Headers).get("X-Issue-Pilot-Path")).toBe("src%2F%E8%AE%A2%E5%8D%95.ts");
    expect(fetch.mock.calls[4]![0]).toBe("/api/issues/ISSUE-20260810-001/source/blame");
    expect((fetch.mock.calls[4]![1]!.headers as Headers).get("X-Issue-Pilot-Line")).toBe("7");
    expect(fetch.mock.calls[5]![0]).toBe("/api/issues/ISSUE-20260810-001/source/diff");
    expect((fetch.mock.calls[5]![1]!.headers as Headers).get("X-Issue-Pilot-Path")).toBe("src%2F%E8%AE%A2%E5%8D%95.ts");
    expect(fetch.mock.calls[6]![0]).toBe("/api/issues/ISSUE-20260810-001/source/diff-file");
    expect((fetch.mock.calls[6]![1]!.headers as Headers).get("X-Issue-Pilot-Path")).toBe("src%2F%E8%AE%A2%E5%8D%95.ts");
  });

  it("saves source text with an optimistic content hash", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(JSON.stringify({ path: "src/index.ts", content: "updated\n", size: 8, sha256: "b".repeat(64) }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);

    await saveSourceFile("ISSUE-20260810-001", "orders", "src/index.ts", "updated\n", "a".repeat(64));

    const [url, init] = fetch.mock.calls[0]!;
    const headers = init!.headers as Headers;
    expect(url).toBe("/api/issues/ISSUE-20260810-001/source/file");
    expect(init?.method).toBe("PUT");
    expect(init?.body).toBe("updated\n");
    expect(headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(headers.get("X-Issue-Pilot-Sha256")).toBe("a".repeat(64));
  });

  it("accepts HEAD, index and working-tree metadata", async () => {
    const response = {
      file: { status: "modified", path: "src/index.ts", previousPath: null },
      before: { path: "src/index.ts", version: "head", content: "head\n" },
      after: { path: "src/index.ts", version: "working-tree", content: "working\n" },
    };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json(response));
    vi.stubGlobal("fetch", fetch);
    await expect(loadSourceDiffFile("ISSUE-20260810-001", "orders", "src/index.ts")).resolves.toEqual(response);
    expect((fetch.mock.calls[0]![1]!.headers as Headers).get("X-Issue-Pilot-Staged")).toBe("false");
    const staged = { ...response, after: { ...response.after, version: "index" } };
    fetch.mockResolvedValueOnce(Response.json(staged));
    await expect(loadSourceDiffFile("ISSUE-20260810-001", "orders", "src/index.ts", undefined, true)).resolves.toEqual(staged);
    expect((fetch.mock.calls[1]![1]!.headers as Headers).get("X-Issue-Pilot-Staged")).toBe("true");
  });

  it("reads an Issue's cumulative change and rejects invalid line counts", async () => {
    const response = { base: "a".repeat(40), versionBranch: null, files: [{ status: "added", path: "logo.png", previousPath: null, additions: null, deletions: 0 }], truncated: false };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json(response));
    vi.stubGlobal("fetch", fetch);
    await expect(loadSourceIssueDiff("ISSUE-20260810-001", "orders")).resolves.toEqual(response);
    expect(fetch.mock.calls[0]![0]).toBe("/api/issues/ISSUE-20260810-001/source/issue-diff");
    fetch.mockResolvedValueOnce(Response.json({ ...response, versionBranch: "dev-v1" }));
    await expect(loadSourceIssueDiff("ISSUE-20260810-001", "orders")).resolves.toEqual({ ...response, versionBranch: "dev-v1" });
    fetch.mockResolvedValueOnce(Response.json({ ...response, files: [{ ...response.files[0], additions: -1 }] }));
    await expect(loadSourceIssueDiff("ISSUE-20260810-001", "orders")).rejects.toThrow("source_issue_diff_response_invalid");
    const { versionBranch: _omitted, ...withoutBranch } = response;
    fetch.mockResolvedValueOnce(Response.json(withoutBranch));
    await expect(loadSourceIssueDiff("ISSUE-20260810-001", "orders")).rejects.toThrow("source_issue_diff_response_invalid");
  });

  it("rejects stale source commit response contracts", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(JSON.stringify({ content: "raw patch", truncated: false }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);

    await expect(loadSourceCommit("ISSUE-20260810-001", "orders", "a".repeat(40))).rejects.toThrow("source_commit_response_invalid");
    await expect(loadSourceCommitFile("ISSUE-20260810-001", "orders", "a".repeat(40), "src/index.ts")).rejects.toThrow("source_commit_file_response_invalid");
    await expect(loadSourceDiff("ISSUE-20260810-001", "orders")).rejects.toThrow("source_diff_response_invalid");
    await expect(loadSourceDiffFile("ISSUE-20260810-001", "orders", "src/index.ts")).rejects.toThrow("source_diff_file_response_invalid");
  });

  it("uses plan and apply for scope transitions", async () => {
    const plan = { planHash: `sha256:${"a".repeat(64)}`, expectedIssueUpdatedAt: "2026-08-10T00:00:00.000Z" };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify(plan), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ issueKey: "ISSUE-20260810-001" }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const target = { serviceKey: "orders", workMode: "development_fix" as const };

    await planIssueScopeTransition("ISSUE-20260810-001", target);
    await expect(applyIssueScopeTransition("ISSUE-20260810-001", target, plan)).resolves.toEqual({ issueKey: "ISSUE-20260810-001" });
    expect(fetch.mock.calls[0]![0]).toBe("/api/issues/ISSUE-20260810-001/scope-transition/plan");
    expect(fetch.mock.calls[1]![0]).toBe("/api/issues/ISSUE-20260810-001/scope-transition/apply");
    expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body))).toEqual({ ...target, expectedIssueUpdatedAt: plan.expectedIssueUpdatedAt, expectedPlanHash: plan.planHash });
  });

  it("accepts a user message for Pi session delivery", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 202 }));
    vi.stubGlobal("fetch", fetch);

    await expect(sendAgentMessage("ISSUE-20260810-001", "Continue")).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledWith("/api/issues/ISSUE-20260810-001/agent-messages", expect.objectContaining({ method: "POST", body: JSON.stringify({ message: "Continue" }) }));
  });
});
