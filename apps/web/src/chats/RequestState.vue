<script setup lang="ts">
import { computed, inject, type ComputedRef } from "vue";
import type { RequestState } from "@lanehouse/contracts";
import RequestChecks from "./RequestChecks.vue";
import { requestReference } from "./model.ts";

const props = defineProps<{ laneId?: string; panel?: boolean }>();
const answers = inject<ComputedRef<ReadonlyMap<string, RequestState> | undefined>>("laneRequests");
const answer = computed(() => props.laneId ? answers?.value?.get(props.laneId) : undefined);
const failed = computed(() => answer.value?.state === "unavailable" ? answer.value : undefined);
const request = computed(() => answer.value?.state === "read" ? answer.value.request : failed.value?.last?.request);
const checks = computed(() => request.value?.checks);
const showChecks = computed(() => checks.value && (props.panel || !checks.value.incomplete || !!checks.value.failed));
const hideMerge = computed(() => request.value?.merge === "Checks have not passed" ? checks.value?.failed :
  request.value?.merge === "Waiting for checks" && (props.panel || !checks.value?.incomplete) && (checks.value?.running || checks.value?.waiting));
const different = "Not the lane's current commit";
const time = (value: string) => {
  const date = new Date(value);
  const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(date);
  return date.toDateString() === new Date().toDateString() ? clock : date.toLocaleDateString() + ", " + clock;
};
const detail = computed(() => {
  const result = failed.value;
  if (!result) return "";
  const github = result.host === "github.com";
  const name = github ? "GitHub" : "GitLab";
  const login = github ? "gh auth login" : "glab auth login --hostname " + result.host;
  const reasons = {
    missing: `${name} CLI is missing. Install ${github ? "gh" : "glab"}, then run ${login}.`,
    login: github ? "Sign in to GitHub with gh auth login." : `Sign in with ${login}.`,
    access: `${result.account ? "The account " + result.account : "This account"} cannot see the project, or the project does not exist.`,
    offline: `Could not reach ${name}.`, error: "Could not read the request state.",
    limited: `${name} is limiting requests.` + (result.retryAt ? ` Retrying at ${time(result.retryAt)}.` : ""),
  };
  return reasons[result.reason] + (result.last ? ` Last checked at ${time(result.last.checkedAt)}.` : "");
});
</script>

<template>
  <component :is="panel ? 'div' : 'span'" v-if="request || failed" class="request-state" data-lane-request>
    <template v-if="request">
      <a :href="request.url" target="_blank" rel="noopener noreferrer">{{ requestReference(request) }} <span class="request-word">{{ request.state }}</span></a>
      <span v-if="request.merge && !hideMerge" class="request-word">{{ request.merge }}</span>
      <span v-if="request.different && (!checks?.old || !showChecks)" class="request-word">{{ different }}</span>
      <RequestChecks v-if="checks && showChecks" :checks="checks" :different="request.different" :panel="panel" />
    </template>
    <span v-if="failed && panel" class="request-error">{{ detail }}</span>
    <span v-else-if="failed" role="img" aria-label="Request status unavailable" title="Request status unavailable"> ·</span>
  </component>
</template>

<style scoped>
.request-state { color: var(--muted); font-size: var(--chats-text-small); }
.request-state a { color: var(--text); text-decoration: underline; text-underline-offset: 2px; }
.request-word::before { content: " · "; }
.request-error { display: block; }
@media (max-width: 900px) { a .request-word::before { content: ""; } }
</style>
