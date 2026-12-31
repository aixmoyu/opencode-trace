<template>
  <div v-if="loading" class="loading">Loading timeline…</div>
  <div v-else-if="error" class="error-banner">{{ error }} <router-link to="/">Back to sessions</router-link></div>
  <div v-else class="workspace">
    <header class="titlebar">
      <router-link to="/" class="back" aria-label="Back to sessions"
        >‹ Sessions</router-link
      >
      <h2 :title="displayTitle">{{ displayTitle }}</h2>
      <span v-if="displaySubtitle" class="sid">{{ displaySubtitle }}</span>
      <span>{{ records.length }} requests</span>
      <span>{{ formatNumber(metadata?.tokenUsage?.totalTokens) }} tokens</span>
      <button @click="stats = !stats" :aria-expanded="stats">
        Statistics {{ stats ? "▴" : "▾" }}
      </button>
      <button
        @click="download"
        title="Download OpenTelemetry GenAI traces as JSON"
      >
        ↓ OTLP JSON
      </button>
    </header>
    <div v-if="downloadError" class="error-banner">{{ downloadError }}</div>
    <div v-if="missingInputs" class="input-notice" role="status">
      Request body unavailable for {{ missingInputs }} of {{ records.length }} requests.
      User input and tool results may be missing.
    </div>
    <div v-show="stats" class="stats">
      <MetadataCard title="Session Statistics" :sections="metadataSections" />
    </div>
    <ActivityTimeline
      v-if="events.length"
      :key="sessionId"
      :events="events"
      :active="currentEvent?.key"
      :matches="matches"
      :hover="hover"
      :height="chartHeight ?? undefined"
      @hover="hover = $event"
      @pick="jump"
      @focus="focus = $event"
    />
    <Splitter
      v-if="events.length"
      v-model="chartHeight"
      class="chart-grip"
      axis="y"
      :min="100"
      :min-secondary="145"
      label="Resize timeline"
    />
    <div
      class="split"
      :class="{ wide: !inspect }"
      :style="paneSize == null ? undefined : { '--pane': paneSize + 'px' }"
    >
      <section class="ledger">
        <div class="tools">
          <input
            type="search"
            v-model.trim="search"
            aria-label="Filter requests"
            placeholder="Search events…"
          />
          <select v-model="filter" aria-label="Filter by activity">
            <option v-for="item in filters" :key="item">{{ item }}</option>
          </select>
          <select
            class="sort-select"
            aria-label="Sort timeline"
            v-model="sortMode"
          >
            <option value="time_asc">Oldest first</option>
            <option value="time_desc">Newest first</option>
            <option value="duration_asc">Shortest first</option>
            <option value="duration_desc">Longest first</option>
            <option value="gap_asc">Shortest interval</option>
            <option value="gap_desc">Longest interval</option>
          </select>
          <button
            v-if="chronological"
            @click="foldAll"
            :aria-pressed="allFolded"
            :title="allFolded ? 'Expand turns' : 'Collapse turns'"
          >
            {{ allFolded ? "⊞" : "⊟" }} Turns
          </button>
          <button
            @click="foldTools = !foldTools"
            :aria-pressed="foldTools"
            title="Toggle tool calls and results"
          >
            {{ foldTools ? "⊞" : "⊟" }} Calls
          </button>
          <button v-if="!inspect" @click="inspect = true">Inspector ◨</button>
        </div>
        <div class="list" ref="list" @scroll="onScroll">
          <div :style="{ height: offset + 'px' }"></div>
          <template v-for="(item, i) in windowItems" :key="item.key">
            <button
              v-if="item.type === 'turn'"
              class="group"
              :aria-expanded="!folded.has(item.row.turn)"
              @click="toggle(item.row.turn)"
            >
              <span>{{ folded.has(item.row.turn) ? "▸" : "▾" }}</span>
              <strong>{{
                item.row.turn ? "Turn " + item.row.turn : "Before first turn"
              }}</strong>
              <span class="ellipsis">{{ item.preview }}</span>
              <small
                v-if="
                  item.tokens != null &&
                  !search &&
                  filter === filters[0] &&
                  !focus
                "
                class="turn-usage"
                >{{ formatNumber(item.tokens) }} tokens</small
              >
              <small
                >{{ item.count }}
                {{ item.count === 1 ? "request" : "requests" }}</small
              >
            </button>
            <div
              v-else-if="item.type === 'step'"
              class="timeline-card"
              :class="{ selected: selected?.rec.id === item.row.rec.id }"
            >
              <button
                class="step"
                :data-id="item.row.rec.id"
                @click="openStep(item.row)"
                :title="getUrlHost(item.row.rec)"
              >
                <span class="req-num">#{{ item.row.rec.id }}</span>
                <span class="step-kind">{{ item.row.kind }}</span>
                <span class="ellipsis">{{
                  item.row.model || getUrlHost(item.row.rec)
                }}</span>
                <span v-if="item.row.thinking" class="think">Thinking</span>
                <span class="status" :class="{ failed: item.row.failed }">{{
                  item.row.rec.status || (item.row.failed ? "Error" : "")
                }}</span>
                <span>{{ formatExecDuration(item.row.rec) }}</span>
              </button>
              <button
                class="diff"
                v-if="item.row.added || item.row.removed"
                @click="openStep(item.row, 'Changes')"
                :aria-label="'Changes for request ' + item.row.rec.id"
              >
                <span v-if="item.row.added" class="plus"
                  >+{{ item.row.added }}</span
                >
                <span v-if="item.row.removed" class="minus"
                  >−{{ item.row.removed }}</span
                >
              </button>
            </div>
            <button
              v-else-if="item.type === 'fold'"
              class="fold"
              @click="foldTools = false"
            >
              ↳ {{ item.count }} hidden tool events · Show
            </button>
            <button
              v-else
              class="event"
              :data-event="item.event.key"
              :data-kind="item.event.kind"
              :class="{
                selected: currentEvent?.key === item.event.key,
                lit: hover === item.event.key,
              }"
              :aria-pressed="currentEvent?.key === item.event.key"
              @click="pick(item.event)"
              @mouseenter="hover = item.event.key"
              @mouseleave="hover = undefined"
              @keydown.down.prevent="step(first + i, 1)"
              @keydown.up.prevent="step(first + i, -1)"
            >
              <b>{{ item.event.kind }}</b>
              <span class="ellipsis" :title="item.event.text">{{
                item.event.text
              }}</span>
              <small v-if="item.event.execution" :class="{ failed: item.event.execution.failed }">
                {{ item.event.execution.failed ? "Failed · " : "" }}{{ formatDuration(item.event.end - item.event.start) }}
              </small>
              <small
                v-else-if="
                  item.event.kind === 'Assistant' &&
                  (item.row.inputTokens != null ||
                    item.row.outputTokens != null)
                "
                title="Input / output tokens"
              >
                ↑{{
                  item.row.inputTokens == null
                    ? "—"
                    : formatNumber(item.row.inputTokens)
                }}
                ↓{{
                  item.row.outputTokens == null
                    ? "—"
                    : formatNumber(item.row.outputTokens)
                }}
              </small>
            </button>
          </template>
          <div :style="{ height: tail + 'px' }"></div>
          <div v-if="!visible.length" class="empty-state">
            {{ rows.length ? "No matching requests" : "No requests recorded" }}
          </div>
        </div>
        <footer>
          <span>{{ visible.length }} / {{ rows.length }} requests</span>
          <span>{{ events.length }} events</span>
          <button
            v-if="chronological && sortMode === 'time_asc'"
            @click="followLatest"
            :aria-pressed="following"
          >
            ↓ {{ following ? "Following" : "Latest" }}
          </button>
        </footer>
      </section>
      <Splitter
        v-if="inspect"
        v-model="paneSize"
        :min="360"
        :min-secondary="240"
        label="Resize request list"
      />
      <TraceInspector
        v-if="selected && inspect"
        ref="inspector"
        :id="selected.rec.id"
        :session-id="sessionId"
        :change="selected.change"
        :model="selected.model"
        :results="toolResults"
        :tool-executions="selected.toolExecutions"
        :revision="loadedRevision"
        :event="currentEvent"
        @close="inspect = false"
      />
      <div v-else-if="inspect" class="empty-state">No request selected</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, watch, nextTick } from "vue";
