<template>
  <section
    class="overview"
    :class="{ sized: height != null }"
    :style="height == null ? undefined : { height: height + 'px' }"
    aria-label="Session activity"
  >
    <div class="bar">
      <div class="modes" role="group" aria-label="Timeline scale">
        <button
          v-for="option in modes"
          :key="option"
          :aria-pressed="mode === option"
          :title="unavailable(option) || help[option]"
          :disabled="!!unavailable(option)"
          @click="chosenMode = option"
        >
          {{ option }}
        </button>
      </div>
      <span class="hint">{{ hint }}</span>
      <span class="spacer"></span>
      <button v-if="selection" class="clear" @click="select(null)">
        Clear range ×
      </button>
      <button aria-label="Zoom out" :disabled="!zoomed" @click="zoom(1.6, 0.5)">
        −
      </button>
      <button title="Reset zoom and selection" @click="reset">
        {{ zoomed ? (plot.length / width).toFixed(1) + "×" : "Fit" }}
      </button>
      <button
        aria-label="Zoom in"
        :disabled="width <= minimum"
        @click="zoom(0.625, 0.5)"
      >
        +
      </button>
    </div>
    <div
      class="chart"
      :style="{ '--model-rows': plot.modelRows, '--tool-rows': plot.toolRows }"
    >
      <div class="lanes" ref="lanes" @scroll="leave">
        <div class="labels">
          <span>Input</span>
          <span v-for="i in plot.modelRows" :key="'m' + i">{{
            i === 1 ? "Model" : "M" + i
          }}</span>
          <span v-for="i in plot.toolRows" :key="'t' + i">{{
            i === 1 ? "Tools" : "T" + i
          }}</span>
        </div>
        <div
          class="track"
          ref="track"
          tabindex="0"
          aria-label="Drag to select. Ctrl-scroll to zoom. Right-drag to pan. Escape to reset."
          @wheel="wheel"
          @contextmenu.prevent
          @dblclick="reset"
          @pointerdown="begin"
          @pointermove="move"
          @pointerup="finish"
          @pointercancel="cancel"
          @pointerleave="leave"
          @keydown.esc="reset"
          @keydown.left.prevent="pan(-width / 4)"
          @keydown.right.prevent="pan(width / 4)"
          @keydown.+.prevent="zoom(0.625, 0.5)"
          @keydown.-.prevent="zoom(1.6, 0.5)"
        >
          <i
            v-for="n in ticks"
            :key="'grid' + n"
            class="gridline"
            :style="{ left: n * 100 + '%' }"
          ></i>
          <i
            v-for="[turn, t] of plot.turns"
            :key="turn"
            class="boundary"
            :style="{ left: pos(t) }"
          ></i>
          <div v-if="highlight" class="range" :style="bounds(highlight)"></div>
          <button
            v-for="span in onscreen"
            :key="span.event.key"
            class="mark"
            tabindex="-1"
            :data-key="span.event.key"
            :data-kind="span.event.kind"
            :data-junction="span.junction"
            :aria-label="
              '#' +
              span.event.id +
              ' ' +
              span.event.kind +
              ' ' +
              span.event.text
            "
            :class="{
              chosen: active === span.event.key,
              lit: hover === span.event.key,
              dim:
                !matches.has(span.event.id) ||
                (highlight && !overlaps(span, highlight)),
              point: span.end === span.start,
              failed: span.event.execution?.failed,
            }"
            :style="{
              ...bounds(span),
              '--lane': span.row,
              '--wait': wait(span.event),
            }"
            @click="keyboardClick($event, span.event)"
          ></button>
          <div
            v-if="cursor != null"
            class="cursor"
            :style="{ left: cursor * 100 + '%' }"
          ></div>
          <div class="ruler">
            <div
              v-for="n in ticks"
              :key="n"
              class="tick"
              :style="{ left: n * 100 + '%' }"
            >
              <span :style="{ transform: 'translateX(' + -100 * n + '%)' }">{{
                tickLabel(view.start + n * width)
              }}</span>
            </div>
          </div>
        </div>
      </div>
      <div class="tip" role="tooltip" v-if="tip && !drag" :style="tipStyle">
        <strong>#{{ tip.id }} · {{ tip.kind }}</strong>
        <div>{{ tip.text }}</div>
        <div v-if="Number.isFinite(tip.start)">
          {{ clock(tip.start) }}
          <template v-if="tip.execution || tip.end > tip.start">
            · {{ formatDuration(tip.end - tip.start) }}</template
          >
        </div>
        <div v-if="validWait(tip)">
          First chunk {{ formatLatency(tip.firstChunkMs) }} · Remaining
          {{ formatLatency(tip.end - tip.start - tip.firstChunkMs!) }}
        </div>
        <div v-if="tip.execution">
          {{ tip.execution.failed ? "Failed" : "Completed" }} ·
          {{ tip.execution.callId }}
        </div>
        <div v-else-if="tip.kind === 'Tool'">
          Observed in response · execution time unknown
        </div>
        <div v-if="tip.kind === 'Result'">Observed in next input</div>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import {
  overlaps,
  project,
  viewport,
  type Activity,
  type Interval,
  type Mode,
} from "../utils/trajectory";
import { formatDuration, formatLatency, formatTick } from "../utils/format";

