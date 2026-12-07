import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import type { ImageContent } from "@earendil-works/pi-ai";

import type { IssueDetail } from "../data/client";
import { ChevronRight } from "../ui/icons";
import { duration, resultText, type ToolEntry } from "./conversation";
import { errorText } from "./error-text";
import { resolveIssueFileLink } from "./IssueMarkdown";
import { QueryResult } from "./QueryResult";
import { describeTool, type GutterLine, type NestedCallView, type ToolBody, type ToolView } from "./tool-view";

/** Bodies longer than this start capped at the CSS max-height and offer 展开全部. */
const foldedLines = 20;
const callStatus: Record<NestedCallView["status"], string> = { running: "执行中", ok: "", error: "失败", cancelled: "已取消", unfinished: "未完成" };

function bodyOf<K extends ToolBody["kind"]>(view: () => ToolView, kind: K) {
  return () => {
    const body = view().body;
    return body.kind === kind ? (body as Extract<ToolBody, { kind: K }>) : undefined;
  };
}

function bodyLines(view: ToolView, text: string): number {
  const body = view.body;
  if (body.kind === "terminal") return body.output.split("\n").length;
  if (body.kind === "diff" || body.kind === "excerpt") return body.lines.length;
  if (body.kind === "text" || body.kind === "json") return body.text.split("\n").length;
  if (body.kind === "codemode") return body.output.split("\n").length + body.calls.length;
  return body.kind === "table" ? text.split("\n").length : 0;
}

function hasOutput(view: ToolView, entry: ToolEntry, text: string): boolean {
  const body = view.body;
  if (body.kind === "terminal") return Boolean(body.output.trim());
  if (body.kind === "diff" || body.kind === "excerpt") return body.lines.length > 0;
  if (body.kind === "text" || body.kind === "json") return Boolean(body.text);
  if (body.kind === "codemode") return Boolean(body.output || body.calls.length);
  // Saved query evidence arrives as a reference; its card reads the text when shown.
  return body.kind === "error" || Boolean(text || entry.result?.queryResult);
}

function Gutter(props: { lines: GutterLine[] }) {
  return (
    <div class="agent-code agent-gutter">
      <For each={props.lines}>
        {(line) => (
          <div class={["agent-line", line.mark]}>
            <span class="agent-line-number">{line.number}</span>
            <span class="agent-line-text">{line.text}</span>
          </div>
        )}
      </For>
    </div>
  );
}

function ToolSummary(props: { view: ToolView }) {
  return (
    <>
      <span class="agent-tool-verb">{props.view.verb}</span>
      <Show when={props.view.target}>
        <span class="agent-tool-target">{props.view.target}</span>
      </Show>
      <Show when={props.view.extra}>
        <span class="agent-tool-extra">{props.view.extra}</span>
      </Show>
    </>
  );
}

function NestedCall(props: { issue: IssueDetail; call: NestedCallView; userSubject?: string }) {
  const [expanded, setExpanded] = createSignal(false);
  const status = () => callStatus[props.call.status];
  const meta = () => (
    <span class="agent-tool-meta">
      <Show when={props.call.durationMs !== undefined}>
        <span>{duration(props.call.durationMs)}</span>
      </Show>
      <Show when={status()}>
        <span class={["agent-tool-state", props.call.status]}>{status()}</span>
      </Show>
    </span>
  );
  return (
    <li class={["agent-nested-call", props.call.status]}>
      <Show
        when={props.call.entry}
        fallback={
          <div class="agent-tool-head">
            <ToolSummary view={props.call.view} />
            {meta()}
          </div>
        }
      >
        {(entry) => (
          <details onToggle={(event) => setExpanded(event.currentTarget.open)}>
            <summary class="agent-tool-head">
              <ChevronRight size={14} />
              <ToolSummary view={props.call.view} />
              {meta()}
            </summary>
            <Show when={expanded()}>
              <QueryResult entry={entry()} text={resultText(entry())} issueKey={props.issue.id} userSubject={props.userSubject} />
            </Show>
          </details>
        )}
      </Show>
      <Show when={props.call.error}>
        <div class="agent-nested-error">{props.call.error}</div>
      </Show>
    </li>
  );
}