import type { format, query } from "@opencode-trace/core";
import { api } from "../composables/useApi";
import { useSSE } from "../composables/useSSE";
import {
  esc,
  formatNumber,
  formatLatency,
  formatDuration,
} from "../utils/format";
import ActivityTimeline from "../components/ActivityTimeline.vue";
import Splitter from "../components/Splitter.vue";
import { requestTiming, requestKind, lane, type Activity, type Kind } from "../utils/trajectory";
import TraceInspector from "../components/TraceInspector.vue";
import MetadataCard from "../components/MetadataCard.vue";

const props = defineProps<{
  sessionId: string;
}>();

interface Record {
  id: number;
  requestAt?: string;
  responseAt?: string;
  request?: { url?: string; method?: string };
  provider?: string;
  purpose?: string;
  status?: number;
  firstChunkMs?: number;
}

type Change = query.RequestChange;

interface RecordMeta {
  id: number;
  inputWarning?: string;
  model?: string;
  user?: string;
  assistant?: string;
  thinking?: boolean;
  calls?: string[];
  toolExecutions?: (format.ToolExecution | null)[];
  callArguments?: string[];
  results?: string[];
  reasoning?: string;
  inputTokens?: number;
  outputTokens?: number;
}

interface TimelineData {
  changes?: Change[];
  recordMeta?: RecordMeta[];
}