const props = defineProps<{
  events: Activity[];
  active?: string;
  hover?: string;
  matches: Set<number>;
  // Full height in CSS pixels; unset sizes the plot to its content.
  height?: number;
}>();
const emit = defineEmits<{
  pick: [Activity];
  hover: [string | undefined];
  focus: [Set<number> | null];
}>();
const modes: Mode[] = ["Events", "Active", "Elapsed"];
const help = {
  Events: "Equal width per event · Drag to filter, Ctrl-scroll to zoom",
  Active: "Width shows request duration · Idle gaps removed",
  Elapsed: "Wall time including idle gaps · Right-drag to pan",
};
const chosenMode = ref<Mode>();
const hasDurations = computed(() =>
  props.events.some((e) => Number.isFinite(e.end - e.start) && e.end > e.start),
);
const hasElapsed = computed(() => {
  if (hasDurations.value) return true;
  const first = props.events.find((e) => Number.isFinite(e.start));
  return (
    first &&
    props.events.some(
      (e) => Number.isFinite(e.start) && e.start !== first.start,
    )
  );
});
function unavailable(option: Mode) {
  if (option === "Active" && !hasDurations.value)
    return "Active needs a positive duration";
  if (option === "Elapsed" && !hasElapsed.value)
    return "Elapsed needs distinct timestamps";
}
const mode = computed<Mode>(() => {
  const chosen = chosenMode.value;
  if (chosen && !unavailable(chosen)) return chosen;
  return hasDurations.value ? "Active" : "Events";
});
const plot = computed(() => project(props.events, mode.value));
const hint = computed(() => {
  if (mode.value === "Events" && !hasDurations.value)
    return "No recorded durations · Equal width per event";
  if (mode.value !== "Events" && plot.value.spans.length < props.events.length)
    return "Some timestamps missing · Switch to Events to see all events";
  return help[mode.value];
});
const lanes = ref<HTMLElement>();
const track = ref<HTMLElement>();
const windowRange = ref<Interval | null>(null);
const selection = ref<Interval | null>(null);
const drag = ref<{
  id: number;
  x: number;
  origin: number;
  view: Interval;
  pan: boolean;
  moved: boolean;
}>();
const draft = ref<Interval | null>(null);
const highlight = computed(() => draft.value ?? selection.value);
const cursor = ref<number>();
const tip = computed(() =>
  cursor.value == null
    ? undefined
    : props.events.find((e) => e.key === props.hover),
);
const tipStyle = computed(() => ({
  left:
    "clamp(0px, calc(" +
    (cursor.value ?? 0) * 100 +
    "% - 105px), max(0px, 100% - 286px))",
}));
const clock = (ms: number) =>
  new Date(ms).toLocaleTimeString(undefined, {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    fractionalSecondDigits: 3,
  });