function ToolDetails(props: { issue: IssueDetail; entry: ToolEntry; view: ToolView; userSubject?: string }) {
  const [full, setFull] = createSignal(false);
  const text = createMemo(() => resultText(props.entry));
  const view = () => props.view;
  const images = () => props.entry.result?.content.filter((part): part is ImageContent => part.type === "image") ?? [];
  const file = () => {
    const target = view().file;
    const href = target && resolveIssueFileLink(target.path, props.issue);
    return href && target ? { href, label: target.label } : undefined;
  };
  const terminal = bodyOf(view, "terminal");
  const diff = bodyOf(view, "diff");
  const excerpt = bodyOf(view, "excerpt");
  const plain = createMemo(() => {
    const body = view().body;
    return body.kind === "text" || body.kind === "json" ? body : undefined;
  });
  const failure = bodyOf(view, "error");
  const codemode = bodyOf(view, "codemode");
  return (
    <div class={["agent-tool-body", { full: full() }]}>
      <For each={view().inputs}>
        {(input) =>
          input.folded ? (
            <details class="agent-tool-input">
              <summary>脚本 · {input.text.split("\n").length} 行</summary>
              <pre class="agent-code">{input.text}</pre>
            </details>
          ) : (
            <pre class={["agent-code", "agent-tool-input", input.lang]}>{input.text}</pre>
          )
        }
      </For>
      <Show when={view().message}>
        <p class="agent-tool-message">{view().message}</p>
      </Show>
      <Switch>
        <Match when={terminal()}>
          {(body) => (
            <>
              <Show when={body().output.trim()}>
                <pre class="agent-code agent-terminal">{body().output}</pre>
              </Show>
              <Show when={body().footer && props.entry.status !== "running"}>
                <div class="agent-tool-footer">{body().footer}</div>
              </Show>
            </>
          )}
        </Match>
        <Match when={diff()}>
          {(body) => (
            <Show when={body().lines.length}>
              <Gutter lines={body().lines} />
            </Show>
          )}
        </Match>
        <Match when={excerpt()}>
          {(body) => (
            <>
              <Show when={body().lines.length}>
                <Gutter lines={body().lines} />
              </Show>
              <Show when={body().note}>
                <div class="agent-tool-footer">{body().note}</div>
              </Show>
            </>
          )}
        </Match>
        <Match when={view().body.kind === "table" && (text() || props.entry.result?.queryResult)}>
          <QueryResult entry={props.entry} text={text()} issueKey={props.issue.id} userSubject={props.userSubject} />
        </Match>
        <Match when={plain()}>{(body) => <pre class="agent-code">{body().text}</pre>}</Match>
        <Match when={failure()}>
          {(body) => (
            <div class="agent-tool-error" role="group" aria-label="错误">
              <p>{errorText(body().code)}</p>
              <Show when={body().diagnostics.length}>
                <dl>
                  <For each={body().diagnostics}>
                    {(fact) => (
                      <div>
                        <dt>{fact[0]}</dt>
                        <dd>{fact[1]}</dd>
                      </div>
                    )}
                  </For>
                </dl>
              </Show>
            </div>
          )}
        </Match>
        <Match when={codemode()}>
          {(body) => (
            <>
              <Show when={body().calls.length}>
                <ol class="agent-nested-calls">
                  <For each={body().calls} keyed={(call) => call.id}>
                    {(call) => <NestedCall issue={props.issue} call={call()} userSubject={props.userSubject} />}
                  </For>
                </ol>
              </Show>
              <Show when={body().output}>
                <pre class="agent-code">{body().output}</pre>
              </Show>
            </>
          )}
        </Match>
      </Switch>
      <Show when={props.entry.result?.nestedCalls?.complete === false}>
        <div class="agent-tool-footer">嵌套调用记录不完整</div>
      </Show>
      <For each={images()}>{(image) => <img class="agent-inline-image" src={`data:${image.mimeType};base64,${image.data}`} alt="工具输出图片" />}</For>
      <Show when={file()}>
        {(link) => (
          <a class="agent-tool-file" href={link().href} download>
            {link().label}
          </a>
        )}
      </Show>
      <Show when={!hasOutput(view(), props.entry, text()) && !images().length}>
        <div class="agent-tool-footer">{props.entry.status === "running" ? "等待工具结果…" : "无输出"}</div>
      </Show>
      <Show when={bodyLines(view(), text()) > foldedLines}>
        <button type="button" class="agent-tool-more" onClick={() => setFull((value) => !value)}>
          {full() ? "收起" : "展开全部"}
        </button>
      </Show>
    </div>
  );
}

/**
 * One compact row per call; expanding shows the call's input and its result, mounted only while open. `settled`: the
 * call's round has ended, so a call still marked running never finished (it was aborted or its end was lost).
 */
export function ToolCall(props: { issue: IssueDetail; entry: ToolEntry; settled?: boolean; userSubject?: string }) {
  const [expanded, setExpanded] = createSignal(false);
  const view = createMemo(() => describeTool(props.entry, props.issue.workingDirectory));
  const state = () => (props.entry.status === "running" && props.settled ? "unfinished" : props.entry.status);
  return (
    <details class={["agent-tool", state()]} onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary class="agent-tool-head" aria-label={`工具 ${[view().verb, view().target, view().extra].filter(Boolean).join(" ")}`}>
        <ChevronRight size={14} />
        <ToolSummary view={view()} />
        <span class="agent-tool-meta">
          <For each={view().meta}>{(meta) => <span>{meta}</span>}</For>
          <Show when={props.entry.result?.displayTruncated && !props.entry.result.queryResult}>
            <span title="页面只保留输出开头和结尾，未修改会话原始记录">显示已截断</span>
          </Show>
          <Show when={props.entry.durationMs !== undefined}>
            <span>{duration(props.entry.durationMs)}</span>
          </Show>
          <Show when={state() !== "complete"}>
            <span class={["agent-tool-state", { unfinished: state() === "unfinished" }]}>{state() === "running" ? "执行中" : state() === "unfinished" ? "未完成" : "失败"}</span>
          </Show>
        </span>
      </summary>
      <Show when={expanded()}>
        <ToolDetails issue={props.issue} entry={props.entry} view={view()} userSubject={props.userSubject} />
      </Show>
    </details>
  );
}