interface Metadata {
  tokenUsage?: {
    inputMissTokens: number;
    inputHitTokens: number;
    cacheWriteTokens?: number;
    outputTokens: number;
    totalTokens: number;
    cacheHitRate?: number;
  };
  durationStats?: {
    wallTime: number;
    agentTime: number;
    totalRequestDuration: number;
  };
  latencyStats?: {
    streamRequestCount: number;
    avgTTFT: number;
    maxTTFT: number;
    avgTPOT: number;
    maxTPOT: number;
  };
  subSessions?: string[];
  parentSession?: string | null;
  parentSessionAvailable?: boolean;
}

const loading = ref(true);
const error = ref("");
const records = ref<Record[]>([]);
const timeline = ref<TimelineData>({});
const missingInputs = computed(
  () => timeline.value.recordMeta?.filter((r) => r.inputWarning).length ?? 0,
);
const metadata = ref<Metadata | null>(null);
const session = ref<{ title?: string }>({});
const sortMode = ref("time_asc");

const displayTitle = computed(() => session.value.title || props.sessionId);
const displaySubtitle = computed(() =>
  session.value.title ? props.sessionId : "",
);

const cacheHitRate = computed(() => {
  const rate = metadata.value?.tokenUsage?.cacheHitRate;
  return rate != null ? `${(rate * 100).toFixed(1)}%` : "0%";
});

const userCount = computed(() => rows.value.filter(row => row.kind === "USER").length);
const agentCount = computed(() => rows.value.filter(row => row.kind === "AGENT").length);

const metadataSections = computed(() => {
  if (!metadata.value) return [];

  const sections: any[] = [];

  if (metadata.value.tokenUsage) {
    sections.push({
      title: "Token Usage",
      layout: "inline",
      items: [
        {
          key: "Input (miss)",
          value: formatNumber(metadata.value.tokenUsage.inputMissTokens),
        },
        {
          key: "Input (hit)",
          value: formatNumber(metadata.value.tokenUsage.inputHitTokens),
        },
        ...(metadata.value.tokenUsage.cacheWriteTokens
          ? [{ key: "Cache write", value: formatNumber(metadata.value.tokenUsage.cacheWriteTokens) }]
          : []),
        {
          key: "Output",
          value: formatNumber(metadata.value.tokenUsage.outputTokens),
        },
        {
          key: "Total",
          value: formatNumber(metadata.value.tokenUsage.totalTokens),
          modifier: "highlight",
        },
        { key: "Hit Rate", value: cacheHitRate.value },
      ],
    });
  }

  if (metadata.value.durationStats) {
    const statsDuration = (ms: number) =>
      ms >= 1000 && ms < 60000 ? (ms / 1000).toFixed(3) + "s" : formatDuration(ms);
    const timeItems: any[] = [
      {
        key: "Wall Time",
        value: statsDuration(metadata.value.durationStats.wallTime),
      },
      {
        key: "Agent Time",
        value: statsDuration(metadata.value.durationStats.agentTime),
      },
      {
        key: "Request Time",
        value: statsDuration(
          metadata.value.durationStats.totalRequestDuration,
        ),
      },
    ];

    if (
      metadata.value.latencyStats &&
      metadata.value.latencyStats.streamRequestCount > 0
    ) {
      timeItems.push(
        {
          key: "TTFT",
          value: `${formatLatency(metadata.value.latencyStats.avgTTFT)} / ${formatLatency(metadata.value.latencyStats.maxTTFT)}`,
        },
        {
          key: "TPOT",
          value: `${formatLatency(metadata.value.latencyStats.avgTPOT)} / ${formatLatency(metadata.value.latencyStats.maxTPOT)}`,
        },
      );
    }

    sections.push({
      title: "Time Usage",
      layout: "inline",
      items: timeItems,
    });
  }

  sections.push({
    title: "Requests",
    layout: "inline",
    items: [
      { key: "User", value: formatNumber(userCount.value) },
      { key: "Agent", value: formatNumber(agentCount.value) },
      {
        key: "Auxiliary",
        value: formatNumber(rows.value.length - userCount.value - agentCount.value),
      },
      {
        key: "Total",
        value: formatNumber(rows.value.length),
        modifier: "highlight",
      },
    ],
  });

  if (metadata.value.subSessions && metadata.value.subSessions.length > 0) {
    sections.push({
      title: "Sub Sessions",
      layout: "inline",
      items: metadata.value.subSessions.map((id) => ({
        key: "Session",
        value: id,
        link: `/session/${id}`,
      })),
    });
  }

  if (metadata.value.parentSession) {
    const available = metadata.value.parentSessionAvailable !== false;
    const parent = metadata.value.parentSession;
    sections.push({
      title: "Parent Session",
      layout: "inline",
      items: [
        {
          key: "Session",
          value: available ? parent : parent + " (unavailable)",
          link: available ? `/session/${parent}` : undefined,
        },
      ],
    });
  }

  return sections;
});

