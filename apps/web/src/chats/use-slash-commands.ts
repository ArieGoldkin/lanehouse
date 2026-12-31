import { computed, nextTick, ref, useId, watch, type Ref } from "vue";
import { slashCommandTreatment, type ChatCommandRow } from "@lanehouse/contracts";
import type { CommandCatalogState } from "../runtime.ts";
import { MAX_DRAFT, type Draft } from "./conversation.ts";
import { commandTrigger, rankCommands, selectCommand, type CommandTrigger } from "./slash-commands.ts";

const HELP_COMMAND: ChatCommandRow = { name: "help", description: "Show command help in Lanehouse" };

const CLEAR_COMMAND = { name: "clear", aliases: ["reset", "new"], description: "Start a fresh session with the next message" };

export function useSlashCommands({
  draft, catalog, codex, enabled, editor, request, edited,
}: {
  draft: () => Draft;
  catalog: () => CommandCatalogState;
  // Codex completes a leading skill token and leaves Lanehouse's Claude shortcuts out of the list.
  codex: () => boolean;
  enabled: () => boolean;
  editor: Ref<HTMLTextAreaElement | undefined>;
  request: () => void;
  edited: () => void;
}) {
  const candidate = ref<CommandTrigger & { moved: boolean }>();
  const active = ref(0);
  let dismissed: { start: number; word: string }[] = [];
  let inspectedText: string | undefined;
  let selection = "";
  const listId = useId();
  const middle = computed(() => !!candidate.value && !!draft().text.slice(0, candidate.value.start).trim());
  const matches = computed(() => {
    const rows = catalog()?.rows ?? [];
    const commands = codex() ? rows : middle.value ? rows.filter(({ name }) => !slashCommandTreatment("/" + name + " arg"))
      : [CLEAR_COMMAND, HELP_COMMAND, ...rows];
    return rankCommands(commands, candidate.value?.query ?? "", !middle.value);
  });
  const trigger = computed(() => {
    const match = candidate.value;
    if (!match || (match.moved && (match.end === match.start + 1 || isComplete(match)))) return;
    if (!middle.value || matches.value.total) return match;
  });
  const hint = computed(() => {
    const state = catalog();
    const text = draft().text.trimStart();
    if (!/^\/[\w:-]+[ \t]+$/u.test(text)) return;
    return state?.rows.find(({ name }) => "/" + name === text.trimEnd())?.argumentHint;
  });

  watch([() => candidate.value?.start, () => candidate.value?.query, () => matches.value.rows], () => { active.value = 0; });
  watch([enabled, () => draft().text], ([ready, text]) => {
    if (!ready || text !== inspectedText) candidate.value = undefined;
  });
  watch(enabled, (ready) => {
    const field = editor.value;
    if (ready && field) inspectTextarea(field, true);
  }, { flush: "post" });
  watch(() => !!trigger.value, (open) => {
    const field = editor.value;
    if (!open || !field || field.scrollHeight <= field.clientHeight) return;
    // Measure the wrapped caret line after the menu reduces the editor's height.
    const doc = field.ownerDocument;
    const style = getComputedStyle(field);
    const mirror = doc.createElement("div");
    Object.assign(mirror.style, {
      position: "fixed", visibility: "hidden", boxSizing: "border-box", width: `${field.clientWidth}px`,
      padding: style.padding, font: style.font, whiteSpace: "pre-wrap", overflowWrap: "break-word", tabSize: style.tabSize,
    });
    mirror.textContent = field.value + "\u200b";
    doc.body.append(mirror);
    const caret = doc.createRange();
    caret.setStart(mirror.firstChild!, field.selectionStart);
    caret.setEnd(mirror.firstChild!, field.selectionStart + 1);
    field.scrollTop = caret.getBoundingClientRect().top - mirror.getBoundingClientRect().top - field.clientHeight / 3;
    mirror.remove();
  }, { flush: "post" });
  watch(active, async () => {
    await nextTick();
    const row = matches.value.rows[active.value];
    if (trigger.value && row) document.getElementById(optionId(row.name))?.scrollIntoView({ block: "nearest" });
  });

  function optionId(name: string) { return listId + "-" + encodeURIComponent(name); }

  function isComplete(match: CommandTrigger) {
    const name = draft().text.slice(match.start + 1, match.end).toLowerCase();
    return (!codex() && !middle.value && (name === "clear" || name === "help" || CLEAR_COMMAND.aliases.includes(name))) ||
      catalog()?.rows.some((row) => row.name.toLowerCase() === name);
  }

  function findTrigger(text: string, caret: number) {
    const match = commandTrigger(text, caret);
    if (!match || dismissed.some(({ start }) => start === match.start)) return;
    const inMiddle = !!text.slice(0, match.start).trim();
    const treatment = inMiddle ? undefined : slashCommandTreatment(text);
    if ((inMiddle && codex()) || (treatment && treatment !== "reset")) return;
    return match;
  }

  function updateDismissal(text: string, caret: number) {
    if (!dismissed.length) return;
    const previous = inspectedText ?? text;
    dismissed = dismissed.filter((entry) => {
      const shifted = entry.start + text.length - previous.length;
      // A repeated word pasted farther down is not the dismissed word.
      if (caret <= shifted && previous.slice(entry.start) === text.slice(shifted)) entry.start = shifted;
      return /^\S*/u.exec(text.slice(entry.start))?.[0] === entry.word;
    });
  }

  function fromTextarea(event: Event) {
    const field = event.target as HTMLTextAreaElement;
    const previous = selection;
    selection = field.selectionStart + ":" + field.selectionEnd;
    const input = event as InputEvent;
    if (input.isComposing || event.type === "focus") return;
    if (event.type === "input") {
      const typing = (input.inputType === "insertText" && input.data?.length === 1) || /^deleteContent/.test(input.inputType);
      inspectTextarea(field, true, typing);
    } else if (selection !== previous) inspectTextarea(field);
  }

  function inspectTextarea(element: HTMLTextAreaElement, typing = false, allow = true) {
    if (draft().composing || !element.matches(":focus")) return;
    // Native input runs with the new value even before Vue's model listener.
    const { value: text, selectionStart, selectionEnd } = element;
    updateDismissal(text, selectionStart);
    inspectedText = text;
    const match = allow && enabled() && selectionStart === selectionEnd ? findTrigger(text, selectionStart) : undefined;
    const previous = candidate.value;
    if (!match) {
      candidate.value = undefined;
      return;
    }
    const sameWord = previous?.start === match.start;
    const moved = !typing && (!sameWord || previous.moved);
    if (sameWord && previous.end === match.end && previous.query === match.query && previous.moved === moved) return;
    if (!previous && !codex()) request();
    candidate.value = { ...match, moved };
  }

  function choose(row: ChatCommandRow) {
    const field = editor.value;
    const match = trigger.value;
    if (!field || !match || !enabled()) return;
    const before = field.value;
    const result = selectCommand(before, match, row.name);
    if (result.text.length > MAX_DRAFT) return;
    edited();
    updateDismissal(result.text, result.caret);
    dismissed.push({ start: match.start, word: "/" + row.name });
    inspectedText = result.text;
    candidate.value = undefined;
    field.focus({ preventScroll: true });
    field.setSelectionRange(match.start, before.length - (result.text.length - result.caret));
    // Native insertion keeps the edit in the same undo history as typing.
    field.ownerDocument.execCommand?.("insertText", false, result.text.slice(match.start, result.caret));
    if (field.value !== result.text) field.value = result.text;
    draft().text = result.text;
    field.setSelectionRange(result.caret, result.caret);
  }

  function keydown(event: KeyboardEvent) {
    const current = trigger.value;
    if (event.isComposing || draft().composing || event.keyCode === 229 ||
        event.altKey || event.metaKey || event.ctrlKey) return;
    const { key, shiftKey } = event;
    if (key === "Escape") {
      const field = editor.value;
      if (!field) return;
      const match = current ?? (!enabled() && field.matches(":focus") && field.selectionStart === field.selectionEnd
        ? findTrigger(field.value, field.selectionStart) : undefined);
      if (!match) return;
      if (current) event.preventDefault();
      dismissed.push({ start: match.start, word: field.value.slice(match.start, match.end) });
      candidate.value = undefined;
    } else if (current && !shiftKey && (key === "ArrowDown" || key === "ArrowUp") && matches.value.rows.length) {
      event.preventDefault();
      const count = matches.value.rows.length;
      active.value = (active.value + (key === "ArrowDown" ? 1 : -1) + count) % count;
    } else if (current && !shiftKey && (key === "Enter" || key === "Tab")) {
      const row = matches.value.rows[active.value];
      if (!row) {
        if (key === "Enter") candidate.value = undefined;
        return;
      }
      event.preventDefault();
      if (!event.repeat) choose(row);
    }
  }

  function focusout(event: FocusEvent) {
    const form = event.currentTarget as HTMLElement;
    if (form.contains(event.relatedTarget as Node | null)) return;
    void nextTick(() => {
      if (form.contains(form.ownerDocument.activeElement)) return;
      candidate.value = undefined;
    });
  }

  return { trigger, active, matches, hint, listId, optionId, fromTextarea, inspectTextarea, choose, keydown, focusout };
}
