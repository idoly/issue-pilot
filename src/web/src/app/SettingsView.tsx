import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/solid/tabs";
import { GitBranch, HardDrives, Plug, Puzzle, SlidersHorizontal, Users } from "../ui/icons";
import { ApplicationParametersView } from "./ApplicationParameters";
import { ConfigurationView } from "./ConfigurationView";
import { useApplicationResources } from "./ApplicationResources";
import { CapabilitiesView } from "./CapabilitiesView";
import { EndpointConfiguration } from "./EndpointConfiguration";
import { RepositoryManagement } from "./RepositoryManagement";
import { PersonalCredentials } from "./PersonalCredentials";
import { UserManagement } from "./UserManagement";

type SettingsPanel = "users" | "services" | "repositories" | "capabilities" | "endpoints" | "parameters";
const settingsPanels: Array<{ key: SettingsPanel; label: string; icon: typeof Users }> = [
  { key: "users", label: "用户", icon: Users },
  { key: "repositories", label: "仓库", icon: GitBranch },
  { key: "services", label: "服务", icon: HardDrives },
  { key: "capabilities", label: "能力", icon: Puzzle },
  { key: "endpoints", label: "端点", icon: Plug },
  { key: "parameters", label: "参数", icon: SlidersHorizontal },
];
/** onDirtyChange reports unsaved parameter or service edits, which leaving 配置 would discard. */
export function SettingsView(props: { onDirtyChange?: (dirty: boolean) => void } = {}) {
  const { configuration, configurationLoaded, refreshConfiguration } = useApplicationResources();
  let parametersDirty = false;
  let serviceDirty = false;
  let reportedDirty = false;
  const reportDirty = () => {
    const value = parametersDirty || serviceDirty;
    if (value === reportedDirty) return;
    reportedDirty = value;
    props.onDirtyChange?.(value);
  };
  const setParametersDirty = (dirty: boolean) => {
    parametersDirty = dirty;
    reportDirty();
  };
  const setServiceDirty = (dirty: boolean) => {
    serviceDirty = dirty;
    reportDirty();
  };
  const [serviceKey, setServiceKey] = createSignal("");
  const [selectedPanel, setSelectedPanel] = createSignal<SettingsPanel>("users");
  const [visitedPanels, setVisitedPanels] = createSignal<SettingsPanel[]>(["users"]);
  const selectPanel = (panel: SettingsPanel) => {
    setVisitedPanels((current) => (current.includes(panel) ? current : [...current, panel]));
    setSelectedPanel(panel);
  };
  // Users show the shared model group and services need the full configuration. The memo keeps a move between
  // those two panels from requesting it again while the first request is pending or has failed.
  const configurationNeeded = createMemo(() => (selectedPanel() === "users" || selectedPanel() === "services") && !configurationLoaded());
  createEffect(configurationNeeded, (needed) => {
    if (needed) void refreshConfiguration().catch(() => undefined);
  });
  return (
    <Tabs<SettingsPanel>
      render={(attrs) => <main {...attrs} />}
      class="settings-view"
      orientation="vertical"
      value={selectedPanel()}
      onValueChange={(value) => {
        if (value) selectPanel(value);
      }}
    >
      <TabsList class="settings-tabs" aria-label="配置分类">
        <For each={settingsPanels}>
          {(panel) => (
            <TabsTab value={panel.key} class={selectedPanel() === panel.key ? "selected" : ""}>
              <panel.icon size={15} />
              {panel.label}
              <Show when={panel.key === "services" && configurationLoaded()}>
                <span class="settings-tab-count" aria-hidden="true">
                  {configuration().services.length}
                </span>
              </Show>
            </TabsTab>
          )}
        </For>
      </TabsList>
      <Show when={visitedPanels().includes("users")}>
        <TabsPanel class="settings-panel settings-panel-list ip-scrollbar" value="users" keepMounted>
          <PersonalCredentials />
          <UserManagement />
        </TabsPanel>
      </Show>
      <Show when={visitedPanels().includes("capabilities")}>
        <TabsPanel class="settings-panel settings-panel-list ip-scrollbar" value="capabilities" keepMounted>
          <CapabilitiesView />
        </TabsPanel>
      </Show>
      <Show when={visitedPanels().includes("endpoints")}>
        <TabsPanel class="settings-panel settings-panel-page ip-scrollbar" value="endpoints" keepMounted>
          <EndpointConfiguration />
        </TabsPanel>
      </Show>
      <Show when={visitedPanels().includes("repositories")}>
        <TabsPanel class="settings-panel settings-panel-list ip-scrollbar" value="repositories" keepMounted>
          <RepositoryManagement
            onSelectService={(key) => {
              setServiceKey(key);
              selectPanel("services");
            }}
          />
        </TabsPanel>
      </Show>
      <Show when={visitedPanels().includes("parameters")}>
        <TabsPanel class="settings-panel settings-panel-list ip-scrollbar" value="parameters" keepMounted>
          <ApplicationParametersView onDirtyChange={setParametersDirty} />
        </TabsPanel>
      </Show>
      <Show when={visitedPanels().includes("services")}>
        <TabsPanel class="settings-panel settings-panel-split" value="services" keepMounted>
          <ConfigurationView selectedServiceKey={serviceKey()} onSelectService={(key) => setServiceKey(key)} onDirtyChange={setServiceDirty} />
        </TabsPanel>
      </Show>
    </Tabs>
  );
}
