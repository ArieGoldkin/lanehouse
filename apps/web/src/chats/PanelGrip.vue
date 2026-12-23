<script setup lang="ts">
const props = defineProps<{ label: string; value: number; min: number; max: number; initial: number; reverse?: boolean }>();
const emit = defineEmits<{ resize: [width: number] }>();
let start: { x: number; width: number; pointer: number } | undefined;

function resize(width: number) {
  emit("resize", Math.min(props.max, Math.max(props.min, width)));
}

function onKey(event: KeyboardEvent) {
  const { key: pressed } = event;
  const direction = props.reverse ? -1 : 1;
  const step = (event.shiftKey ? 32 : 8) * direction;
  switch (pressed) {
    case "Home": resize(props.initial); break;
    case "End": resize(props.max); break;
    case "ArrowLeft": resize(props.value - step); break;
    case "ArrowRight": resize(props.value + step); break;
    default: return;
  }
  event.preventDefault();
}

function pointerDown(event: PointerEvent) {
  if (event.button !== 0) return;
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  start = { x: event.clientX, width: props.value, pointer: event.pointerId };
}

function pointerMove(event: PointerEvent) {
  if (start?.pointer !== event.pointerId) return;
  resize(start.width + (event.clientX - start.x) * (props.reverse ? -1 : 1));
}
</script>

<template>
  <div class="panel-grip" role="separator" aria-orientation="vertical" tabindex="0" :aria-label="label"
    :aria-valuemin="min" :aria-valuemax="max" :aria-valuenow="value"
    @keydown="onKey" @dblclick="resize(initial)" @pointerdown="pointerDown" @pointermove="pointerMove"
    @lostpointercapture="start = undefined"></div>
</template>