const view = computed(() => {
  const w = windowRange.value;
  return viewport(
    plot.value.length,
    w ? w.end - w.start : plot.value.length,
    w?.start ?? 0,
  );
});
const width = computed(() => view.value.end - view.value.start);
const zoomed = computed(() => width.value < plot.value.length);
const minimum = computed(() =>
  Math.min(plot.value.length, mode.value === "Events" ? 3 : 10),
);
const ticks = computed(() => {
  if (mode.value !== "Events" || width.value >= 5)
    return [0, 0.25, 0.5, 0.75, 1];
  const count = Math.ceil(width.value);
  return Array.from({ length: count }, (_, i) => (i + 0.5) / count);
});
function tickLabel(t: number) {
  return mode.value === "Events"
    ? "E" + Math.min(plot.value.length, 1 + Math.floor(t))
    : formatTick(t, width.value / 4);
}
const onscreen = computed(() =>
  plot.value.spans.filter((s) => overlaps(s, view.value)),
);
function pos(t: number) {
  return ((t - view.value.start) / width.value) * 100 + "%";
}
function bounds(s: Interval) {
  return {
    left: pos(s.start),
    width: (100 * (s.end - s.start)) / width.value + "%",
  };
}
function validWait(e: Activity) {
  return (
    e.firstChunkMs != null &&
    e.firstChunkMs >= 0 &&
    e.firstChunkMs <= e.end - e.start &&
    e.end > e.start
  );
}
function wait(e: Activity) {
  return validWait(e)
    ? (100 * e.firstChunkMs!) / (e.end - e.start) + "%"
    : "0%";
}
function select(range: Interval | null) {
  selection.value = range;
}
watch(plot, (next, previous) => {
  const range = selection.value;
  if (!range || mode.value !== "Active") return;
  const inside = previous.spans.filter(
    (s) => s.start <= range.start && s.end >= range.end,
  );
  if (inside.length !== 1) return;
  const anchor = inside[0];
  const moved = next.spans.find((s) => s.event.key === anchor.event.key);
  if (
    !moved ||
    moved.event.start !== anchor.event.start ||
    moved.event.end !== anchor.event.end
  )
    return;
  const delta = moved.start - anchor.start;
  if (delta) {
    select({ start: range.start + delta, end: range.end + delta });
    pan(delta);
  }
});
watch([selection, plot], ([range, model]) => {
  emit(
    "focus",
    range
      ? new Set(
          model.spans.filter((s) => overlaps(s, range)).map((s) => s.event.id),
        )
      : null,
  );
});
function reset() {
  windowRange.value = null;
  select(null);
  cancel();
}
watch(mode, () => {
  reset();
  if (lanes.value) lanes.value.scrollTop = 0;
});
function zoom(factor: number, pivot: number) {
  const size = Math.min(
    plot.value.length,
    Math.max(minimum.value, width.value * factor),
  );
  windowRange.value =
    size >= plot.value.length
      ? null
      : viewport(
          plot.value.length,
          size,
          view.value.start + (width.value - size) * pivot,
        );
  leave();
}
function pan(delta: number) {
  if (zoomed.value)
    windowRange.value = viewport(
      plot.value.length,
      width.value,
      view.value.start + delta,
    );
}
function fraction(x: number) {
  const box = track.value!.getBoundingClientRect();
  return Math.max(0, Math.min(1, (x - box.left) / Math.max(1, box.width)));
}
function wheel(e: WheelEvent) {
  const box = lanes.value;
  if (
    box &&
    box.scrollHeight > box.clientHeight &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.shiftKey &&
    Math.abs(e.deltaY) >= Math.abs(e.deltaX)
  )
    return;
  e.preventDefault();
  if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY))
    pan(((e.deltaX || e.deltaY) * width.value) / 600);
  else
    zoom(
      Math.exp(Math.max(-0.7, Math.min(0.7, e.deltaY * 0.003))),
      fraction(e.clientX),
    );
}
function begin(e: PointerEvent) {
  if ((e.target as Element).closest(".ruler")) return;
  if (drag.value || (e.button !== 0 && e.button !== 2)) return;
  const origin = view.value.start + fraction(e.clientX) * width.value;
  drag.value = {
    id: e.pointerId,
    x: e.clientX,
    origin,
    view: view.value,
    pan: e.button === 2,
    moved: false,
  };
  track.value!.setPointerCapture?.(e.pointerId);
}
function move(e: PointerEvent) {
  const d = drag.value;
  const f = fraction(e.clientX);
  cursor.value = f;
  if (!d) {
    emit("hover", (e.target as HTMLElement).dataset.key);
    return;
  }
  if (e.pointerId !== d.id || (!d.moved && Math.abs(e.clientX - d.x) < 3))
    return;
  d.moved = true;
  const t = d.view.start + f * width.value;
  if (d.pan) {
    if (zoomed.value)
      windowRange.value = viewport(
        plot.value.length,
        width.value,
        d.view.start + d.origin - t,
      );
  } else
    draft.value = { start: Math.min(d.origin, t), end: Math.max(d.origin, t) };
}
function finish(e: PointerEvent) {
  const d = drag.value;
  if (!d || d.id !== e.pointerId) return;
  move(e);
  if (!d.moved) {
    const key = document
      .elementFromPoint?.(e.clientX, e.clientY)
      ?.closest<HTMLElement>(".mark")?.dataset.key;
    const found = props.events.find((item) => item.key === key);
    if (d.pan || !found) select(null);
    else {
      if (!props.matches.has(found.id)) select(null);
      emit("pick", found);
    }
  } else if (!d.pan) select(draft.value);
  cancel();
}
function keyboardClick(e: MouseEvent, event: Activity) {
  if (e.detail === 0) {
    if (!props.matches.has(event.id)) select(null);
    emit("pick", event);
  }
}
function leave() {
  cursor.value = undefined;
  emit("hover", undefined);
}
function cancel() {
  draft.value = null;
  drag.value = undefined;
  leave();
}
watch(
  () => props.active,
  (key) => {
    const box = lanes.value;
    const mark = track.value?.querySelector<HTMLElement>(".mark.chosen");
    if (box && mark && box.scrollHeight > box.clientHeight) {
      const { top, bottom } = mark.getBoundingClientRect();
      const window = box.getBoundingClientRect();
      const ruler = track.value
        ?.querySelector(".ruler")
        ?.getBoundingClientRect();
      if (top < window.top || bottom > (ruler?.top ?? window.bottom))
        box.scrollTop += top - window.top - box.clientHeight / 2;
    }
    if (!zoomed.value) return;
    const hit = plot.value.spans.find((s) => s.event.key === key);
    if (hit && !overlaps(hit, view.value))
      pan((hit.start + hit.end - view.value.start - view.value.end) / 2);
  },
  { flush: "post" },
);
</script>

