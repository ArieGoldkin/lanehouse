export function readPreference(name: string) {
  try { return window.localStorage.getItem("lanehouse.chats." + name); }
  catch { return null; }
}

export function writePreference(name: string, value: string) {
  try { window.localStorage.setItem("lanehouse.chats." + name, value); }
  catch { /* The preference still applies in the current view. */ }
}

export function removePreference(name: string) {
  try { window.localStorage.removeItem("lanehouse.chats." + name); }
  catch { /* The preference still applies in the current view. */ }
}

export function storedWidth(name: string, fallback: number) {
  const saved = Number(readPreference(name));
  return saved > 0 ? saved : fallback;
}
