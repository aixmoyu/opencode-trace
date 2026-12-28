<template>
  <div
    ref="el"
    class="grip"
    :class="{ active: dragging }"
    role="separator"
    :aria-orientation="orientation"
    :aria-label="label"
    :aria-valuemin="min"
    :aria-valuemax="max"
    :aria-valuenow="value"
    tabindex="0"
    title="Drag or use arrow keys · Double-click or press Enter to reset"
    @pointerdown="down"
    @pointermove="move"
    @pointerup="up"
    @pointercancel="up"
    @lostpointercapture="up"
    @keydown="key"
    @dblclick="emit('update:modelValue', null)"
  ></div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";

// Splits the element before it (the primary pane) from the element after it.
// The size is in CSS pixels along the drag axis; null means the layout default.
const props = withDefaults(
  defineProps<{
    modelValue: number | null;
    axis?: "x" | "y";
    min: number;
    minSecondary: number;
    label: string;
  }>(),
  { axis: "x" },
);
const emit = defineEmits<{
  "update:modelValue": [size: number | null];
}>();

const el = ref<HTMLElement>();
// The stylesheet decides the orientation through the track it sits in, so a
// narrow-screen media query can turn a side-by-side split into a stacked one.
const horizontal = ref(props.axis === "y");
const orientation = computed(() => (horizontal.value ? "horizontal" : "vertical"));
const dragging = ref(false);
const box = { primary: 0, secondary: 0, handle: 0 };
const revision = ref(0);
const max = computed(() => {
  revision.value;
  return Math.max(props.min, box.primary + box.secondary - props.minSecondary);
});
const value = computed(() => {
  revision.value;
  return box.primary ? Math.round(clamp(box.primary)) : undefined;
});
let observer: ResizeObserver | undefined;

function measure() {
  const node = el.value;
  if (!node) return;
  // jsdom has no layout; keep the declared axis when nothing is measurable.
  if (node.offsetWidth || node.offsetHeight)
    horizontal.value = node.offsetWidth > node.offsetHeight;
  const prev = node.previousElementSibling as HTMLElement | null;
  const next = node.nextElementSibling as HTMLElement | null;
  const side = horizontal.value ? "height" : "width";
  box.primary = prev?.getBoundingClientRect()[side] ?? 0;
  box.secondary = next?.getBoundingClientRect()[side] ?? 0;
  box.handle = node.getBoundingClientRect()[side];
  revision.value++;
}
onMounted(() => {
  measure();
  if (typeof ResizeObserver === "undefined") return;
  // The pane on either side can be swapped (inspector ↔ empty state) without
  // changing the container, so only the container and the grip are observed.
  observer = new ResizeObserver(measure);
  if (el.value?.parentElement) observer.observe(el.value.parentElement);
  if (el.value) observer.observe(el.value);
});
const clamp = (size: number) => Math.min(max.value, Math.max(props.min, size));
onBeforeUnmount(() => {
  observer?.disconnect();
  up();
});

const start = { pointer: 0, size: 0 };
function down(e: PointerEvent) {
  if (e.button !== 0 || dragging.value) return;
  measure();
  start.pointer = horizontal.value ? e.clientY : e.clientX;
  start.size = box.primary;
  dragging.value = true;
  el.value?.setPointerCapture?.(e.pointerId);
  document.body.classList.add(horizontal.value ? "resize-y" : "resize-x");
  // Without pointer capture support, a release outside the grip is only
  // visible at document level.
  document.addEventListener("pointerup", up, true);
}
function move(e: PointerEvent) {
  if (!dragging.value) return;
  const delta = (horizontal.value ? e.clientY : e.clientX) - start.pointer;
  // Sub-pixel sizes would leak fractional values into storage.
  emit("update:modelValue", Math.round(clamp(start.size + delta)));
}
function up(e?: PointerEvent) {
  if (!dragging.value) return;
  dragging.value = false;
  document.removeEventListener("pointerup", up, true);
  document.body.classList.remove("resize-x", "resize-y");
  if (e && el.value?.hasPointerCapture?.(e.pointerId))
    el.value.releasePointerCapture(e.pointerId);
}
function key(e: KeyboardEvent) {
  measure();
  const current = clamp(props.modelValue ?? box.primary);
  const step = e.shiftKey ? 64 : 16;
  let next: number | null;
  switch (e.key) {
    case "ArrowRight":
    case "ArrowDown":
      next = current + step;
      break;
    case "ArrowLeft":
    case "ArrowUp":
      next = current - step;
      break;
    case "Home":
      next = props.min;
      break;
    case "End":
      next = max.value;
      break;
    case "Enter":
      next = null;
      break;
    default:
      return;
  }
  e.preventDefault();
  e.stopPropagation();
  emit("update:modelValue", next);
}
</script>

<style scoped>
.grip {
  position: relative;
  z-index: 2;
  touch-action: none;
  user-select: none;
  background: transparent;
  outline: none;
}
.grip::before {
  content: "";
  position: absolute;
  background: var(--border);
  transition: background 0.1s;
}
.grip[aria-orientation="vertical"] {
  cursor: col-resize;
}
.grip[aria-orientation="vertical"]::before {
  top: 0;
  bottom: 0;
  left: calc(50% - 0.5px);
  width: 1px;
}
.grip[aria-orientation="horizontal"] {
  cursor: row-resize;
}
.grip[aria-orientation="horizontal"]::before {
  left: 0;
  right: 0;
  top: calc(50% - 0.5px);
  height: 1px;
}
/* A wider, invisible hit area reaches over both panes. */
.grip::after {
  content: "";
  position: absolute;
  inset: 0 -3px;
}
.grip[aria-orientation="horizontal"]::after {
  inset: -3px 0;
}
.grip:hover::before,
.grip:focus-visible::before,
.grip.active::before {
  background: var(--accent);
}
.grip[aria-orientation="vertical"]:hover::before,
.grip[aria-orientation="vertical"]:focus-visible::before,
.grip[aria-orientation="vertical"].active::before {
  left: calc(50% - 1.5px);
  width: 3px;
}
.grip[aria-orientation="horizontal"]:hover::before,
.grip[aria-orientation="horizontal"]:focus-visible::before,
.grip[aria-orientation="horizontal"].active::before {
  top: calc(50% - 1.5px);
  height: 3px;
}
:global(body.resize-x),
:global(body.resize-x *) {
  cursor: col-resize !important;
  user-select: none !important;
}
:global(body.resize-y),
:global(body.resize-y *) {
  cursor: row-resize !important;
  user-select: none !important;
}
</style>
