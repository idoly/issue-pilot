import { Popover, PopoverContent, PopoverTrigger } from "@ui-sdk/solid/popover";
import { usePreference } from "@ui-sdk/solid/preferences";
import { createSignal, For, onFlush, Show } from "solid-js";

import { ChevronDown } from "../ui/icons";
import { brand, brands, colorScheme, colorSchemes } from "../ui/preferences";
import { useApplicationResources } from "./ApplicationResources";

/**
 * The header's account panel: who is acting, and how the application looks. Identity switching keeps
 * the caller's navigation guards; appearance is a per-browser preference applied through <html>.
 */
export function AccountMenu(props: { onSwitchUser: (subject: string) => void }) {
  const { currentUser, people, identityLocked } = useApplicationResources();
  const scheme = usePreference(colorScheme);
  const accent = usePreference(brand);
  const name = () => currentUser()?.name || currentUser()?.subject || "本地用户";
  const [open, setOpen] = createSignal(false, { ownedWrite: true });
  let panel: HTMLDivElement | undefined;
  return (
    <Popover
      open={open()}
      onOpenChange={setOpen}
      onOpenChangeComplete={(opened) => {
        // Initial focus does not scroll; bring the acting person into the list's view.
        if (opened) panel?.querySelector('.account-people [aria-checked="true"]')?.scrollIntoView({ block: "nearest" });
      }}
    >
      <PopoverTrigger class="account-trigger" aria-label="账户与外观" title={`${name()} · ${currentUser()?.email ?? ""}`}>
        <span class="account-avatar" aria-hidden="true">
          {name().slice(0, 1)}
        </span>
        <span class="account-name">{name()}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </PopoverTrigger>
      {/* Start on the current choice: the acting person when switching is offered, otherwise the color scheme. */}
      <PopoverContent class="account-panel" ref={(element) => (panel = element)} side="bottom" align="end" sideOffset={6} initialFocus='[role="radio"][aria-checked="true"]'>
        <div class="account-who">
          <strong>{name()}</strong>
          <span>{currentUser()?.email ?? ""}</span>
        </div>
        {/* Behind a trusted gateway the identity is fixed; offering a switcher would diverge from the server. */}
        <Show when={!identityLocked()}>
          <section class="account-section" aria-labelledby="account-identity-title">
            <h3 id="account-identity-title">切换身份</h3>
            <div class="account-people" role="radiogroup" aria-label="当前用户">
              <For each={people()}>
                {(person) => (
                  <button
                    type="button"
                    role="radio"
                    aria-checked={person.subject === currentUser()?.subject ? "true" : "false"}
                    onClick={() => {
                      if (person.subject === currentUser()?.subject) return;
                      // Close on its own frame so the switch's async work does not hold the panel open.
                      onFlush(() => setOpen(false));
                      props.onSwitchUser(person.subject);
                    }}
                  >
                    <span class="account-avatar small" aria-hidden="true">
                      {person.name.slice(0, 1)}
                    </span>
                    <span class="account-person">
                      <span>{person.name}</span>
                      <small>{person.email}</small>
                    </span>
                  </button>
                )}
              </For>
            </div>
          </section>
        </Show>
        <section class="account-section" aria-labelledby="account-scheme-title">
          <h3 id="account-scheme-title">外观</h3>
          <div class="account-schemes" role="radiogroup" aria-label="颜色主题">
            <For each={colorSchemes}>
              {(option) => (
                <button type="button" role="radio" aria-checked={scheme().value === option.value ? "true" : "false"} onClick={() => colorScheme.set(option.value)}>
                  {option.label}
                </button>
              )}
            </For>
          </div>
        </section>
        <section class="account-section" aria-labelledby="account-brand-title">
          <h3 id="account-brand-title">品牌色</h3>
          <div class="account-brands" role="radiogroup" aria-label="品牌色">
            <For each={brands}>
              {(option) => (
                <button type="button" role="radio" aria-checked={accent().value === option.value ? "true" : "false"} title={option.label} onClick={() => brand.set(option.value)}>
                  <i data-brand-swatch={option.value} aria-hidden="true" />
                  <span>{option.label}</span>
                </button>
              )}
            </For>
          </div>
        </section>
      </PopoverContent>
    </Popover>
  );
}
