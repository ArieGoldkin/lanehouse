<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue";
import { ExternalLink, Folder, FolderPlus, ListPlus, MessageSquare, Network, Plus, SquareTerminal } from "lucide-vue-next";
import { DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "reka-ui";
import type { ChatProfile } from "@lanehouse/contracts";
import DropdownMenu from "./ui/DropdownMenu.vue";
import { agentInstallLabel, agentInstallLink } from "./agent-install.ts";
import { profileLabel } from "./model.ts";
import { TERMINAL_ACTION_LABELS } from "./palette.ts";

// The + menu. Each chat agent starts a chat at once in the current project (keys 1, 2, … in list order); an
// agent that cannot start one is greyed with its reason. The folder actions open a dialog.
// New lane in… opens the New lane dialog; only a project with a lead has lanes.
export type NewChatChoice = { profile: string } | { action: "folder" | "project" | "terminal" | "claude-terminal" } | { action: "lane" | "lead"; projectId: string };

const props = defineProps<{ project?: string; laneProjects?: readonly { id: string; label: string }[]; leadlessProject?: { id: string; label: string }; profiles: readonly ChatProfile[]; disabled?: boolean }>();
const emit = defineEmits<{ choose: [choice: NewChatChoice] }>();
const open = ref(false);
const button = ref<InstanceType<typeof DropdownMenuTrigger>>();
defineExpose({ button });

function choose(choice: NewChatChoice) {
  open.value = false;
  emit("choose", choice);
}

// 1 or 2 starts that agent's chat at once.
function key(event: KeyboardEvent) {
  const profile = /^[1-9]$/u.test(event.key) ? props.profiles[Number(event.key) - 1] : undefined;
  if (!profile || profile.unavailable) return;
  event.preventDefault();
  event.stopPropagation();
  choose({ profile: profile.id });
}

// The menu's own typeahead takes printable keys, so the digits are read first, while it is open.
watch(open, (shown) => {
  if (shown) document.addEventListener("keydown", key, true);
  else document.removeEventListener("keydown", key, true);
});
onBeforeUnmount(() => document.removeEventListener("keydown", key, true));
</script>

<template>
  <DropdownMenu v-model:open="open" :modal="false">
    <DropdownMenuTrigger ref="button" class="icon-button new-session-button" type="button" aria-label="New chat"
      title="New chat" :disabled="disabled">
      <Plus :size="15" :stroke-width="1.75" aria-hidden="true" />
    </DropdownMenuTrigger>
    <DropdownMenuContent class="chats-popover theme-menu new-chat-menu" align="start" :side-offset="4" :collision-padding="8"
      loop>
      <DropdownMenuLabel class="group-name">{{ project ? `New chat in ${project}` : "New chat" }}</DropdownMenuLabel>
      <template v-for="(profile, index) in profiles" :key="profile.id">
        <DropdownMenuItem class="item" :disabled="!!profile.unavailable" @select="choose({ profile: profile.id })">
          <MessageSquare :size="15" :stroke-width="1.75" aria-hidden="true" />
          <span class="new-chat-two"><span>{{ profileLabel(profile) }}</span><small v-if="profile.unavailable">{{ profile.unavailable }}</small></span>
          <kbd v-if="!profile.unavailable && index < 9" class="new-chat-key">{{ index + 1 }}</kbd>
        </DropdownMenuItem>
        <DropdownMenuItem v-if="agentInstallLink(profile)" as-child class="item">
          <a :href="agentInstallLink(profile)" target="_blank" rel="noreferrer">
            <ExternalLink :size="15" :stroke-width="1.75" aria-hidden="true" />{{ agentInstallLabel(profile) }}
          </a>
        </DropdownMenuItem>
      </template>
      <DropdownMenuSeparator class="separator" />
      <DropdownMenuItem v-for="{ id, label } in laneProjects" :key="id" class="item" @select="choose({ action: 'lane', projectId: id })">
        <ListPlus :size="15" :stroke-width="1.75" aria-hidden="true" /><span class="new-lane-item">New lane in {{ label }}…</span>
      </DropdownMenuItem>
      <DropdownMenuItem v-if="leadlessProject" class="item" @select="choose({ action: 'lead', projectId: leadlessProject.id })">
        <Network :size="15" :stroke-width="1.75" aria-hidden="true" />
        <span class="new-chat-two"><span>Start a lead in {{ leadlessProject.label }}…</span><small>Runs several agents for you</small></span>
      </DropdownMenuItem>
      <DropdownMenuItem class="item" @select="choose({ action: 'project' })">
        <FolderPlus :size="15" :stroke-width="1.75" aria-hidden="true" />New project
      </DropdownMenuItem>
      <DropdownMenuItem class="item" @select="choose({ action: 'folder' })">
        <Folder :size="15" :stroke-width="1.75" aria-hidden="true" />Chat in another folder…
      </DropdownMenuItem>
      <DropdownMenuItem class="item" @select="choose({ action: 'terminal' })">
        <SquareTerminal :size="15" :stroke-width="1.75" aria-hidden="true" />{{ TERMINAL_ACTION_LABELS.shell }}
      </DropdownMenuItem>
      <DropdownMenuItem class="item" @select="choose({ action: 'claude-terminal' })">
        <SquareTerminal :size="15" :stroke-width="1.75" aria-hidden="true" />{{ TERMINAL_ACTION_LABELS.terminal }}
      </DropdownMenuItem>
      <template v-if="profiles.length">
        <DropdownMenuSeparator class="separator" />
        <DropdownMenuLabel class="group-name new-chat-note">{{ profiles.length > 1 ? "1 or 2" : "1" }} starts the chat at once, with Default.</DropdownMenuLabel>
      </template>
    </DropdownMenuContent>
  </DropdownMenu>
</template>

<style scoped>
.chats-view .new-chat-menu { z-index: 28; width: 288px; max-width: calc(100vw - 16px); max-height: var(--reka-dropdown-menu-content-available-height); padding: 4px; overflow: auto; }
.new-chat-menu .item { display: flex; align-items: center; gap: 8px; }
.new-chat-menu .item svg { flex: none; }
.new-lane-item { min-width: 0; overflow-wrap: anywhere; }
.new-chat-two { display: flex; flex-direction: column; min-width: 0; line-height: 1.3; }
.new-chat-two small, .new-chat-note { color: var(--muted); font-size: var(--chats-text-meta); }
.new-chat-key { margin-inline-start: auto; font: 500 11px/1.4 var(--mono); color: var(--muted);
  border: 1px solid var(--line-strong); border-radius: var(--chats-radius-code); padding: 0 5px; }
@media (max-width: 640px) {
  .new-chat-menu .item { min-height: 44px; }
  .new-chat-key, .new-chat-note { display: none; }
}
</style>
