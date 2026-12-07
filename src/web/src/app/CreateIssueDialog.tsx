import { createEffect, createMemo, createSignal, createUniqueId, onCleanup, Show, untrack } from "solid-js";

import { Input, Modal, Segmented, Select } from "../ui";
import { canUseIssueWorkMode } from "../../../domain/contracts";
import { createIssue, parseVersionName, type IssueDetail, type IssueExecutionItem, type IssuePriority, type IssueWorkMode } from "../data/client";
import { useApplicationResources } from "./ApplicationResources";
import { creationProblem, IssueCreationNotice, type CreationProblem } from "./IssueCreationNotice";
import { AttachmentPicker, DescriptionField, RelatedIssueSelect, selectedChoice } from "./IssueForm";
import { errorText } from "./error-text";
import type { IssueListResource } from "./issue-list";
import { availableWorkModes as workModesFor, personLabel, priorityOptions, servicesForWorkMode, typeLabel } from "./model";
import { sharedConfig } from "../../../../issue-pilot.config.ts";

/** What the dialog creates besides an ordinary Issue: a version's main Issue, or one of its children. */
export type CreateIssuePreset = { kind: "version" } | { kind: "child"; parent: IssueExecutionItem | IssueDetail };

const dialogTitles = { issue: "新建工单", version: "新建版本", child: "新建子工单" } as const;
/** A child is a feature or a defect of its version; the work mode follows. */
const childTypes = [
  { value: "development_feature", label: typeLabel.feature_development },
  { value: "development_fix", label: typeLabel.defect_fix },
] as const satisfies ReadonlyArray<{ value: IssueWorkMode; label: string }>;
const childWorkModes: readonly IssueWorkMode[] = childTypes.map(({ value }) => value);

