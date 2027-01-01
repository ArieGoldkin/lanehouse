<script setup lang="ts">
import { useId } from "vue";
import { DialogContent, DialogOverlay, DialogTitle } from "reka-ui";
import { X } from "lucide-vue-next";
import Dialog from "./ui/Dialog.vue";
import { PALETTES, THEMES, paletteWord, themeWord, type PaletteChoice, type ThemeChoice } from "./theme.ts";

defineProps<{ open: boolean; theme: ThemeChoice; palette: PaletteChoice; notificationSupport: boolean; notifications: boolean;
  connection: string; signOutDisabled: boolean; signOutError: string; reload: boolean; appVersion?: string;
  updatesEnabled?: boolean; updatesDisabled: boolean; updatesError: string }>();
const emit = defineEmits<{ dismiss: []; theme: [ThemeChoice]; palette: [PaletteChoice]; notifications: []; signOut: []; reload: []; updates: [boolean] }>();
const id = useId();
</script>

<template>
  <Dialog :open="open" @update:open="(open) => { if (!open) emit('dismiss'); }">
    <DialogOverlay class="settings-backdrop" />
    <DialogContent class="settings-dialog" :aria-describedby="undefined" @close-auto-focus.prevent>
      <header>
        <DialogTitle as="h2">Settings</DialogTitle>
        <button class="chats-ghost" type="button" aria-label="Close Settings" title="Close Settings" @click="emit('dismiss')">
          <X :size="16" aria-hidden="true" />
        </button>
      </header>
      <section aria-label="Appearance">
        <h3>Appearance</h3>
        <div class="settings-box">
          <div class="settings-row">
            <div><strong :id="id + '-theme'">Theme</strong><p>System follows your device.</p></div>
            <div class="theme-options" role="radiogroup" :aria-labelledby="id + '-theme'">
              <label v-for="choice in THEMES" :key="choice" :class="{ chosen: theme === choice }">
                <input type="radio" :name="id + '-theme-choice'" :checked="theme === choice" @change="emit('theme', choice)">
                {{ themeWord(choice) }}
              </label>
            </div>
          </div>
          <div class="settings-row">
            <div><strong :id="id + '-colour'">Colour</strong><p>{{ paletteWord(palette) }}</p></div>
            <div class="colour-options" role="radiogroup" :aria-labelledby="id + '-colour'">
              <label v-for="choice in PALETTES" :key="choice" :class="{ chosen: palette === choice }" :title="paletteWord(choice)">
                <input type="radio" :name="id + '-colour-choice'" :aria-label="paletteWord(choice)" :checked="palette === choice" @change="emit('palette', choice)">
                <i :data-swatch="choice" aria-hidden="true" />
              </label>
            </div>
          </div>
        </div>
      </section>
      <section v-if="notificationSupport" aria-label="Notifications">
        <h3>Notifications</h3>
        <div class="settings-box settings-row">
          <strong>Chat notifications</strong>
          <button class="notification-switch" type="button" role="switch" aria-label="Chat notifications"
            :aria-checked="notifications" @click="emit('notifications')"><i aria-hidden="true" /></button>
        </div>
      </section>
      <section aria-label="This browser">
        <h3>This browser</h3>
        <div class="settings-box settings-row">
          <div><strong>Signed in</strong><p>Connection: <span>{{ connection }}</span></p></div>
          <button v-if="reload" class="chats-ghost" type="button" @click="emit('reload')">Reload page</button>
          <button class="chats-ghost" type="button" :disabled="signOutDisabled" @click="emit('signOut')">Sign out</button>
          <p v-if="signOutError" class="sign-out-error" role="alert">{{ signOutError }}</p>
        </div>
      </section>
      <section v-if="appVersion || updatesEnabled !== undefined" aria-label="Updates">
        <h3>Updates</h3>
        <div class="settings-box">
          <div v-if="updatesEnabled !== undefined" class="settings-row">
            <strong>Check for Lanehouse updates</strong>
            <button class="notification-switch" type="button" role="switch" aria-label="Check for Lanehouse updates"
              :aria-checked="updatesEnabled" :disabled="updatesDisabled" @click="emit('updates', !updatesEnabled)"><i aria-hidden="true" /></button>
          </div>
          <div v-if="appVersion" class="settings-row"><strong>Lanehouse {{ appVersion }}</strong></div>
        </div>
        <p v-if="updatesError" class="sign-out-error" role="alert">{{ updatesError }}</p>
      </section>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
