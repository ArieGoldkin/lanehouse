import { computed, nextTick, ref, watch, type Ref } from "vue";
import { slashCommandTreatment, type ChatCommandRow } from "@lanehouse/contracts";
import type { CommandCatalogState } from "../runtime.ts";
import { MAX_DRAFT, type Draft } from "./conversation.ts";
import { commandTrigger, rankCommands, selectCommand, type CommandTrigger } from "./slash-commands.ts";

const HELP_COMMAND: ChatCommandRow = { name: "help", description: "Show command help in Lanehouse" };

const CLEAR_COMMAND = { name: "clear", aliases: ["reset", "new"], description: "Start a fresh session with the next message" };

export function useSlashCommands({
  draft, catalog, codex, enabled, editor, request, edited, submit,
}: {
  draft: () => Draft;
  catalog: () => CommandCatalogState;
  // A Codex chat has no commands here, neither Claude's nor Lanehouse's /clear and /help.
  codex: () => boolean;
  enabled: () => boolean;
  editor: Ref<HTMLTextAreaElement | undefined>;
  request: (refresh?: boolean) => void;
  edited: () => void;
  submit: () => void;
}) {
  const combo = ref<HTMLInputElement>();
  const trigger = ref<CommandTrigger>();
  const active = ref(0);
  const dismissed = ref<string>();
  const composing = ref(false);
  const listId = "composer-commands";
  const matches = computed(() => {
    const rows = codex() ? [] : [CLEAR_COMMAND, HELP_COMMAND, ...(catalog()?.rows ?? [])];
    return rankCommands(rows, trigger.value?.query ?? "");
  });
  const hint = computed(() => {
    const state = catalog();
    const text = draft().text.trimStart();
    if (!/^\/[\w:-]+[ \t]+$/u.test(text)) return;
    return state?.rows.find(({ name }) => "/" + name === text.trimEnd())?.argumentHint;
  });

  watch([() => trigger.value?.query, () => matches.value.rows], () => { active.value = 0; });
  watch(enabled, (ready) => {
    if (ready || !trigger.value) return;
    const focused = combo.value?.matches(":focus");
    const caret = absoluteCaret();
    if (focused && !composing.value) restore(caret);
    else trigger.value = undefined;
  });
  watch(active, async () => {
    await nextTick();
    const row = matches.value.rows[active.value];
    if (trigger.value && row) document.getElementById(optionId(row.name))?.scrollIntoView({ block: "nearest" });
  });

  function optionId(name: string) { return listId + "-" + encodeURIComponent(name); }

  function absoluteCaret() {
    return (trigger.value?.start ?? 0) + (combo.value?.selectionStart ?? 0);
  }

  function focusInput(caret: number) {
    void nextTick(() => {
      combo.value?.focus({ preventScroll: true });
      const offset = caret - (trigger.value?.start ?? 0);
      combo.value?.setSelectionRange(offset, offset);
    });
  }

  function inspect(text: string, caret: number, fromEditor = true) {
    if (dismissed.value !== text) dismissed.value = undefined;
    const treatment = slashCommandTreatment(text);
    const match = enabled() && !composing.value && dismissed.value !== text && (!treatment || treatment === "reset")
      ? commandTrigger(text, caret) : undefined;
    if (!match) {
      if (trigger.value) restore(caret);
      return;
    }
    const opening = !trigger.value;
    trigger.value = match;
    if (opening) {
      if (!codex()) request();
      if (fromEditor) focusInput(caret);
    }
  }

  function fromTextarea(event: Event) {
    const element = event.target as HTMLTextAreaElement;
    if (!(event as InputEvent).isComposing) inspectTextarea(element);
  }

  function inspectTextarea(element: HTMLTextAreaElement) {
    if (draft().composing || !element.matches(":focus")) return;
    // Native input runs with the new value even before Vue's model listener.
    inspect(element.value, element.selectionStart);
  }

  function fromInput(event: Event) {
    if (composing.value || (event as InputEvent).isComposing) return;
    const element = event.target as HTMLInputElement;
    const current = trigger.value;
    if (!current) return;
    const next = draft().text.slice(0, current.start) + element.value + draft().text.slice(current.end);
    if (next !== draft().text) edited();
    draft().text = next;
    inspect(next, current.start + (element.selectionStart ?? element.value.length), false);
  }

  function restore(caret: number) {
    trigger.value = undefined;
    composing.value = false;
    void nextTick(() => {
      editor.value?.focus({ preventScroll: true });
      editor.value?.setSelectionRange(caret, caret);
    });
  }

  function choose(row: ChatCommandRow) {
    if (!trigger.value || !enabled() || composing.value) return;
    const result = selectCommand(draft().text, trigger.value, row.name);
    if (result.text.length > MAX_DRAFT) return;
    edited();
    draft().text = result.text;
    restore(result.caret);
  }

  function keydown(event: KeyboardEvent) {
    const current = trigger.value;
    if (!current || event.isComposing || composing.value || event.keyCode === 229 ||
        event.altKey || event.metaKey || event.ctrlKey) return;
    const { key, shiftKey } = event;
    if (key === "Escape") {
      event.preventDefault();
      dismissed.value = draft().text;
      restore(absoluteCaret());
    } else if ((key === "ArrowDown" || key === "ArrowUp") && matches.value.rows.length) {
      event.preventDefault();
      const count = matches.value.rows.length;
      active.value = (active.value + (key === "ArrowDown" ? 1 : -1) + count) % count;
    } else if (key === "Enter" && shiftKey) {
      event.preventDefault();
      const start = absoluteCaret();
      const end = current.start + (combo.value?.selectionEnd ?? 0);
      if (draft().text.length < MAX_DRAFT) draft().text = draft().text.slice(0, start) + "\n" + draft().text.slice(end);
      restore(start + 1);
    } else if (!shiftKey && (key === "Enter" || key === "Tab")) {
      const row = matches.value.rows[active.value];
      if (row || key === "Enter") event.preventDefault();
      if (event.repeat) return;
      if (row) choose(row);
      else if (key === "Enter") {
        restore(current.end);
        submit();
      }
    }
  }

  const leadingTokenEnd = computed(() => /^\s*\/[\w:-]*(?=\s|$)/u.exec(draft().text)?.[0].length);
  const canOpen = computed(() => !draft().text.trim() ||
    (leadingTokenEnd.value !== undefined && !slashCommandTreatment(draft().text)));

  function open() {
    if (!enabled() || !canOpen.value) return;
    const text = draft().text;
    const end = leadingTokenEnd.value;
    if (end !== undefined && !slashCommandTreatment(text)) {
      dismissed.value = undefined;
      inspect(text, end);
      focusInput(end);
    } else if (!text.trim()) {
      edited();
      draft().text = "/";
      dismissed.value = undefined;
      inspect("/", 1);
    }
  }

  function focusout(event: FocusEvent) {
    const form = event.currentTarget as HTMLElement;
    if (form.contains(event.relatedTarget as Node | null)) return;
    void nextTick(() => {
      if (form.contains(form.ownerDocument.activeElement)) return;
      trigger.value = undefined;
      composing.value = false;
    });
  }

  return { combo, trigger, active, matches, hint, listId, optionId, fromTextarea, inspectTextarea, fromInput,
    choose, keydown, open, canOpen, focusout,
    commitComposition(event: CompositionEvent) { composing.value = false; fromInput(event); },
    startComposition() { composing.value = true; }, composing,
  };
}
