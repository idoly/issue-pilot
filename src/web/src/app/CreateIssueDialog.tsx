import { createEffect, createMemo, createSignal, createUniqueId, onCleanup, Show, untrack } from "solid-js";

import { Input, Modal, Select } from "../ui";
import { canUseIssueWorkMode } from "../../../domain/contracts";
import { createIssue, parseVersionName, type IssueDetail, type IssueExecutionItem, type IssuePriority, type IssueWorkMode } from "../data/client";
import { useApplicationResources } from "./ApplicationResources";
import { creationProblem, IssueCreationNotice, type CreationProblem } from "./IssueCreationNotice";
import { AttachmentPicker, DescriptionField, RelatedIssueSelect, selectedChoice } from "./IssueForm";
import { errorText } from "./error-text";
import type { IssueListResource } from "./issue-list";
import { availableWorkModes as workModesFor, personLabel, priorityOptions, servicesForWorkMode } from "./model";
import { sharedConfig } from "../../../../issue-pilot.config.ts";

/** What the dialog creates besides an ordinary Issue: a version's main Issue, or a child within the version's services. */
export type CreateIssuePreset = { kind: "version" } | { kind: "child"; parent: IssueExecutionItem | IssueDetail; serviceKeys: string[] };

const dialogTitles = { issue: "新建工单", version: "新建版本", child: "新建子工单" } as const;
const childWorkModes: readonly IssueWorkMode[] = ["development_fix", "development_feature"];

/** A different preset starts from an empty draft; reopening the same one keeps the unsent draft. */
const presetKey = (preset: CreateIssuePreset | undefined) => (!preset ? "issue" : preset.kind === "version" ? "version" : `child:${preset.parent.id}`);

type DeployedService = { key: string; deployments: ReadonlyArray<{ environmentKey: string }> };
function servicesForPreset<T extends DeployedService>(services: readonly T[], workMode: IssueWorkMode, preset: CreateIssuePreset | undefined): T[] {
  const deployed = servicesForWorkMode(services, workMode);
  return preset?.kind === "child" ? deployed.filter((service) => preset.serviceKeys.includes(service.key)) : deployed;
}

/**
 * The one Issue creation form. Hosts open it through `register`; an identity or role change closes it and
 * discards the draft, and a request from an earlier identity or a disposed host never reports back.
 */