/** A different preset starts from an empty draft; reopening the same one keeps the unsent draft. */
const presetKey = (preset: CreateIssuePreset | undefined) => (!preset ? "issue" : preset.kind === "version" ? "version" : `child:${preset.parent.id}`);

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
  // A child always names who develops it: the owner's SSH key and identity later push its merges.
  const missingAssignee = () => preset()?.kind === "child" && !assigneeSubject();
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
      if (current?.kind === "child") return childWorkModes.includes(value);
      return true;
    });
  });
  const availableServices = createMemo(() => servicesForWorkMode(catalog().services, workMode()));
  createEffect(
    () => ({ currentMode: workMode(), modes: availableWorkModes(), services: catalog().services, people: people() }),
    ({ currentMode, modes, services, people }) => {
      const selectedMode = modes.some(({ value }) => value === currentMode) ? currentMode : (modes[0]?.value ?? "production_analysis");
      if (selectedMode !== currentMode) setWorkMode(selectedMode);
      // The assignee list is filtered by work mode; drop a selection the new mode no longer allows.
      const assignee = people.find((person) => person.subject === untrack(assigneeSubject));
      if (assignee && !canUseIssueWorkMode(assignee.role, selectedMode)) setAssigneeSubject(null);
      const compatibleServices = servicesForWorkMode(services, selectedMode);
      setService((current) => (compatibleServices.some((candidate) => candidate.key === current) ? current : (compatibleServices[0]?.key ?? "")));
    },
  );

  // Opening is an event: a new preset starts its own draft before the first render shows it.
  props.register((next) => {
    if (!props.userSubject || saving()) return;
    if (presetKey(next) !== presetKey(preset())) {
      clearCreatedDraft();
      // A version plans from production; a child starts as a feature.
      setWorkMode(next?.kind === "child" ? "development_feature" : "production_analysis");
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
    if (!props.userSubject || receiptProblem() || saving() || !title().trim() || !service() || (current?.kind === "version" && !version) || missingAssignee()) return;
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
      }
    } finally {
      if (owner === contextGeneration) setSaving(false);
    }
  };
  // Each preset lays out the same fields in its own order; these render one field each. Presets mark required fields.
  const fieldLabel = (label: string, required = false) => (
    <span>
      {label}
      <Show when={required}>
        <span class="create-required" aria-hidden="true">
          *
        </span>
      </Show>
    </span>
  );
  const serviceField = (label: string, required = false) => (
    <label>
      {fieldLabel(label, required)}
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
  );
  const priorityField = () => (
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
  );
  const assigneeField = (label: string, required = false) => (
    <label>
      {fieldLabel(label, required)}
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
  );
  const ccField = () => (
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
  );
  const relatedField = () => (
    <label>
      <span>关联工单（最多 {sharedConfig.limits.relatedIssues} 个）</span>
      <RelatedIssueSelect
        candidates={relatedCandidates()}
        value={relatedIssueKeys()}
        inputLabel="关联工单"
        onChange={(keys) => {
          if (!relationLimitExceeded(keys.length, dependencyIssueKeys().length)) setRelatedIssueKeys(keys);
        }}
      />
    </label>
  );
  const versionField = () => (
    <label>
      {fieldLabel("版本号", true)}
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
  );
  const titleField = (label: string, required = false) => (
    <label>
      {fieldLabel(label, required)}
      <Input aria-label="工单标题" value={title()} onValueChange={changeTitle} />
    </label>
  );
  const descriptionField = (label: string, inputLabel: string) => (
    <DescriptionField value={description} label={label} inputLabel={inputLabel} expandLabel={`放大${inputLabel}`} onChange={(value) => setDescription(value)} />
  );
  const attachmentField = () => <AttachmentPicker files={attachments} inputLabel="选择附件" onFilesChange={(files) => setAttachments(files)} onError={(message) => setCreateError(message)} />;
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
        okButtonProps={{ disabled: !title().trim() || !service() || (versionPreset() && !versionName()) || missingAssignee() }}
      >
        <div class={["create-issue-form", "compact-issue-form", "new-issue-form"]}>
          <Show when={preset()?.kind === "version"}>
            <div class="create-pair">
              {versionField()}
              {serviceField("入口服务", true)}
            </div>
            <div class="create-pair">{assigneeField("处理人")}</div>
            {descriptionField("说明", "版本说明")}
            {attachmentField()}
            <details class="create-more">
              <summary>更多</summary>
              <div class="create-more-fields">
                {titleField("标题")}
                {priorityField()}
                {ccField()}
                {relatedField()}
              </div>
            </details>
          </Show>
          <Show when={childParent()}>
            {(parent) => (
              <>
                <div class="create-issue-parent">
                  <span>所属版本</span>
                  <strong>{parent().versionName ?? parent().title}</strong>
                  <small class="issue-key">{parent().id}</small>
                </div>
                <div class="create-pair">
                  <div class="create-field">
                    <span>类型</span>
                    <Segmented
                      aria-label="子工单类型"
                      value={childWorkModes.includes(workMode()) ? workMode() : "development_feature"}
                      options={childTypes.filter(({ value }) => availableWorkModes().some((mode) => mode.value === value))}
                      onChange={(value) => setWorkMode(value)}
                    />
                  </div>
                  {serviceField("服务", true)}
                </div>
                {titleField("标题", true)}
                {descriptionField("描述", "工单描述")}
                <div class="create-pair">
                  {assigneeField("处理人", true)}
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
                </div>
                {attachmentField()}
                <details class="create-more">
                  <summary>更多</summary>
                  <div class="create-more-fields">
                    {priorityField()}
                    {ccField()}
                    {relatedField()}
                  </div>
                </details>
              </>
            )}
          </Show>
          <Show when={!preset()}>
            {titleField("标题", true)}
            {descriptionField("描述", "工单描述")}
            <div class="create-pair">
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
              {serviceField("入口服务", true)}
            </div>
            <div class="create-pair">
              {priorityField()}
              {assigneeField("处理人")}
            </div>
            <div class="create-pair">
              {ccField()}
              {relatedField()}
            </div>
            {attachmentField()}
          </Show>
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
