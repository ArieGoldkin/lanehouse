import { onBeforeUpdate, onUpdated, type Ref } from "vue";

// The browser drops the focus of an element that moves in the page: a list gives it back to the same control.
export function keepRowFocus(view: Ref<HTMLElement | undefined>) {
  let before: HTMLElement | undefined;
  onBeforeUpdate(() => {
    const active = document.activeElement;
    before = active instanceof HTMLElement && view.value?.contains(active) ? active : undefined;
  });
  onUpdated(() => {
    if (before?.isConnected && document.activeElement !== before) before.focus({ preventScroll: true });
    before = undefined;
  });
}