const sortedRecords = computed(() => {
  const recs = [...records.value];
  if (sortMode.value === "time_asc") {
    recs.sort((a, b) => a.id - b.id);
  } else if (sortMode.value === "time_desc") {
    recs.sort((a, b) => b.id - a.id);
  } else if (
    sortMode.value === "duration_asc" ||
    sortMode.value === "duration_desc"
  ) {
    recs.sort((a, b) => {
      const aDur = requestTiming(a).duration;
      const bDur = requestTiming(b).duration;
      if (aDur == null || bDur == null) return Number(aDur == null) - Number(bDur == null);
      return sortMode.value === "duration_asc" ? aDur - bDur : bDur - aDur;
    });
  } else if (sortMode.value === "gap_asc" || sortMode.value === "gap_desc") {
    recs.sort((a, b) => {
      const aGap = changes.value.get(a.id)?.interRequestDuration ?? null;
      const bGap = changes.value.get(b.id)?.interRequestDuration ?? null;
      if (aGap === null && bGap === null) return 0;
      if (aGap === null) return 1;
      if (bGap === null) return -1;
      return sortMode.value === "gap_asc" ? aGap - bGap : bGap - aGap;
    });
  }

  return recs;
});

function formatExecDuration(rec: Record): string {
  const { duration } = requestTiming(rec);
  return duration == null ? "—" : formatDuration(duration);
}