export function CreateIssueDialog(props: {
  userSubject: string;
  /** Related-Issue and dependency candidates come from the shared list, which the application stream keeps current. */
  issueList: IssueListResource;
  register: (open: (preset?: CreateIssuePreset) => void) => void;
  onCreated: (issue: IssueExecutionItem) => void;
}) {
  const { catalog, people, currentUser, peopleError } = useApplicationResources();
  const versionErrorId = createUniqueId();
  const [createOpen, setCreateOpen] = createSignal(false);
  const [preset, setPreset] = createSignal<CreateIssuePreset>();
  const [title, setTitle] = createSignal("");
  const [titleFollowsVersion, setTitleFollowsVersion] = createSignal(true);
  const [versionDraft, setVersionDraft] = createSignal("");
  const [description, setDescription] = createSignal("");
  const [service, setService] = createSignal("");
  const [workMode, setWorkMode] = createSignal<IssueWorkMode>("production_analysis");
  const [priority, setPriority] = createSignal<IssuePriority>("p2");
  const [assigneeSubject, setAssigneeSubject] = createSignal<string | null>(null);
  const [ccSubjects, setCcSubjects] = createSignal<string[]>([]);
  const [relatedIssueKeys, setRelatedIssueKeys] = createSignal<string[]>([]);
  const [dependencyIssueKeys, setDependencyIssueKeys] = createSignal<string[]>([]);
  const [attachments, setAttachments] = createSignal<File[]>([]);
  const [saving, setSaving] = createSignal(false);
  const [createError, setCreateError] = createSignal("");
  const [receiptProblem, setReceiptProblem] = createSignal<CreationProblem>();
  const childParent = () => {
    const current = preset();
    return current?.kind === "child" ? current.parent : undefined;
  };
  const versionPreset = () => preset()?.kind === "version";
  const versionName = () => parseVersionName(versionDraft());
  const versionNameError = () => versionPreset() && versionDraft().trim() !== "" && !versionName();
  // References and dependencies are disjoint sets that share the related-Issue limit.
  const relatedCandidates = createMemo(() => props.issueList.items().filter((candidate) => !dependencyIssueKeys().includes(candidate.id)));
  const dependencyCandidates = createMemo(() => {
    const parent = childParent();
    return parent ? props.issueList.items().filter((candidate) => candidate.parentId === parent.id && !relatedIssueKeys().includes(candidate.id)) : [];
  });
  const relationLimitExceeded = (related: number, dependencies: number) => {
    if (related + dependencies <= sharedConfig.limits.relatedIssues) return false;
    setCreateError(`关联工单最多 ${sharedConfig.limits.relatedIssues} 个。`);
    return true;
  };
  createEffect(
    () => ({ createOpen: createOpen(), subject: props.userSubject }),
    ({ createOpen, subject }) => {
      if (subject && !createOpen) setAssigneeSubject(subject);
    },
  );
  let contextGeneration = 0;
  onCleanup(() => {
    contextGeneration++;
  });
  const closeCreateIssue = () => {
    setCreateOpen(false);
    setReceiptProblem(undefined);
  };
  const clearCreatedDraft = () => {
    setTitle("");
    setTitleFollowsVersion(true);
    setVersionDraft("");
    setDescription("");
    setAttachments([]);
    setRelatedIssueKeys([]);
    setDependencyIssueKeys([]);
  };
  createEffect(
    () => ({ subject: props.userSubject, role: currentUser()?.role }),
    (context, previous) => {
      if (!previous || (context.subject === previous.subject && context.role === previous.role)) return;
      contextGeneration++;
      closeCreateIssue();
      setSaving(false);
      setCreateError("");
      clearCreatedDraft();
      setPriority("p2");
      setAssigneeSubject(context.subject || null);
      setCcSubjects([]);
    },
  );
  const availableWorkModes = createMemo(() => {
    const current = preset();
    return workModesFor(currentUser()?.role, catalog().services).filter(({ value }) => {
      // A version's main Issue plans from production; its children make the changes.
      if (current?.kind === "version") return value === "production_analysis";
      if (current?.kind === "child") return childWorkModes.includes(value) && servicesForPreset(catalog().services, value, current).length > 0;
      return true;
    });
  });
  const availableServices = createMemo(() => servicesForPreset(catalog().services, workMode(), preset()));
  createEffect(
    () => ({ currentMode: workMode(), modes: availableWorkModes(), services: catalog().services, people: people(), preset: preset() }),
    ({ currentMode, modes, services, people, preset }) => {
      const selectedMode = modes.some(({ value }) => value === currentMode) ? currentMode : (modes[0]?.value ?? "production_analysis");
      if (selectedMode !== currentMode) setWorkMode(selectedMode);
      // The assignee list is filtered by work mode; drop a selection the new mode no longer allows.
      const assignee = people.find((person) => person.subject === untrack(assigneeSubject));
      if (assignee && !canUseIssueWorkMode(assignee.role, selectedMode)) setAssigneeSubject(null);
      const compatibleServices = servicesForPreset(services, selectedMode, preset);
      setService((current) => (compatibleServices.some((candidate) => candidate.key === current) ? current : (compatibleServices[0]?.key ?? "")));
    },
  );

  // Opening is an event: a new preset starts its own draft before the first render shows it.
  props.register((next) => {
    if (!props.userSubject || saving()) return;
    if (presetKey(next) !== presetKey(preset())) {
      clearCreatedDraft();
      setWorkMode("production_analysis");
      if (next?.kind === "child") setService(next.serviceKeys[0] ?? "");
    }
    setPreset(next);
    setCreateError("");
    setCreateOpen(true);
  });

  const changeVersionName = (value: string) => {
    setVersionDraft(value);
    if (titleFollowsVersion()) setTitle(value.trim());
  };
  const changeTitle = (value: string) => {
    setTitle(value);
    // The title follows the version name until the user writes a different one.
    setTitleFollowsVersion(value === "" || value === versionDraft().trim());
  };
  const submitIssue = async () => {
    const current = preset();
    const version = current?.kind === "version" ? versionName() : null;
    if (!props.userSubject || receiptProblem() || saving() || !title().trim() || !service() || (current?.kind === "version" && !version)) return;
    const owner = contextGeneration;
    setSaving(true);
    setCreateError("");
    try {
      const issue = await createIssue(
        {
          title: title().trim(),
          description: description().trim(),
          priority: priority(),
          workMode: workMode(),
          assigneeSubject: assigneeSubject(),
          ccSubjects: ccSubjects(),
          serviceKey: service(),
          relatedIssueKeys: relatedIssueKeys(),
          ...(version ? { versionName: version } : {}),
          ...(current?.kind === "child" ? { parentIssueKey: current.parent.id, dependencyIssueKeys: dependencyIssueKeys() } : {}),
        },
        attachments(),
      );
      if (owner !== contextGeneration) return;
      props.onCreated(issue);
      closeCreateIssue();
      clearCreatedDraft();
    } catch (error) {
      if (owner !== contextGeneration) return;
      const problem = creationProblem(error);
      if (!problem) setCreateError(errorText(error));
      else {
        setReceiptProblem(problem);
        if (problem !== "unknown") clearCreatedDraft();
        void props.issueList.refresh();
      }
    } finally {
      if (owner === contextGeneration) setSaving(false);
    }
  };
  return (
    <>
      <Modal
        open={createOpen() && !receiptProblem()}
        title={dialogTitles[preset()?.kind ?? "issue"]}
        okText="创建"
        cancelText="取消"
        onOk={() => {
          void submitIssue();
        }}
        onCancel={closeCreateIssue}
        confirmLoading={saving()}
        okButtonProps={{ disabled: !title().trim() || !service() || (versionPreset() && !versionName()) }}
      >
        <div class="create-issue-form compact-issue-form new-issue-form">
          {/* A version's main Issue always plans from production, so it offers no choice. */}
          <Show when={!versionPreset()}>
            <label>
              <span>处理方式</span>
              <Select
                aria-label="工单处理方式"
                value={workMode()}
                onChange={(value) => {
                  const selected = selectedChoice(
                    value,
                    availableWorkModes().map((option) => option.value),
                  );
                  if (selected) setWorkMode(selected);
                }}
                options={availableWorkModes()}
              />
            </label>
          </Show>
          <label>
            <span>入口服务</span>
            <Select
              aria-label="工单服务"
              value={service()}
              onChange={(value) => {
                const selected = selectedChoice(
                  value,
                  availableServices().map((item) => item.key),
                );
                if (selected) setService(selected);
              }}
              options={availableServices().map((item) => ({ value: item.key, label: item.name }))}
            />
          </label>
          <label>
            <span>优先级</span>
            <Select
              aria-label="工单优先级"
              value={priority()}
              onChange={(value) => {
                const selected = selectedChoice(
                  value,
                  priorityOptions.map((option) => option.value),
                );
                if (selected) setPriority(selected);
              }}
              options={priorityOptions}
            />
          </label>
          <label>
            <span>处理人</span>
            <Select
              aria-label="工单处理人"
              value={assigneeSubject() ?? undefined}
              allowClear
              onClear={() => setAssigneeSubject(null)}
              onChange={(value) => {
                if (typeof value === "string" && value) setAssigneeSubject(value);
              }}
              options={people()
                .filter((person) => canUseIssueWorkMode(person.role, workMode()))
                .map((person) => ({ value: person.subject, label: personLabel(person) }))}
            />
          </label>
          <label>
            <span>抄送人</span>
            <div class="multi-select-trigger">
              <Select
                mode="multiple"
                aria-label="工单抄送人"
                value={ccSubjects()}
                onChange={setCcSubjects}
                options={people()
                  .filter((person) => person.subject !== assigneeSubject())
                  .map((person) => ({ value: person.subject, label: personLabel(person) }))}
              />
            </div>
          </label>
          <label>
            <span>关联工单（{relatedCandidates().length} 个）</span>
            <RelatedIssueSelect
              candidates={relatedCandidates()}
              value={relatedIssueKeys()}
              inputLabel="关联工单"
              onChange={(keys) => {
                if (!relationLimitExceeded(keys.length, dependencyIssueKeys().length)) setRelatedIssueKeys(keys);
              }}
            />
          </label>
          <Show when={versionPreset()}>
            <label>
              <span>版本号</span>
              <Input
                aria-label="版本号"
                placeholder="例如 v8.6.0，版本分支为 dev-<版本号>"
                aria-invalid={versionNameError() ? "true" : undefined}
                aria-describedby={versionNameError() ? versionErrorId : undefined}
                value={versionDraft()}
                onValueChange={changeVersionName}
              />
              <Show when={versionNameError()}>
                <small id={versionErrorId} class="create-field-error">
                  {errorText("invalid_version_name")}
                </small>
              </Show>
            </label>
          </Show>
          <Show when={childParent()}>
            {(parent) => (
              <>
                <div class="create-issue-parent">
                  <span>所属版本</span>
                  <strong>{parent().versionName ?? parent().title}</strong>
                  <small class="issue-key">{parent().id}</small>
                </div>
                <label>
                  <span>依赖（同版本子工单，{dependencyCandidates().length} 个可选）</span>
                  <RelatedIssueSelect
                    candidates={dependencyCandidates()}
                    value={dependencyIssueKeys()}
                    inputLabel="依赖工单"
                    onChange={(keys) => {
                      if (!relationLimitExceeded(relatedIssueKeys().length, keys.length)) setDependencyIssueKeys(keys);
                    }}
                  />
                </label>
              </>
            )}
          </Show>
          <label>
            <span>标题</span>
            <Input aria-label="工单标题" value={title()} onValueChange={changeTitle} />
          </label>
          <DescriptionField value={description} inputLabel="工单描述" expandLabel="放大工单描述" onChange={(value) => setDescription(value)} />
          <AttachmentPicker files={attachments} inputLabel="选择附件" onFilesChange={(files) => setAttachments(files)} onError={(message) => setCreateError(message)} />
          <Show when={createError() || peopleError()}>
            <div class="create-error" role="alert">
              {createError() || peopleError()}
            </div>
          </Show>
        </div>
      </Modal>
      <IssueCreationNotice problem={receiptProblem()} onClose={closeCreateIssue} />
    </>
  );
}
