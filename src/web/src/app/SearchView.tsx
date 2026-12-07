import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { sharedConfig } from "../../../../issue-pilot.config.ts";
import { Button, Input } from "../ui";
import { Codicon } from "../ui/Codicon";
import { searchSource, type SourceRepository, type SourceSearchMatch } from "../data/client";
import { createLatestTask } from "../data/latest";
import { EditorFileIcon } from "./EditorIcons";
import { errorText } from "./error-text";

export type SearchMatch = SourceSearchMatch & { repository: string };
type SearchRequest = { term: string; caseSensitive: boolean; wordMatch: boolean; repositories: string[] };

const basename = (path: string) => path.split("/").at(-1) ?? path;
const directoryName = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

/** Searches every repository of the Issue; owns its query, results and request lane. */
export function SearchView(props: {
  issueKey: string;
  repositories: SourceRepository[];
  visible: boolean;
  /** Advances when files may have changed; a visible search re-runs and keeps its results until the new ones land. */
  treeVersion: number;
  onOpen: (match: SearchMatch, length: number, focus: boolean) => void;
}) {
  const [query, setQuery] = createSignal("", { name: "sourceSearchQuery" });
  const [caseSensitive, setCaseSensitive] = createSignal(false);
  const [wholeWord, setWholeWord] = createSignal(false);
  const [matches, setMatches] = createSignal<SearchMatch[]>([], { name: "sourceSearchMatches" });
  const [term, setTerm] = createSignal("");
  const [searching, setSearching] = createSignal(false);
  const [searched, setSearched] = createSignal(false);
  const [truncated, setTruncated] = createSignal(false);
  const [error, setError] = createSignal("");
  const [visibleLimit, setVisibleLimit] = createSignal<number>(sharedConfig.web.sourceSearchPageMatches);
  const [selection, setSelection] = createSignal("");
  const task = createLatestTask();
  onCleanup(task.cancel);
  // The request and tree version of the last search started; an unchanged pair never searches again.
  let lastKey = "",
    lastVersion = -1;

  const files = createMemo(() => {
    const grouped = new Map<string, { repository: string; path: string; matches: SearchMatch[] }>();
    for (const match of matches()) {
      const key = `${match.repository}\0${match.path}`;
      if (!grouped.has(key)) grouped.set(key, { repository: match.repository, path: match.path, matches: [] });
      grouped.get(key)!.matches.push(match);
    }
    return [...grouped.values()].sort((left, right) => left.repository.localeCompare(right.repository) || left.path.localeCompare(right.path));
  });
  const visibleFiles = createMemo(() => {
    let remaining = visibleLimit();
    return files().flatMap((file) => {
      if (!remaining) return [];
      const visible = file.matches.slice(0, remaining);
      remaining -= visible.length;
      return [{ ...file, matches: visible, total: file.matches.length }];
    });
  });
  const repositoryNames = createMemo(() => props.repositories.map((row) => row.name).sort((left, right) => left.localeCompare(right)));

  const search = async (request: SearchRequest, key: string, version: number, keepResults: boolean) => {
    lastKey = key;
    lastVersion = version;
    if (!request.term || !request.repositories.length) {
      task.cancel();
      setMatches([]);
      setSearched(false);
      setSearching(false);
      setTruncated(false);
      return;
    }
    const run = task.begin();
    setError("");
    setSearching(true);
    setTerm(request.term);
    if (!keepResults) {
      setSearched(false);
      setMatches([]);
      setTruncated(false);
      setVisibleLimit(sharedConfig.web.sourceSearchPageMatches);
    }
    try {
      const found: SearchMatch[] = [];
      let failures = 0,
        cut = false;
      const limit = sharedConfig.limits.sourceBrowser.searchMatches,
        concurrency = sharedConfig.web.sourceSearchConcurrency;
      for (let offset = 0; offset < request.repositories.length; offset += concurrency) {
        const batch = request.repositories.slice(offset, offset + concurrency);
        const results = await Promise.allSettled(
          batch.map((name) => searchSource(props.issueKey, name, request.term, { caseSensitive: request.caseSensitive, wordMatch: request.wordMatch }, run.signal)),
        );
        if (!run.isCurrent()) return;
        results.forEach((result, index) => {
          if (result.status === "fulfilled") {
            const room = limit - found.length;
            found.push(...result.value.matches.slice(0, room).map((match) => ({ ...match, repository: batch[index]! })));
            cut ||= result.value.truncated || result.value.matches.length > room;
          } else failures++;
        });
        // A first search shows each batch as it lands; a refresh replaces the old results once complete.
        if (!keepResults) setMatches([...found]);
        if (found.length === limit && offset + concurrency < request.repositories.length) {
          cut = true;
          break;
        }
      }
      setMatches(found);
      setSearched(true);
      setTruncated(cut);
      if (failures) setError(`${failures} 个仓库搜索失败。`);
    } catch (cause) {
      if (run.isCurrent() && !run.signal.aborted) setError(errorText(cause));
    } finally {
      if (run.isCurrent()) setSearching(false);
      run.finish();
    }
  };
  const currentRequest = (): SearchRequest => ({ term: query().trim(), caseSensitive: caseSensitive(), wordMatch: wholeWord(), repositories: repositoryNames() });
  const searchInput = createMemo(
    () => {
      const request = currentRequest();
      return { visible: props.visible, request, key: JSON.stringify(request), version: props.treeVersion };
    },
    { equals: (left, right) => left.visible === right.visible && left.key === right.key && left.version === right.version },
  );
  createEffect(searchInput, (input) => {
    // A hidden view keeps its results and searches again only once it is shown.
    if (!input.visible || (input.key === lastKey && input.version === lastVersion)) return;
    const refresh = input.key === lastKey;
    const timer = setTimeout(
      () => {
        // A submitted search may already have run this request.
        if (input.key !== lastKey || input.version !== lastVersion) void search(input.request, input.key, input.version, refresh);
      },
      refresh ? 0 : sharedConfig.web.sourceSearchDebounceMs,
    );
    return () => clearTimeout(timer);
  });
  // oxlint-disable-next-line no-unassigned-vars -- Solid assigns this binding through the JSX ref attribute.
  let input: HTMLDivElement | undefined;
  createEffect(
    () => props.visible,
    (visible) => {
      if (visible) queueMicrotask(() => input?.querySelector("input")?.focus());
    },
  );

  return (
    <div class="source-search" hidden={!props.visible}>
      <form
        class="source-search-form"
        onSubmit={(event) => {
          event.preventDefault();
          const request = currentRequest();
          void search(request, JSON.stringify(request), props.treeVersion, false);
        }}
      >
        <div class="source-search-input" ref={input}>
          <Input aria-label="代码搜索文字" placeholder="搜索" value={query()} onValueChange={setQuery} />
          <div class="source-search-options">
            <Button
              type="text"
              icon={<Codicon name="case-sensitive" />}
              aria-label="区分大小写"
              title="区分大小写"
              aria-pressed={caseSensitive() ? "true" : "false"}
              onClick={() => setCaseSensitive((value) => !value)}
            />
            <Button
              type="text"
              icon={<Codicon name="whole-word" />}
              aria-label="匹配全字"
              title="匹配全字"
              aria-pressed={wholeWord() ? "true" : "false"}
              onClick={() => setWholeWord((value) => !value)}
            />
          </div>
        </div>
      </form>
      <Show when={error()}>
        <div class="source-git-error" role="alert">
          {error()}
        </div>
      </Show>
      <div class="source-search-summary" role="status">
        {searching() && !searched() ? "搜索中…" : searched() ? (matches().length ? `在 ${files().length} 个文件中找到 ${matches().length} 条结果` : "没有搜索结果") : ""}
      </div>
      <Show when={truncated()}>
        <div class="source-search-limit" role="status">
          结果达到上限，请缩小搜索范围。
        </div>
      </Show>
      <div class="source-search-results">
        <For each={repositoryNames().filter((name) => visibleFiles().some((file) => file.repository === name))}>
          {(name) => (
            <details class="source-search-repository" open>
              <summary class="source-search-repository-title">
                <Codicon name="chevron-down" />
                <EditorFileIcon path={name} directory root expanded />
                <span>{name}</span>
                <span class="source-search-count">{matches().filter((match) => match.repository === name).length}</span>
              </summary>
              <For each={visibleFiles().filter((file) => file.repository === name)} keyed={(file) => file.path}>
                {(file) => (
                  <details class="source-search-file" open>
                    <summary class="source-search-file-title">
                      <Codicon name="chevron-down" />
                      <EditorFileIcon path={file().path} />
                      <span class="source-file-label">
                        <span>{basename(file().path)}</span>
                        <small>{directoryName(file().path)}</small>
                      </span>
                      <span class="source-search-count">{file().total}</span>
                    </summary>
                    <For each={file().matches}>
                      {(match) => (
                        <button
                          type="button"
                          class={{ "source-search-match": true, selected: selection() === `${match.repository}/${match.path}:${match.line}:${match.column}` }}
                          aria-label={`打开搜索结果 ${match.repository}/${match.path}:${match.line}`}
                          onClick={(event) => {
                            setSelection(`${match.repository}/${match.path}:${match.line}:${match.column}`);
                            // Keyboard activation keeps focus in the results so the next match is one key away.
                            props.onOpen(match, term().length, event.detail > 0);
                          }}
                        >
                          <code>
                            {match.preview.slice(0, match.column - 1)}
                            <mark>{match.preview.slice(match.column - 1, match.column - 1 + term().length)}</mark>
                            {match.preview.slice(match.column - 1 + term().length)}
                          </code>
                        </button>
                      )}
                    </For>
                  </details>
                )}
              </For>
            </details>
          )}
        </For>
        <Show when={matches().length > visibleLimit()}>
          <Button class="source-search-more" onClick={() => setVisibleLimit((value) => value + sharedConfig.web.sourceSearchPageMatches)}>
            显示更多结果（{matches().length - visibleLimit()}）
          </Button>
        </Show>
      </div>
    </div>
  );
}
