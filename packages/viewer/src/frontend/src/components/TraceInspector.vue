<template>
  <section class="inspector" aria-label="Request inspector">
    <header>
      <strong>#{{ id }}</strong>
      <span>{{ model || attributes?.["gen_ai.request.model"] }}</span>
      <router-link :to="{ name: 'record', params: { sessionId, recordId: id } }"
        >Full page ↗</router-link
      >
      <button
        class="close"
        aria-label="Close inspector"
        @click="$emit('close')"
      >
        ×
      </button>
    </header>
    <nav aria-label="Inspect request">
      <button
        v-for="name in tabs"
        :key="name"
        :aria-pressed="tab === name"
        @click="tab = name"
      >
        {{ name }}
      </button>
    </nav>
    <div class="content" ref="content" :key="id + tab">
      <template v-if="tab === 'Changes'">
        <ChangeSummary :change="change" />
        <ChangesView :change-data="change" />
      </template>
      <div v-else-if="error" class="error-banner">{{ error }}</div>
      <div v-else-if="!attributes" class="loading">Loading request…</div>
      <template v-else-if="tab === 'Summary'">
        <div class="metrics">
          <span
            >Input
            <b>{{ attributes["gen_ai.usage.input_tokens"] ?? "—" }}</b></span
          >
          <span
            >Cached
            <b>{{
              attributes["gen_ai.usage.cache_read.input_tokens"] ?? "—"
            }}</b></span
          >
          <span
            >Output
            <b>{{ attributes["gen_ai.usage.output_tokens"] ?? "—" }}</b></span
          >
          <span
            >First chunk <b>{{ firstChunk }}</b></span
          >
        </div>
        <div class="metrics" v-if="record">
          <span
            >{{ record.request?.method }}
            <b>{{ record.response?.status ?? "Error" }}</b></span
          >
          <span>{{ record.requestAt }}</span>
          <span>{{
            attributes["gen_ai.request.stream"] ? "Stream" : "JSON"
          }}</span>
        </div>
        <div v-if="record?.error" class="error-banner">
          {{ record.error.message }}
        </div>
        <div v-if="attributes['opencode_trace.input_warning']" class="error-banner">
          {{ attributes["opencode_trace.input_warning"] }}
        </div>
        <details v-if="attributes['gen_ai.system_instructions']?.length">
          <summary>System prompt</summary>
          <pre
            v-for="(part, i) in attributes['gen_ai.system_instructions']"
            :key="i"
            >{{ body(part) }}</pre
          >
        </details>
        <details v-if="definitions.length">
          <summary>Tool definitions · {{ definitions.length }}</summary>
          <details v-for="(tool, i) in definitions" :key="i">
            <summary>{{ tool.name }}</summary>
            <pre>{{ pretty(tool) }}</pre>
          </details>
        </details>
        <details
          v-if="history.length"
          @toggle="showHistory = ($event.target as HTMLDetailsElement).open"
        >
          <summary>Earlier context · {{ history.length }} messages</summary>
          <template v-if="showHistory">
            <div v-for="(msg, i) in history" :key="i">
              <h4>{{ msg.role }}</h4>
              <pre v-for="(part, j) in msg.parts" :key="j"
                >{{ label(part, msg.role) }} · {{ body(part) }}</pre
              >
            </div>
          </template>
        </details>
        <section v-for="(msg, i) in current" :key="i">
          <article
            v-for="(part, j) in msg.parts"
            :key="j"
            :class="part.type"
            :data-role="msg.role"
          >
            <h4 v-if="part.type !== 'reasoning'">
              {{ label(part, msg.role) }}
              <small>{{ "id" in part ? part.id : "" }}</small>
            </h4>
            <details v-if="part.type === 'reasoning'" open>
              <summary>Thinking</summary>
              <pre>{{ body(part) }}</pre>
            </details>
            <template v-else>
              <pre>{{ body(part) }}</pre>
              <template v-if="part.type === 'tool_call'">
                <div
                  v-for="child in executionFor(part.id)?.children"
                  :key="child.callId"
                >
                  ↳ {{ child.name }} ·
                  {{ formatDuration(child.end - child.start)
                  }}{{ child.failed ? " · Failed" : "" }}
                </div>
              </template>
              <template
                v-if="
                  part.type === 'tool_call' && part.id && resultFor(part.id)
                "
              >
                <h4 v-if="part.type !== 'reasoning'">
                  Result · #{{ resultFor(part.id)?.id }}
                </h4>
                <pre>{{ prettyResult(resultFor(part.id)?.content) }}</pre>
              </template>
            </template>
          </article>
        </section>
        <p v-if="!outputs.length">
          No parsed output. Check Response for the recorded payload.
        </p>
      </template>
      <JsonViewer v-else-if="tab === 'GenAI'" :data="attributes" />
      <RequestView
        v-else-if="tab === 'Request' && record"
        :record="record"
        :input-warning="attributes['opencode_trace.input_warning']"
      />
      <template v-else-if="record">
        <ResponseView :record="record" />
      </template>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef, watch, nextTick } from "vue";