const filters = [
  "All activity",
  "User",
  "Assistant",
  "Thinking",
  "Tools",
  "Compaction",
  "Errors",
  "Removed",
];
const filter = ref(filters[0]);
const search = ref("");
const stats = ref(false);
const downloadError = ref("");
const active = ref<number>();
const list = ref<HTMLElement>();
const changes = computed(
  () => new Map(timeline.value.changes?.map((c) => [c.requestId, c])),
);
const toolResults = computed(() => {
  const results = new Map<string, { id: number; content: string }[]>();
  for (const change of changes.value.values()) {
    for (const entry of change.delta?.msgs ?? []) {
      for (const block of entry.added ?? []) {
        if (block.type === "tr" && block.toolCallId) {
          const matches = results.get(block.toolCallId) ?? [];
          matches.push({ id: change.requestId, content: block.content });
          results.set(block.toolCallId, matches);
        }
      }
    }
  }
  return results;
});
const rows = computed(() => {
  const summaries = new Map(timeline.value.recordMeta?.map((r) => [r.id, r]));
  let turn = 0;
  return [...records.value]
    .sort((a, b) => a.id - b.id)
    .map((rec) => {
      const change = changes.value.get(rec.id) ?? null;
      const kind = requestKind(rec.purpose, change?.isUserCall);
      const user = kind === "USER";
      if (user || (!turn && kind === "AGENT")) turn++;
      const delta = change?.delta;
      const blocks = delta?.msgs.flatMap((m) => m.added ?? []) ?? [];
      const groups = [delta?.sys, delta?.tool, ...(delta?.msgs ?? [])];
      const added = groups.reduce((n, g) => n + (g?.added?.length ?? 0), 0);
      const removed = groups.reduce((n, g) => n + (g?.removed?.length ?? 0), 0);
      const summary = summaries.get(rec.id);
      const tools = summary?.calls ?? [];
      const resultPreviews =
        summary?.results ??
        blocks
          .filter((b) => b.type === "tr")
          .map((b) => b.content.slice(0, 150) || b.toolCallId);
      const results = resultPreviews.length;
      const thinking = summary?.thinking;
      const prompt = summary?.user;
      const answer = summary?.assistant;
      const failed = rec.status === 0 || (rec.status ?? 0) >= 400;
      const model = summary?.model;
      const categories = [
        filters[0],
        user && "User",
        (answer || thinking || tools.length) && "Assistant",
        thinking && "Thinking",
        (results || tools.length) && "Tools",
        kind === "COMPACTION" && "Compaction",
        failed && "Errors",
        removed && "Removed",
      ];
      return {
        rec,
        model,
        callArguments: summary?.callArguments,
        toolExecutions: summary?.toolExecutions,
        resultPreviews,
        reasoning: summary?.reasoning,
        inputTokens: summary?.inputTokens,
        outputTokens: summary?.outputTokens,
        turn,
        kind,
        change,
        tools,
        results,
        thinking,
        prompt,
        answer,
        added,
        removed,
        failed,
        categories,
        blocks,
      };
    });
});
const visible = computed(() => {
  const order = new Map(sortedRecords.value.map((r, i) => [r.id, i]));
  const needle = search.value.toLowerCase();
  return rows.value
    .filter(
      (r) =>
        (!focus.value || focus.value.has(r.rec.id)) &&
        r.categories.includes(filter.value) &&
        (!needle ||
          [
            r.rec.id,
            r.model,
            r.rec.request?.url,
            r.kind,
            r.prompt,
            r.answer,
            r.reasoning,
            ...r.tools,
            ...r.resultPreviews,
            ...(r.callArguments ?? []),
            ...(r.toolExecutions?.flatMap(t => t?.children?.map(c => c.name) ?? []) ?? []),
            JSON.stringify(r.blocks),
          ]
            .join(" ")
            .toLowerCase()
            .includes(needle)),
    )
    .sort((a, b) => order.get(a.rec.id)! - order.get(b.rec.id)!);
});
const selected = computed(
  () =>
    visible.value.find((r) => r.rec.id === active.value) ?? visible.value[0],
);
const inspect = ref(true);
// Pane sizes persist across sessions; null keeps the responsive CSS default.
function stored(key: string) {
  const read = () => {
    try {
      const raw = localStorage.getItem(key);
      const value = raw == null ? NaN : Number(raw);
      return Number.isFinite(value) && value > 0 ? value : null;
    } catch {
      return null;
    }
  };
  const size = ref<number | null>(read());
  watch(size, (value) => {
    try {
      if (value == null) localStorage.removeItem(key);
      else localStorage.setItem(key, String(value));
    } catch {
      // Storage is unavailable: the size just won't persist.
    }
  });
  return size;
}
const chartHeight = stored("ot-chart-height");
const paneSize = stored("ot-pane-size");
const inspector = ref<InstanceType<typeof TraceInspector>>();
const activeKey = ref<string>();
const hover = ref<string>();
const focus = ref<Set<number> | null>(null);
const folded = ref(new Set<number>());
const foldTools = ref(false);
const chronological = computed(() => sortMode.value.startsWith("time"));
type Row = (typeof rows.value)[number];
function activities(row: Row) {
  const { rec, turn, change } = row;
  const { start, end } = requestTiming(rec);
  const items: Activity[] = [];
  function add(
    kind: Kind,
    text: string,
    at: number,
    until = at,
    callIndex?: number,
    execution?: format.ToolExecution,
    suffix = "",
  ) {
    items.push({
      key: rec.id + "-" + kind + "-" + (callIndex ?? 0) + suffix,
      id: rec.id,
      turn,
      kind,
      text,
      start: at,
      end: until,
      firstChunkMs: !execution && until > at ? rec.firstChunkMs : undefined,
      execution,
      callIndex,
    });
  }
  const d = change?.delta;
  if (d?.sys || d?.tool) {
    const text = d.sys?.added
      ?.find((b) => b.type === "text")
      ?.text.slice(0, 160);
    const parts = [
      text || (d.sys ? "System instructions changed" : ""),
      d.tool
        ? "Tools +" +
          (d.tool.added?.length ?? 0) +
          " −" +
          (d.tool.removed?.length ?? 0)
        : "",
    ];
    add("System", parts.filter(Boolean).join(" · "), start);
  }
  if (row.kind === "USER") add("User", row.prompt || "User input", start);
  row.resultPreviews.forEach((text, i) => add("Result", text, start, start, i));
  const kind: Kind = row.failed
    ? "Error"
    : row.kind === "COMPACTION"
      ? "Compaction"
      : row.kind === "TITLE"
        ? "Title"
        : row.kind === "GENERATE"
          ? "Generate"
          : "Assistant";
  add(
    kind,
    row.answer ||
      row.reasoning ||
      (row.thinking
        ? "Thinking"
        : row.tools.length
          ? "Calling " + row.tools.join(", ")
          : row.model || getUrlHost(rec)),
    start,
    end,
  );
  row.tools.forEach((name, i) => {
    const args = row.callArguments?.[i];
    const execution = row.toolExecutions?.[i] ?? undefined;
    add("Tool", args && args !== "{}" ? name + "  " + args : name,
      execution?.start ?? end, execution?.end ?? end, i, execution);
    execution?.children?.forEach((child, j) =>
      add("Tool", "↳ " + child.name, child.start, child.end, i, child, "-" + j),
    );
  });
  return items;
}
const activityById = computed(
  () => new Map(rows.value.map((row) => [row.rec.id, activities(row)])),
);
const events = computed(() => [...activityById.value.values()].flat());
const matches = computed(() => new Set(visible.value.map((row) => row.rec.id)));
const currentEvent = computed(() => {
  const group = activityById.value.get(selected.value?.rec.id ?? -1);
  return (
    group?.find((e) => e.key === activeKey.value) ??
    group?.find((e) => lane(e.kind) === 1)
  );
});
const turns = computed(() => {
  const groups = new Map<
    number,
    { count: number; preview: string; tokens: number | null }
  >();
  for (const row of visible.value) {
    const group = groups.get(row.turn) ?? { count: 0, preview: "", tokens: 0 };
    group.count++;
    if (row.inputTokens == null || row.outputTokens == null)
      group.tokens = null;
    else if (group.tokens != null)
      group.tokens += row.inputTokens + row.outputTokens;
    if (row.kind === "USER" && !group.preview && row.prompt) group.preview = row.prompt;
    groups.set(row.turn, group);
  }
  return groups;
});
function toggle(turn: number) {
  if (!folded.value.delete(turn)) folded.value.add(turn);
}
const allFolded = computed(
  () =>
    turns.value.size > 0 &&
    [...turns.value.keys()].every((t) => folded.value.has(t)),
);
function foldAll() {
  folded.value = allFolded.value ? new Set() : new Set(turns.value.keys());
}
type Line = { key: string; row: Row } & (
  | { type: "turn"; preview: string; count: number; tokens: number | null }
  | { type: "step" }
  | { type: "fold"; count: number }
  | { type: "event"; event: Activity }
);
const lines = computed(() => {
  const output: Line[] = [];
  for (const [index, row] of visible.value.entries()) {
    if (chronological.value) {
      if (visible.value[index - 1]?.turn !== row.turn)
        output.push({
          type: "turn",
          row,
          key: "turn" + row.turn,
          ...turns.value.get(row.turn)!,
        });
      if (folded.value.has(row.turn)) continue;
    }
    output.push({ type: "step", key: "step" + row.rec.id, row });
    let hidden = 0;
    for (const event of activityById.value.get(row.rec.id) ?? []) {
      if (foldTools.value && lane(event.kind) === 2) {
        hidden++;
        continue;
      }
      output.push({ type: "event", row, event, key: event.key });
    }
    if (hidden)
      output.push({
        type: "fold",
        key: "fold" + row.rec.id,
        row,
        count: hidden,
      });
  }
  return output;
});
// All ledger rows share a height so jumping to a virtualized event stays exact.
const rowHeight = 32;
const scrollTop = ref(0);
const size = ref(640);
const first = computed(() =>
  Math.max(
    0,
    Math.min(lines.value.length - 1, Math.floor(scrollTop.value / rowHeight)) -
      10,
  ),
);
const offset = computed(() => first.value * rowHeight);
const windowItems = computed(() =>
  lines.value.slice(
    first.value,
    first.value + Math.ceil(size.value / rowHeight) + 21,
  ),
);
const tail = computed(
  () =>
    Math.max(0, lines.value.length - first.value - windowItems.value.length) *
    rowHeight,
);
const following = ref(false);
watch(list, (element, _, cleanup) => {
  if (!element || typeof ResizeObserver === "undefined") return;
  const observer = new ResizeObserver(() => {
    size.value = element.clientHeight;
    if (following.value) followLatest();
    else if (activeKey.value)
      reveal(lines.value.findIndex((item) => item.key === activeKey.value));
  });
  observer.observe(element);
  cleanup(() => observer.disconnect());
});
function onScroll() {
  const el = list.value!;
  scrollTop.value = el.scrollTop;
  if (el.scrollHeight - el.scrollTop - el.clientHeight > 10)
    following.value = false;
}
function reveal(index: number) {
  const el = list.value;
  if (!el || index < 0) return;
  const y = index * rowHeight;
  if (y < el.scrollTop || y + rowHeight > el.scrollTop + el.clientHeight) {
    scrollTop.value = el.scrollTop = Math.max(0, y - el.clientHeight / 2);
  }
}
async function followLatest() {
  const row = visible.value.at(-1);
  if (!row) return;
  following.value = true;
  folded.value.delete(row.turn);
  active.value = row.rec.id;
  activeKey.value = undefined;
  await nextTick();
  if (list.value)
    scrollTop.value = list.value.scrollTop = Math.max(
      0,
      list.value.scrollHeight - list.value.clientHeight,
    );
}
watch(
  () => visible.value.at(-1)?.rec.id,
  (id, prev) => {
    if (following.value && id !== prev) followLatest();
  },
);
watch([filter, search, focus, sortMode], () => {
  following.value = false;
  folded.value.clear();
  if (search.value || filter.value === "Tools") foldTools.value = false;
  scrollTop.value = 0;
  if (list.value) list.value.scrollTop = 0;
  if (active.value != null && selected.value?.rec.id === active.value) {
    nextTick(() =>
      reveal(
        lines.value.findIndex((line) => line.key === currentEvent.value?.key),
      ),
    );
  }
});
async function openStep(row: Row, tab = "Summary") {
  following.value = false;
  active.value = row.rec.id;
  activeKey.value = undefined;
  inspect.value = true;
  await nextTick();
  inspector.value?.show(tab);
}
async function pick(event: Activity) {
  following.value = false;
  active.value = event.id;
  activeKey.value = event.key;
  inspect.value = true;
  await nextTick();
  inspector.value?.show(event.kind === "System" ? "Changes" : "Summary", event);
}
async function step(index: number, direction: number) {
  let i = index + direction;
  while (lines.value[i] && lines.value[i].type !== "event") i += direction;
  const line = lines.value[i];
  if (line?.type !== "event") return;
  reveal(i);
  await pick(line.event);
  list.value
    ?.querySelector<HTMLElement>('[data-event="' + line.key + '"]')
    ?.focus({ preventScroll: true });
}
async function jump(event: Activity) {
  if (!matches.value.has(event.id)) {
    filter.value = filters[0];
    search.value = "";
  }
  folded.value.delete(event.turn);
  if (lane(event.kind) === 2) foldTools.value = false;
  await pick(event);
  reveal(lines.value.findIndex((item) => item.key === event.key));
}
async function download() {
  downloadError.value = "";
  try {
    const data = await api(
      "sessions/" + encodeURIComponent(props.sessionId) + "/otlp",
    );
    const link = document.createElement("a");
    link.href = URL.createObjectURL(
      new Blob([JSON.stringify(data)], { type: "application/json" }),
    );
    link.download = props.sessionId + ".otlp.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  } catch (e) {
    downloadError.value = (e as Error).message;
  }
}

