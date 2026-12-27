<script setup lang="ts">
import type { LaneRequest } from "@lanehouse/contracts";

defineProps<{ checks: NonNullable<LaneRequest["checks"]>; panel?: boolean }>();
</script>

<template>
  <component :is="panel ? 'div' : 'span'" class="checks" :class="{ inline: !panel }" data-request-checks>
    <template v-if="panel">
      <span v-if="checks.failed">{{ checks.failed }} failed</span>
      <span v-if="checks.running">{{ checks.running }} running</span>
      <span v-if="checks.waiting">{{ checks.waiting }} waiting</span>
      <span v-if="checks.cancelled">{{ checks.cancelled }} cancelled</span>
      <span>{{ checks.passed }} of {{ checks.passed + checks.failed + checks.running + checks.waiting + checks.cancelled }} passed</span>
    </template>
    <span v-else>{{ checks.failed ? `${checks.failed} failed` : checks.running ? "Running" : checks.waiting ? "Waiting" : checks.cancelled ? "Cancelled" : "Passed" }}</span>
    <span v-if="checks.old">Old checks</span>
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
ul { margin: 0; padding-inline-start: 1.25em; }
a { color: var(--text); text-decoration: underline; text-underline-offset: 2px; }
</style>