.settings-backdrop { position: fixed; inset: 0; z-index: 35; background: rgb(0 0 0 / 50%); }
.settings-dialog {
  position: fixed; inset: 0; z-index: 36; display: grid; gap: var(--chats-space-16);
  width: min(560px, calc(100% - 2 * var(--chats-space-16))); height: fit-content;
  max-height: calc(100dvh - 2 * var(--chats-space-16)); margin: auto; padding: var(--chats-space-20);
  overflow: auto; border: 1px solid var(--line); border-radius: var(--chats-radius-bubble);
  background: var(--float); color: var(--text); outline: none; box-shadow: var(--float-shadow);
}
header { display: flex; justify-content: space-between; align-items: center; }
h2 { font-size: var(--chats-text-base); font-weight: 600; }
h3 { margin-block-end: var(--chats-space-8); color: var(--muted); font: var(--chats-text-small) var(--sans); }
.settings-box { border: 1px solid var(--line); border-radius: var(--chats-radius-surface); }
.settings-row {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--chats-space-8);
  padding: var(--chats-space-12); font-size: var(--chats-text-label);
}
.settings-row + .settings-row { border-block-start: 1px solid var(--line); }
.settings-row > div:first-child { flex: 1; min-width: 0; }
strong { font-weight: 600; }
p { color: var(--muted); font-size: var(--chats-text-small); overflow-wrap: anywhere; }
.sign-out-error { flex-basis: 100%; color: var(--red); }
.settings-row .chats-ghost { border-color: var(--line); }
.theme-options, .colour-options { display: flex; }
.theme-options { background: var(--hover); border-radius: var(--chats-radius-control); padding: 2px; }
label { position: relative; display: grid; place-items: center; cursor: pointer; }
label:focus-within { outline: 2px solid var(--accent); outline-offset: -2px; }
:is(.theme-options, .colour-options) .chosen:focus-within { outline-color: var(--text); }
/* The chosen swatch has a ring of its own, so its focus ring leaves a gap. */
.colour-options label:focus-within { outline-offset: 1px; }
label input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: pointer; }
.theme-options label { min-height: 28px; padding-inline: var(--chats-space-8); border-radius: var(--chats-radius-control); color: var(--muted); }
.theme-options label.chosen { background: var(--selected); color: var(--text); font-weight: 600; box-shadow: 0 0 0 1px var(--accent); }
.colour-options label { width: 30px; height: 30px; border-radius: var(--chats-radius-pill); }
.colour-options i { width: 19px; height: 19px; border-radius: var(--chats-radius-pill); background: var(--accent); }
.colour-options .chosen i { outline: 2px solid var(--accent); outline-offset: 2px; }
.notification-switch { display: grid; place-items: center; min-width: 40px; min-height: 28px; border-radius: var(--chats-radius-control); }
.notification-switch i { display: flex; align-items: center; width: 34px; height: 20px; padding: 2px; background: var(--hover); border-radius: var(--chats-radius-pill); box-shadow: inset 0 0 0 1px var(--field); }
.notification-switch i::after { content: ""; width: 16px; height: 16px; border-radius: inherit; background: var(--muted); }
.notification-switch[aria-checked="true"] i { justify-content: flex-end; background: var(--accent); }
.notification-switch[aria-checked="true"] i::after { background: var(--on-accent); }
@media (max-width: 700px) {
  .settings-dialog :is(button, label) { min-width: 40px; min-height: 40px; }
  .settings-row:has(.colour-options) > div:first-child { min-width: max-content; }
  .colour-options { flex-wrap: wrap; }
}
</style>
