import { createEffect, createMemo, createSignal, For, Show, untrack } from "solid-js";
import { Button } from "../ui";
import { ChevronRight, Download, File, Folder, Repo, RefreshCw } from "../ui/icons";
import { fetchIssueWorkFile, issueWorkFileUrl, listIssueWorkFiles, type IssueDetail, type IssueWorkFile } from "../data/client";
import { sharedConfig } from "../../../../issue-pilot.config.ts";
import { AttachmentPreview, type PreviewAttachment } from "./AttachmentPreview";
import { errorText } from "./error-text";
import { workingFileMediaType } from "./file-preview";
import { useApplicationResources } from "./ApplicationResources";

export function IssueFiles(props: {
  issue: IssueDetail;
  hidden?: boolean;
  /** Opens one of the Issue's repositories in the code browser instead of listing it here. */
  onOpenRepository?: (name: string) => void;
}) {
  const { currentUser } = useApplicationResources();
  const [preview, setPreview] = createSignal<IssueWorkFile | null>(null);
  // A working file previews by its path, which serves as its id.
  const previewFile = createMemo((): PreviewAttachment | null => {
    const file = preview();
    return file ? { id: file.path, fileName: file.name, mediaType: workingFileMediaType(file.name) ?? "application/octet-stream", size: file.size } : null;
  });
  const canPreview = (file: IssueWorkFile) => file.kind === "file" && file.size <= sharedConfig.web.filePreviewBytes && Boolean(workingFileMediaType(file.name));
  const [directory, setDirectory] = createSignal("");
  const [files, setFiles] = createSignal<IssueWorkFile[]>([]);
  const [error, setError] = createSignal("");
  const [loading, setLoading] = createSignal(false);
  const [refresh, setRefresh] = createSignal(0);
  createEffect(
    () => `${props.issue.id}:${currentUser()?.subject ?? ""}:${currentUser()?.role ?? ""}`,
    (key, previous) => {
      if (key === previous) return;
      setDirectory("");
      setFiles([]);
      setError("");
      setPreview(null);
    },
  );
  // Only a real change reloads the list. An equal key short-circuits before the effect runs, so an
  // unrelated Issue refresh cannot dispose its cleanup and abort the request in flight. The revision
  // includes workspace state, so files written by an Agent round appear when the round starts or ends;
  // it deliberately does not change for every message or file write.
  const listingKey = createMemo(
    () =>
      `${props.issue.id}\0${currentUser()?.subject ?? ""}\0${currentUser()?.role ?? ""}\0${directory()}\0${props.issue.revision}\0${JSON.stringify(props.issue.repositories.map((repository) => [repository.name, repository.url, repository.workingBranch]))}\0${props.hidden ? "hidden" : "visible"}\0${refresh()}`,
  );
  createEffect(listingKey, () => {
    const input = untrack(() => ({ key: props.issue.id, subject: currentUser()?.subject, directory: directory(), hidden: props.hidden }));
    const controller = new AbortController();
    let current = true;
    setFiles([]);
    setError("");
    setLoading(false);
    if (input.hidden || !input.subject) return;
    setLoading(true);
    void listIssueWorkFiles(input.key, input.directory, controller.signal)
      .then((rows) => {
        if (current) setFiles(rows);
      })
      .catch((cause) => {
        if (current && !controller.signal.aborted) setError(errorText(cause));
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
      controller.abort();
    };
  });
  // Application-managed entries (Git store, sessions, runtime files) and attachment originals, which 附件 already
  // lists, are not working files.
  const listedFiles = createMemo(() => files().filter((file) => !file.managed && !props.issue.attachments.some((attachment) => attachment.storedFileName === file.path)));
  const repositoryDirectory = (file: IssueWorkFile) => file.kind === "directory" && props.issue.repositories.some((repo) => repo.name === file.path);
  const parent = () => directory().split("/").slice(0, -1).join("/");
  return (
    <section class="attachment-band" aria-labelledby="working-files-title">
      <div class="band-title working-files-heading">
        <File size={16} />
        <h2 id="working-files-title" title={`工作目录：${props.issue.workingDirectory}`}>
          工作目录
        </h2>
        <Show when={directory()}>
          <span class="working-directory-path" title={directory()}>
            {directory()}
          </span>
        </Show>
        <div class="working-files-actions">
          <Show when={directory()}>
            <Button type="text" size="small" aria-label="返回上级" title="返回上级" onClick={() => setDirectory(parent())}>
              <ChevronRight class="directory-up-icon" size={14} />
            </Button>
          </Show>
          <Button type="text" size="small" aria-label="刷新工作目录" title="刷新工作目录" onClick={() => setRefresh((value) => value + 1)}>
            <RefreshCw size={14} />
          </Button>
        </div>
      </div>
      <Show when={error()}>
        <div role="alert">{error()}</div>
      </Show>
      <Show when={loading()}>
        <div class="empty-band">正在读取文件…</div>
      </Show>
      <Show when={!loading() && !error()}>
        <div class="issue-directory-list">
          <For each={listedFiles()} fallback={<div class="empty-band">目录为空</div>}>
            {(file) => (
              <div class="issue-attachment-row" title={file.path}>
                <Show when={file.kind === "directory"} fallback={<File size={15} />}>
                  <Show when={repositoryDirectory(file)} fallback={<Folder size={15} />}>
                    <Repo size={15} />
                  </Show>
                </Show>
                <Show
                  when={file.kind === "directory"}
                  fallback={
                    <Show
                      when={canPreview(file)}
                      fallback={
                        <span class="attachment-file-info">
                          <strong>{file.name}</strong>
                        </span>
                      }
                    >
                      <button type="button" class="attachment-preview-trigger" aria-label={`预览工作文件 ${file.name}`} onClick={() => setPreview(file)}>
                        <span class="attachment-file-info">
                          <strong>{file.name}</strong>
                        </span>
                      </button>
                    </Show>
                  }
                >
                  <button
                    type="button"
                    class="attachment-preview-trigger"
                    aria-label={repositoryDirectory(file) && props.onOpenRepository ? `在代码浏览器中打开 ${file.name}` : `打开目录 ${file.name}`}
                    onClick={() => {
                      if (repositoryDirectory(file) && props.onOpenRepository) props.onOpenRepository(file.path);
                      else setDirectory(file.path);
                    }}
                  >
                    <span class="attachment-file-info">
                      <strong>{file.name}</strong>
                    </span>
                  </button>
                </Show>
                <Show when={file.kind === "directory"}>
                  <ChevronRight class="directory-chevron" size={14} />
                </Show>
                <Show when={file.kind === "file"}>
                  <a class="attachment-download-link" href={issueWorkFileUrl(props.issue.id, file.path)} download={file.name} aria-label={`下载工作文件 ${file.name}`}>
                    <Download size={15} />
                  </a>
                </Show>
              </div>
            )}
          </For>
        </div>
      </Show>
      <AttachmentPreview
        issueKey={props.issue.id}
        attachment={previewFile()}
        loadFile={async (attachment, issueKey, signal) => {
          const blob = await fetchIssueWorkFile(issueKey, attachment.id, signal);
          return new Blob([blob], { type: attachment.mediaType });
        }}
        onClose={() => setPreview(null)}
      />
    </section>
  );
}