function getUrlHost(rec: Record): string {
  try {
    return rec.request?.url
      ? new URL(rec.request.url).host
      : rec.request?.url || "";
  } catch {
    return rec.request?.url || "";
  }
}

const loadedRevision = ref(0);
let generation = 0;
async function loadTimeline() {
  const current = ++generation;
  error.value = "";
  try {
    const [data, tl, meta] = await Promise.all([
      api<any>(`sessions/${encodeURIComponent(props.sessionId)}?summary=1`),
      api<TimelineData>(
        `sessions/${encodeURIComponent(props.sessionId)}/timeline`,
      ),
      api<Metadata>(`sessions/${encodeURIComponent(props.sessionId)}/metadata`),
    ]);
    if (current !== generation) return;
    records.value = data.records || [];
    timeline.value = tl;
    metadata.value = meta;
    session.value = data.session || {};
    loadedRevision.value = refreshKey.value;
  } catch (e) {
    if (current !== generation) return;
    error.value = `Failed to load session: ${esc((e as Error).message)}`;
  } finally {
    if (current === generation) {
      const initial = loading.value;
      loading.value = false;
      if (initial && lines.value.length > 50 && sortMode.value === "time_asc")
        followLatest();
    }
  }
}

onMounted(loadTimeline);

const { refreshKey } = useSSE();