<style scoped>
.overview {
  flex: none;
  position: relative;
  z-index: 3;
}
/* A user-set height stretches the plot; the ruler stays at the bottom. */
.overview.sized {
  display: flex;
  flex-direction: column;
}
.overview.sized .chart {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}
.overview.sized .lanes {
  flex: 1;
  min-height: 0;
  max-height: none;
}
.bar,
.modes {
  display: flex;
  align-items: center;
  gap: 3px;
}
.bar {
  padding: 5px 14px;
  color: var(--text-secondary);
  font-size: 12px;
}
.modes {
  background: var(--bg-tertiary);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 2px;
}
.bar button {
  padding: 3px 8px;
  border-radius: 4px;
  white-space: nowrap;
}
.bar button:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.bar button[aria-pressed="true"] {
  background: var(--bg-hover);
  color: var(--text-primary);
  font-weight: 600;
}
.bar button:disabled {
  opacity: 0.35;
  cursor: default;
}
.bar .clear {
  color: var(--ink);
}
.hint {
  margin-left: 10px;
}
.spacer {
  flex: 1;
}
.chart {
  --pitch: 15px;
  --plot-height: calc(
    21px + (var(--tool-rows) + var(--model-rows)) * var(--pitch)
  );
  --bar-height: 12px;
  position: relative;
}
.lanes {
  max-height: clamp(70px, 23vh, 240px);
  overflow-y: auto;
  scrollbar-width: thin;
  scroll-padding-bottom: 19px;
  overscroll-behavior-y: contain;
  display: grid;
  grid-template-columns: 61px minmax(0, 1fr);
  position: relative;
  background: var(--bg-tertiary);
  padding-right: 14px;
  user-select: none;
  border-top: 1px solid var(--border);
}
.labels {
  display: grid;
  grid-auto-rows: var(--pitch);
  text-align: right;
  padding: 4px 9px 0 0;
  color: var(--text-secondary);
  font-size: 11px;
  line-height: var(--pitch);
}
.track {
  display: flow-root;
  position: relative;
  overflow: clip;
  cursor: crosshair;
  height: calc(var(--plot-height) + 19px);
  touch-action: pan-y;
}
.overview.sized .track {
  display: flex;
  flex-direction: column;
  height: auto;
  min-height: calc(var(--plot-height) + 19px);
}
.overview.sized .labels {
  align-content: start;
}
.gridline,
.boundary,
.cursor {
  position: absolute;
  top: 0;
  height: var(--plot-height);
  width: 1px;
  background: var(--border);
  pointer-events: none;
}
/* Stretch the vertical guides to the ruler when the plot is taller. */
.overview.sized .gridline,
.overview.sized .boundary,
.overview.sized .cursor {
  height: calc(100% - 19px);
}
/* A margin would constrain the sticky ruler to the bottom of the last row. */
.track::before {
  content: "";
  display: block;
  height: var(--plot-height);
}
.overview.sized .track::before {
  height: auto;
  flex: 1;
}
.labels::after {
  content: "";
  align-self: end;
}
.labels::after,
.ruler {
  position: sticky;
  bottom: 0;
  height: 19px;
  background: var(--bg-tertiary);
  z-index: 3;
  cursor: default;
}
.tick,
.tick span {
  position: absolute;
  top: 0;
  white-space: nowrap;
  font: 10px/16px var(--font-family);
  color: var(--text-secondary);
}
.boundary {
  background: color-mix(in srgb, var(--text-secondary) 32%, transparent);
}
.mark {
  --color: var(--think);
  position: absolute;
  top: calc(5px + var(--lane) * var(--pitch));
  min-width: 1px;
  height: var(--bar-height);
  background: linear-gradient(
    90deg,
    color-mix(in srgb, var(--color) 70%, var(--bg-primary)) var(--wait),
    var(--color) var(--wait)
  );
  border: 0;
  border-radius: 1px;
}
.mark[data-junction="divider"] {
  box-shadow: inset 1px 0 var(--bg-primary);
}
/* A short vertical stroke at the shared edge keeps the transition visible
   without covering any horizontal idle time or changing pointer targets. */
