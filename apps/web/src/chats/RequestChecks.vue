<script setup lang="ts">
import type { LaneRequest } from "@lanehouse/contracts";

const { checks, different } = defineProps<{ checks: NonNullable<LaneRequest["checks"]>; panel?: boolean; different?: boolean }>();
const label = () => checks.failed ? `${checks.old && different ? "its " : ""}${checks.failed} ${checks.old && !different ? "old " : ""}${checks.failed === 1 ? "check" : "checks"} failed`
  : `${checks.old ? different ? "its checks" : "Old checks" : "Checks"} ${checks.running ? "running" : checks.waiting ? "waiting" : checks.cancelled ? "cancelled" : "passed"}`;
</script>

<template>
  <component :is="panel ? 'div' : 'span'" class="checks" :class="{ inline: !panel }" :style="{ paddingBlockEnd: panel && checks.failures.length ? 'var(--chats-space-8)' : undefined }" data-request-checks>
    <span v-if="checks.old && different">Not the lane's current commit</span><span v-if="checks.failed || !checks.incomplete" :style="{ color: checks.failed ? 'var(--red)' : undefined }">{{ label() }}</span>
    <template v-if="panel">
      <span v-if="checks.incomplete">Checks not fully known</span>
      <span v-if="checks.running">{{ checks.running }} running</span>
      <span v-if="checks.waiting">{{ checks.waiting }} waiting</span>
      <span v-if="checks.cancelled">{{ checks.cancelled }} cancelled</span>
      <span v-if="!checks.incomplete">{{ checks.passed }} of {{ checks.passed + checks.failed + checks.running + checks.waiting + checks.cancelled }} passed</span>
    </template>
    <ul v-if="panel && checks.failures.length">
      <li v-for="(failure, index) in checks.failures" :key="index">
        <a v-if="failure.url" :href="failure.url" target="_blank" rel="noopener noreferrer"><bdi>{{ failure.name }}</bdi></a>
        <bdi v-else>{{ failure.name }}</bdi>
      </li>
    </ul>
    <span v-if="panel && checks.failed > checks.failures.length">and {{ checks.failed - checks.failures.length }} more</span>
  </component>
</template>

<style scoped>
.checks { overflow-wrap: anywhere; }
.inline::before, span + span::before { content: " · "; }
ul { margin: 0; padding: 0; list-style: none; }
a { color: var(--text); text-decoration: underline; text-underline-offset: 2px; }
</style>