watch(refreshKey, loadTimeline);
watch(
  () => props.sessionId,
  () => {
    loading.value = true;
    active.value = undefined;
    activeKey.value = undefined;
    following.value = false;
    folded.value.clear();
    focus.value = null;
    scrollTop.value = 0;
    search.value = "";
    filter.value = filters[0];
    loadTimeline();
  },
);
</script>

<style scoped>
:global(main:has(.workspace)) {
  padding: 0;
}
.workspace {
  --ink: #85b9ff;
  --think: #c6a4fd;
  --tool: #f4bb68;
  --result: #68d6b0;
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: auto;
  font:
    13px/1.5 system-ui,
    sans-serif;
  font-variant-numeric: tabular-nums;
}
:global([data-theme="light"] .workspace) {
  --ink: #1d63b8;
  --think: #8151bb;
  --tool: #98560a;
  --result: #087c5a;
}
.input-notice {
  padding: 5px 14px;
  background: color-mix(in srgb, var(--tool) 9%, transparent);
  border-bottom: 1px solid var(--border);
}
.titlebar,
.tools,
footer,
.group,
.step,
.event,
.timeline-card {
  display: flex;
  align-items: center;
  gap: 10px;
}
.titlebar,
.tools,
footer {
  padding: 8px 14px;
  flex-wrap: wrap;
  border-bottom: 1px solid var(--border);
  font-size: 12px;
  flex: none;
}
.back {
  color: var(--text-secondary);
  text-decoration: none;
}
.back:hover {
  color: var(--ink);
}
.titlebar h2 {
  font-size: 15px;
  max-width: 40vw;
  font-weight: 600;
}
.titlebar span,
small,
.tools button,
footer,
.step,
.group,
.fold {
  color: var(--text-secondary);
}
.titlebar button:first-of-type,
footer button {
  margin-left: auto;
}
.titlebar button,
.tools button[aria-pressed="true"],
footer button,
.req-num {
  color: var(--ink);
}
.titlebar button:hover,
.tools button:hover,
footer button:hover {
  text-decoration: underline;
}
.stats {
  max-height: 35%;
  overflow: auto;
  flex: none;
}
.chart-grip {
  flex: none;
  height: 6px;
}
.split {
  --grip: 6px;
  /* The request list keeps its own size; the inspector takes the rest. */
  grid-template-columns:
    minmax(0, clamp(360px, var(--pane, 53%), calc(100% - 246px)))
    var(--grip)
    minmax(0, 1fr);
  flex: 1;
  min-height: 145px;
  display: grid;
}
.split.wide {
  grid-template-columns: 100%;
}
.ledger {
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  container-type: inline-size;
}
.tools {
  gap: 8px;
  padding: 7px 10px;
  flex-wrap: nowrap;
}
.tools button {
  white-space: nowrap;
}
input,
select {
  background: var(--bg-tertiary);
  color: inherit;
  border: 1px solid var(--border);
  padding: 4px 6px;
  font: inherit;
  border-radius: 5px;
  min-width: 0;
}
select option {
  color: var(--text-primary);
  background: var(--bg-secondary);
}
input {
  flex: 1 1 120px;
}
.list {
  scrollbar-width: thin;
  scrollbar-color: var(--text-secondary) transparent;
  overflow: auto;
  flex: 1;
  overflow-anchor: none;
}
.group,
.timeline-card,
.event,
.fold {
  width: 100%;
  height: 32px;
  border-bottom: 1px solid var(--border);
  padding: 0 12px;
  text-align: left;
}
.group {
  background: var(--bg-secondary);
  font-size: 12px;
}
.group strong {
  white-space: nowrap;
  font-weight: 600;
  color: var(--text-primary);
}
small {
  font-size: 11px;
  white-space: nowrap;
}
.titlebar h2,
.sid,
.ellipsis {
  white-space: nowrap;
  text-overflow: ellipsis;
  overflow: hidden;
}
.ellipsis {
  flex: 1;
  min-width: 0;
}
.timeline-card {
  gap: 6px;
  font-size: 12px;
  background: var(--bg-tertiary);
}
.step {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  text-align: left;
  height: 100%;
}
.step-kind {
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.06em;
}
.req-num,
.status,
.diff,
small {
  font-family: var(--font-family);
  font-size: 11px;
}
.diff {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
  min-width: 60px;
  text-align: right;
  padding: 2px 4px;
}
.diff:hover {
  background: var(--bg-hover);
  border-radius: 4px;
}
.event {
  --color: var(--think);
  position: relative;
  padding-left: 32px;
  font-size: 13px;
}
.event:before {
  content: "";
  position: absolute;
  left: 18px;
  height: 100%;
  border-left: 1px solid var(--border);
}
.event:after {
  content: "";
  position: absolute;
  left: 16px;
  height: 5px;
  width: 5px;
  background: var(--color);
  border-radius: 50%;
}
.event b {
  color: var(--color);
  font-weight: 500;
  width: 75px;
  font-size: 12px;
}
.event[data-kind="System"] {
  --color: var(--text-secondary);
}
.event[data-kind="User"] {
  --color: var(--ink);
}
.event[data-kind="Tool"] {
  --color: var(--tool);
}
.event[data-kind="Result"] {
  --color: var(--result);
}
.event small.failed { color: var(--removed-border); }
.event[data-kind="Error"] {
  --color: var(--removed-border);
}
.event[data-kind="Tool"] .ellipsis,
.event[data-kind="Result"] .ellipsis {
  font: 12px var(--font-family);
}
.event:hover,
.event.lit,
.timeline-card:hover,
.fold:hover,
.group:hover {
  background: var(--bg-hover);
}
.event.selected {
  box-shadow: inset 3px 0 var(--ink);
  background: color-mix(in srgb, var(--ink) 13%, transparent);
}
.timeline-card.selected .ellipsis {
  color: var(--text-primary);
}
.fold {
  padding-left: 32px;
  font-size: 12px;
}
.think {
  color: var(--think);
}
.plus,
.status {
  color: var(--added-border);
}
.minus,
.failed {
  color: var(--removed-border);
}
footer {
  border-top: 1px solid var(--border);
  border-bottom: 0;
  padding-block: 4px;
  font-size: 11px;
}
@container (max-width:550px) {
  .tools {
    gap: 4px;
    padding: 5px;
    font-size: 11px;
  }
  .tools select {
    max-width: 23%;
  }
  .tools input {
    flex-basis: 60px;
  }
  .event {
    padding-left: 23px;
    gap: 6px;
  }
  .event:before {
    left: 12px;
  }
  .event:after {
    left: 10px;
  }
  .event b {
    width: 60px;
  }
  .step {
    gap: 6px;
  }
  .turn-usage,
  .step-kind {
    display: none;
  }
}
@media (max-width: 940px) {
  .split:not(.wide) {
    min-height: 202px;
    grid-template-columns: 100%;
    grid-template-rows:
      minmax(0, clamp(120px, var(--pane, 44%), calc(100% - 126px)))
      var(--grip)
      minmax(0, 1fr);
  }
  .sid,
  .titlebar span:last-of-type,
  footer {
    display: none;
  }
  .titlebar {
    padding: 5px 10px;
    gap: 4px 10px;
  }
  .titlebar h2 {
    max-width: 54vw;
    font-size: 13px;
  }
  .titlebar span {
    font-size: 11px;
  }
}
@media (min-width: 760px) and (max-width: 940px) and (max-height: 520px) {
  .split:not(.wide) {
    min-height: 150px;
    grid-template-columns:
      minmax(0, clamp(360px, var(--pane, 50%), calc(100% - 246px)))
      var(--grip)
      minmax(0, 1fr);
    grid-template-rows: 100%;
  }
}
</style>