import type { TraceRecord, format, query } from "@opencode-trace/core";
import { api } from "../composables/useApi";
import { formatDuration, formatLatency } from "../utils/format";
import JsonViewer from "./JsonViewer.vue";
import RequestView from "./RequestView.vue";
import ResponseView from "./ResponseView.vue";
import ChangesView from "./ChangesView.vue";
import ChangeSummary from "./ChangeSummary.vue";

import type { Activity } from "../utils/trajectory";
defineEmits<{ close: [] }>();
const props = defineProps<{
  event?: Activity;
  toolExecutions?: (format.ToolExecution | null)[];
  sessionId: string;
  id: number;
  model?: string;
  change: query.RequestChange | null;
  results: Map<string, { id: number; content: string }[]>;
  revision: number;
}>();
type Attributes = ReturnType<typeof format.genAiAttributes>;
type Part = Attributes["gen_ai.input.messages"][number]["parts"][number];
const tabs = ["Summary", "Changes", "Request", "Response", "GenAI"];
const tab = ref("Summary");
const record = shallowRef<TraceRecord>();
const attributes = shallowRef<Attributes>();
const error = ref("");
const showHistory = ref(false);
const content = ref<HTMLElement>();
const target = shallowRef<Activity>();
function show(name: string, event?: Activity) {
  tab.value = name;
  target.value = event;
  focusPart();
}
defineExpose({ show });
async function focusPart() {
  await nextTick();
  const panel = content.value;
  if (!panel || tab.value !== "Summary") return;
  panel.querySelector(".target")?.classList.remove("target");
  const e = target.value;
  if (!e || e.key !== props.event?.key) {
    panel.scrollTop = 0;
    return;
  }
  const selector =
    e.kind === "Tool"
      ? ".tool_call"
      : e.kind === "Result"
        ? ".tool_call_response"
        : e.kind === "User"
          ? '[data-role="user"]'
          : '[data-role="assistant"]';
  const item = panel.querySelectorAll<HTMLElement>("article" + selector)[
    e.callIndex ?? 0
  ];
  if (!item) return;
  item.classList.add("target");
  const panelBox = panel.getBoundingClientRect();
  const box = item.getBoundingClientRect();
  if (box.top < panelBox.top || box.bottom > panelBox.bottom)
    panel.scrollTop += box.top - panelBox.top - 10;
}
watch([() => !!attributes.value, tab], focusPart);
const inputs = computed(
  () => attributes.value?.["gen_ai.input.messages"] ?? [],
);
const outputs = computed(
  () => attributes.value?.["gen_ai.output.messages"] ?? [],
);
const definitions = computed(() =>
  (attributes.value?.["gen_ai.tool.definitions"] ?? []).filter(
    (p) => p.type === "function",
  ),
);
const boundary = computed(() => {
  let i = inputs.value.length;
  while (i && inputs.value[i - 1].role === "tool") i--;
  return i === inputs.value.length ? Math.max(0, i - 1) : i;
});
const history = computed(() => inputs.value.slice(0, boundary.value));
const current = computed(() => [
  ...inputs.value.slice(boundary.value),
  ...outputs.value,
]);
const firstChunk = computed(() => {
  const r = record.value;
  return r?.firstTokenAt != null && r.requestSentAt != null
    ? formatLatency(r.firstTokenAt - r.requestSentAt)
    : "—";
});
const pretty = (value: unknown) =>
  typeof value === "string" ? value : JSON.stringify(value, null, 2);
