import { createEffect, createMemo, createSignal, onCleanup, Show, untrack } from "solid-js";

import { Input, Modal, Select } from "../ui";
import { canUseIssueWorkMode } from "../../../domain/contracts";
import { createIssue, type IssueExecutionItem, type IssuePriority, type IssueWorkMode } from "../data/client";
import { useApplicationResources } from "./ApplicationResources";
import { creationProblem, IssueCreationNotice, type CreationProblem } from "./IssueCreationNotice";
import { AttachmentPicker, DescriptionField, RelatedIssueSelect, selectedChoice } from "./IssueForm";
import { errorText } from "./error-text";
import type { IssueListResource } from "./issue-list";
import { availableWorkModes as workModesFor, personLabel, priorityOptions, servicesForWorkMode } from "./model";
import { sharedConfig } from "../../../../issue-pilot.config.ts";

/**
 * The one Issue creation form. Hosts open it through `register`; an identity or role change closes it and
 * discards the draft, and a request from an earlier identity or a disposed host never reports back.
 */
export function CreateIssueDialog(props: {
  userSubject: string;
  /** Related-Issue candidates come from the shared list, which the application stream keeps current. */
  issueList: IssueListResource;
  register: (open: () => void) => void;
  onCreated: (issue: IssueExecutionItem) => void;
}) {
  const { catalog, people, currentUser, peopleError } = useApplicationResources();
  const [createOpen, setCreateOpen] = createSignal(false);
  const [title, setTitle] = createSignal("");
  const [description, setDescription] = createSignal("");
  const [service, setService] = createSignal("");
  const [workMode, setWorkMode] = createSignal<IssueWorkMode>("production_analysis");
  const [priority, setPriority] = createSignal<IssuePriority>("p2");
  const [assigneeSubject, setAssigneeSubject] = createSignal<string | null>(null);
  const [ccSubjects, setCcSubjects] = createSignal<string[]>([]);
  const [relatedIssueKeys, setRelatedIssueKeys] = createSignal<string[]>([]);
  const [attachments, setAttachments] = createSignal<File[]>([]);
  const [saving, setSaving] = createSignal(false);
  const [createError, setCreateError] = createSignal("");
  const [receiptProblem, setReceiptProblem] = createSignal<CreationProblem>();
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
    setDescription("");
    setAttachments([]);
    setRelatedIssueKeys([]);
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
  const availableWorkModes = createMemo(() => workModesFor(currentUser()?.role, catalog().services));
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

  props.register(() => {
    if (!props.userSubject || saving()) return;
    setCreateError("");
    setCreateOpen(true);
  });

  const submitIssue = async () => {
    if (!props.userSubject || receiptProblem() || saving() || !title().trim() || !service()) return;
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
        candidates={props.issueList.items()}
        value={relatedIssueKeys()}
        inputLabel="关联工单"
        onChange={(keys) => {
          if (keys.length > sharedConfig.limits.relatedIssues) setCreateError(`关联工单最多 ${sharedConfig.limits.relatedIssues} 个。`);
          else setRelatedIssueKeys(keys);
        }}
      />
    </label>
  );
  const titleField = (label: string, required = false) => (
    <label>
      {fieldLabel(label, required)}
      <Input aria-label="工单标题" value={title()} onValueChange={setTitle} />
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
        title="新建工单"
        okText="创建"
        cancelText="取消"
        onOk={() => {
          void submitIssue();
        }}
        onCancel={closeCreateIssue}
        confirmLoading={saving()}
        okButtonProps={{ disabled: !title().trim() || !service() }}
      >
        <div class={["create-issue-form", "compact-issue-form", "new-issue-form"]}>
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