.mark[data-junction]:not([data-junction="divider"])::before {
  content: "";
  position: absolute;
  pointer-events: none;
  left: -1px;
  width: 2px;
  height: calc(var(--pitch) - var(--bar-height) + 2px);
  bottom: calc(100% - 1px);
  background: var(--color);
}
.mark[data-junction="from-below"]::before,
.mark[data-junction="to-model"]::before {
  top: calc(100% - 1px);
  bottom: auto;
}
.mark[data-kind="System"] {
  --color: var(--text-secondary);
}
.mark[data-kind="User"] {
  --color: var(--ink);
}
.mark[data-kind="Tool"] {
  --color: var(--tool);
}
.mark[data-kind="Result"] {
  --color: var(--result);
}
.mark.failed,
.mark[data-kind="Error"] {
  --color: var(--removed-border);
}
.point {
  min-width: 4px;
  transform: translateX(-50%);
}
.mark.point[data-junction]::before {
  left: 1px;
}
/* A call and the following result may share a coordinate in active time. */
.point[data-kind="Tool"],
.point[data-kind="System"] {
  height: 6px;
}
.point[data-kind="Result"],
.point[data-kind="User"] {
  height: 6px;
  transform: translate(-50%, 6px);
}
.mark.point[data-kind="System"]::before,
.mark.point[data-kind="Result"]::before {
  height: calc(var(--pitch) - 6px + 2px);
}
.mark.dim {
  opacity: 0.22;
}
.mark.chosen,
.mark.lit,
.mark:hover {
  z-index: 2;
  outline: 1.5px solid var(--ink);
  outline-offset: 1px;
  opacity: 1;
}
.mark.lit,
.mark:hover {
  outline-color: var(--text-primary);
}
.range {
  position: absolute;
  inset-block: 0 19px;
  border-inline: 2px solid var(--ink);
  background: color-mix(in srgb, var(--ink) 13%, transparent);
  box-shadow: 0 0 0 100vw color-mix(in srgb, var(--bg-primary) 55%, transparent);
  pointer-events: none;
  z-index: 1;
}
.cursor {
  background: var(--ink);
  z-index: 3;
}
.tip {
  position: absolute;
  top: 100%;
  z-index: 4;
  pointer-events: none;
  width: min(286px, 100%);
  padding: 9px 12px;
  border-radius: 6px;
  color: var(--text-secondary);
  background: var(--bg-secondary);
  border: 1px solid var(--border);
  box-shadow: 0 4px 16px #0003;
}
.tip strong {
  color: var(--text-primary);
}
.tip div {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
@media (max-width: 760px) {
  .bar {
    flex-wrap: wrap;
  }
  .hint {
    display: none;
  }
  .bar {
    padding: 4px;
    gap: 1px;
    font-size: 11px;
  }
  .bar button {
    padding: 4px 5px;
  }
  .lanes {
    grid-template-columns: 45px minmax(0, 1fr);
    padding-right: 6px;
  }
}
</style>
