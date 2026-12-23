export function ownsTextInput(target: EventTarget | null) {
  return !!(target as Element | null)?.closest?.(
    ".terminal-view, input, textarea, select, [contenteditable]:not([contenteditable=false]), [role=textbox]",
  );
}

export function shortcutAvailable(event: KeyboardEvent) {
  return !event.defaultPrevented && !event.isComposing && event.keyCode !== 229 && !ownsTextInput(event.target);
}

/** The ] key, for the work panel: never while typing, in a menu or a dialog, or with a modifier held. */
export function panelShortcut(event: KeyboardEvent) {
  const { key: pressed, target } = event;
  return pressed === "]" && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && shortcutAvailable(event) &&
    !(target as Element | null)?.closest?.("[role=menu], [role=listbox], [role=dialog], [role=alertdialog], dialog");
}

export function focusCheckedMenuItem(event: Event) {
  const current = (event.target as HTMLElement).querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]');
  if (!current) return;
  event.preventDefault();
  current.focus({ preventScroll: true });
}

export function guardMenuKeys(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) event.stopPropagation();
  else if (event.repeat && (event.key === "Enter" || event.key === " ")) {
    event.preventDefault();
    event.stopPropagation();
  }
}
