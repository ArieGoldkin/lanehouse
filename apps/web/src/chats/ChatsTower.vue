<script setup lang="ts">
import { X } from "lucide-vue-next";
import { statusLabels, type Chat, type ChatProject } from "./model.ts";
defineProps<{ project: ChatProject; chat?: Chat; agentId?: string }>();
const emit = defineEmits<{ close: []; selectChat: [id: string]; selectAgent: [id?: string] }>();
</script>

<template>
  <aside class="chats-tower" aria-label="Project sessions">
    <header class="tower-header">
      <h2>Sessions</h2>
      <button class="icon-button" type="button" aria-label="Close sessions" @click="emit('close')">
        <X :size="16" :stroke-width="1.75" aria-hidden="true" />
      </button>
    </header>
    <ul>
      <li v-for="session in project.chats" :key="session.id">
        <button class="it" type="button" :data-session="session.id" :aria-current="session.id === chat?.id && !agentId ? 'page' : undefined"
          @click="emit('selectChat', session.id)">
          <span class="t"><span class="session-title">{{ session.title }}</span><small class="s">{{ statusLabels[session.status] }}</small></span>
        </button>
        <ul v-if="session.id === chat?.id" class="tower-agents">
          <li v-for="agent in session.agents" :key="agent.id">
            <button class="it" type="button" :aria-current="agent.id === agentId ? 'page' : undefined"
              @click="emit('selectAgent', agent.id)">
              <span class="t">{{ agent.role }}<small class="s">{{ agent.profile }} · {{ statusLabels[agent.status.value] }}</small></span>
            </button>
          </li>
        </ul>
      </li>
    </ul>
  </aside>
</template>

<style scoped>
.tower-header .icon-button { display: grid; place-items: center; }
</style>
