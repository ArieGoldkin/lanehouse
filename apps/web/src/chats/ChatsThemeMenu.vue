<script setup lang="ts">
import { nextTick, ref } from "vue";
import { Check, Moon, Sun } from "lucide-vue-next";
import { DropdownMenuContent, DropdownMenuItemIndicator, DropdownMenuLabel, DropdownMenuRadioGroup,
  DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "reka-ui";
import DropdownMenu from "./ui/DropdownMenu.vue";
import { focusCheckedMenuItem, guardMenuKeys } from "./keyboard.ts";
import { PALETTES, THEMES, paletteWord, pickerButtonName, themeWord,
  type PaletteChoice, type ThemeChoice } from "./theme.ts";

defineProps<{ theme: ThemeChoice; palette: PaletteChoice }>();
const emit = defineEmits<{ theme: [ThemeChoice]; palette: [PaletteChoice] }>();
const open = ref(false);

function dismiss() {
  const wasOpen = open.value;
  open.value = false;
  return wasOpen;
}
defineExpose({ dismiss });

function leaveWithTab() {
  // Reka treats the trigger as part of the menu, so Shift+Tab needs an explicit close.
  void nextTick(() => { open.value = false; });
}
</script>

<template>
  <div class="theme-picker">
    <DropdownMenu v-model:open="open" :modal="false">
      <DropdownMenuTrigger class="theme-toggle chats-ghost" :aria-label="pickerButtonName(theme, palette)"
        @keydown.capture="guardMenuKeys">
        <i class="swatch" :data-swatch="palette" aria-hidden="true" />
        <!-- A short visible word; the accessible name keeps the full choice and starts with this word. -->
        <span>Theme</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent class="theme-menu chats-popover" side="top" :side-offset="6" align="start" loop
        :aria-labelledby="undefined" aria-label="Theme and palette"
        @open-auto-focus="focusCheckedMenuItem" @keydown.capture="guardMenuKeys"
        @keydown.tab="leaveWithTab" @keydown.esc.stop.prevent="open = false">
        <DropdownMenuRadioGroup :model-value="theme">
          <DropdownMenuLabel class="group-name">Theme</DropdownMenuLabel>
          <DropdownMenuRadioItem v-for="choice in THEMES" :key="choice" :value="choice" class="item"
            @select="emit('theme', choice)">
            <span class="check" aria-hidden="true">
              <DropdownMenuItemIndicator><Check :size="12" :stroke-width="1.75" /></DropdownMenuItemIndicator>
            </span>
            <Sun v-if="choice === 'light'" :size="14" :stroke-width="1.75" aria-hidden="true" />
            <Moon v-if="choice === 'dark'" :size="14" :stroke-width="1.75" aria-hidden="true" />{{ themeWord(choice) }}
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator class="separator" />
        <DropdownMenuRadioGroup :model-value="palette">
          <DropdownMenuLabel class="group-name">Palette</DropdownMenuLabel>
          <DropdownMenuRadioItem v-for="choice in PALETTES" :key="choice" :value="choice" class="item"
            @select="emit('palette', choice)">
            <span class="check" aria-hidden="true">
              <DropdownMenuItemIndicator><Check :size="12" :stroke-width="1.75" /></DropdownMenuItemIndicator>
            </span>
            <i class="swatch" :data-swatch="choice" aria-hidden="true" />{{ paletteWord(choice) }}
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  </div>
</template>

<style scoped>
.theme-picker { position: relative; display: inline-flex; max-width: 100%; }
.theme-toggle { max-width: 100%; }
.theme-toggle span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.swatch { display: inline-block; width: 10px; height: 10px; flex: none; border-radius: 50%; background: var(--accent); box-shadow: inset 0 0 0 1px var(--line-strong); }
.theme-picker :deep(.theme-menu) { width: 208px; max-width: calc(var(--list-width) - 24px); max-height: calc(100dvh - 150px); padding: 6px; }
@media (max-width: 900px) {
  .theme-picker :deep(.theme-menu) { max-width: calc(100vw - 32px); }
}
</style>