function resultFor(callId: string) {
  return props.results.get(callId)?.find((result) => result.id > props.id);
}
function prettyResult(value: unknown) {
  if (typeof value === "string" && /^\s*[{[]/.test(value)) {
    try {
      return pretty(JSON.parse(value));
    } catch {
      /* Keep incomplete JSON as recorded. */
    }
  }
  return pretty(value);
}
function executionFor(id?: string) {
  return props.toolExecutions?.find((t) => t && t.callId === id);
}
function label(part: Part, role: string) {
  if (part.type === "tool_call") {
    const tool = executionFor(part.id);
    const timing = tool
      ? " · " +
        formatDuration(tool.end - tool.start) +
        (tool.failed ? " · Failed" : "")
      : "";
    return "Tool call · " + part.name + timing;
  }
  if (part.type === "tool_call_response") {
    const call = inputs.value
      .flatMap((m) => m.parts)
      .find((p) => p.type === "tool_call" && p.id === part.id);
    return call?.type === "tool_call"
      ? "Tool result · " + call.name
      : "Tool result";
  }
  return role;
}
function body(part: Part) {
  switch (part.type) {
    case "text":
    case "reasoning":
      return part.content;
    case "tool_call":
      return pretty(part.arguments);
    case "tool_call_response":
      return prettyResult(part.response);
    case "blob":
      return part.mime_type || "Image";
    default:
      return pretty(part);
  }
}

watch(
  () => [props.sessionId, props.id, props.revision],
  async (_, previous, onCleanup) => {
    let stale = false;
    onCleanup(() => {
      stale = true;
    });
    if (previous?.[1] !== props.id || previous?.[0] !== props.sessionId) {
      attributes.value = undefined;
      record.value = undefined;
      showHistory.value = false;
    }
    error.value = "";
    const path =
      "sessions/" +
      encodeURIComponent(props.sessionId) +
      "/records/" +
      props.id;
    try {
      const [attrs, raw] = await Promise.all([
        api<Attributes>(path + "/genai"),
        api<TraceRecord>(path),
      ]);
      if (stale) return;
      attributes.value = attrs;
      record.value = raw;
    } catch (e) {
      if (!stale) error.value = (e as Error).message;
    }
  },
  { immediate: true },
);
</script>

<style scoped>
.inspector {
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  font-size: 13px;
}
.close {
  font-size: 18px;
  color: var(--text-secondary);
  line-height: 1;
}
.close:hover {
  color: var(--text-primary);
}
article.target {
  background: var(--bg-tertiary);
  padding-block: 6px;
}
article[data-role="user"] h4 {
  color: var(--ink);
}
article[data-role="assistant"].text {
  border-color: var(--think);
}
article[data-role="assistant"].text h4 {
  color: var(--think);
}
article.tool_call_response {
  border-color: var(--result);
}
article.tool_call_response h4 {
  color: var(--result);
}
article.tool_call pre,
article.tool_call_response pre {
  font: 12px/1.6 var(--font-family);
}

header,
nav,
.metrics {
  display: flex;
  align-items: center;
  gap: 16px;
  flex-shrink: 0;
}
header {
  padding: 10px 16px;
}
header span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
header a {
  margin-left: auto;
  white-space: nowrap;
  font-size: 12px;
}
nav {
  gap: 0;
  border-bottom: 1px solid var(--border);
  overflow: auto;
}
nav button {
  padding: 8px 12px;
  color: var(--text-secondary);
  border-bottom: 2px solid transparent;
  white-space: nowrap;
}
nav button[aria-pressed="true"] {
  color: var(--ink);
  border-color: currentColor;
}
.content {
  scrollbar-width: thin;
  scrollbar-color: var(--text-secondary) transparent;
  padding: 14px 16px;
  overflow: auto;
  overflow-wrap: anywhere;
}
.metrics {
  flex-wrap: wrap;
  gap: 5px 16px;
  color: var(--text-secondary);
  font-size: 12px;
  margin-bottom: 12px;
}
b {
  color: var(--text-primary);
}
details {
  border-bottom: 1px solid var(--border);
  padding: 8px 0;
}
details details {
  margin-left: 14px;
}
summary {
  cursor: pointer;
  color: var(--text-secondary);
}
article {
  margin: 16px 0;
  border-left: 2px solid var(--ink);
  padding-left: 12px;
}
article.tool_call {
  border-color: var(--tool);
}
article.reasoning {
  border-color: var(--think);
}
h4 {
  text-transform: uppercase;
  font-size: 11px;
  letter-spacing: 0.08em;
  color: var(--ink);
  margin: 10px 0 6px;
}
.tool_call h4,
.tool_call_response h4 {
  color: var(--tool);
}
.reasoning h4,
.reasoning summary {
  color: var(--think);
}
small {
  text-transform: none;
  letter-spacing: normal;
  color: var(--text-secondary);
}
pre {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font: inherit;
  line-height: 1.65;
  margin-top: 6px;
}
</style>
