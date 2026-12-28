import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { ref } from "vue";
import { createRouter, createMemoryHistory } from "vue-router";
import { RouterLinkStub } from "@vue/test-utils";

let refreshKey = ref(0);
vi.mock("../composables/useSSE", () => ({
  useSSE: () => ({ refreshKey, lastEvent: ref(null), connected: ref(false) }),
}));

import TimelineView from "./TimelineView.vue";

function mockResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

const router = createRouter({
  history: createMemoryHistory(),
  routes: [
    { path: "/", name: "sessions", component: { template: "<div />" } },
    {
      path: "/session/:sessionId",
      name: "timeline",
      component: { template: "<div />" },
      props: true,
    },
    {
      path: "/session/:sessionId/record/:recordId",
      name: "record",
      component: { template: "<div />" },
      props: true,
    },
  ],
});

const baseSession = {
  session: { title: "My Session" },
  records: [
    {
      id: 1,
      requestAt: "2024-01-01T00:00:00Z",
      responseAt: "2024-01-01T00:00:02Z",
      request: { url: "https://api.example.com/v1/chat", method: "POST" },
      provider: "openai",
    },
    {
      id: 2,
      requestAt: "2024-01-01T00:00:05Z",
      responseAt: "2024-01-01T00:00:08Z",
      request: { url: "https://api.example.com/v1/chat", method: "POST" },
      provider: "openai",
    },
  ],
};

const baseTimeline = {
  changes: [
    { requestId: 1, isUserCall: true, interRequestDuration: 1000 },
    { requestId: 2, isUserCall: false, interRequestDuration: 2000 },
  ],
  recordMeta: [
    { id: 1, model: "gpt-4" },
    { id: 2, model: "gpt-3.5-turbo" },
  ],
};

const baseMetadata = {
  tokenUsage: {
    inputMissTokens: 100,
    inputHitTokens: 50,
    outputTokens: 200,
    totalTokens: 350,
    cacheHitRate: 0.333,
  },
  durationStats: { wallTime: 8000, agentTime: 5000, totalRequestDuration: 5000 },
};

async function mountTimeline() {
  await router.push("/session/sess-1");
  await router.isReady();
  return mount(TimelineView, {
    props: { sessionId: "sess-1" },
    global: {
      plugins: [router],
      stubs: { "router-link": RouterLinkStub },
    },
  });
}

function setFetchResponses() {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith("/timeline")) return mockResponse(baseTimeline);
    if (url.endsWith("/metadata")) return mockResponse(baseMetadata);
    return mockResponse(baseSession);
  });
}

describe("TimelineView", () => {
  beforeEach(() => {
    refreshKey = ref(0);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sizes model bars by duration by default and can show idle time or equal events", async () => {
    setFetchResponses();
    const wrapper = await mountTimeline();
    await flushPromises();
    const bars = () => wrapper.findAll('.mark[data-kind="Assistant"]')
      .map(mark => (mark.element as HTMLElement).style);
    const switchTo = (mode: string) => wrapper.findAll(".modes button")
      .find(button => button.text() === mode)!.trigger("click");
    // 2 s and 3 s requests with 3 s idle between them.
    expect(wrapper.get('.modes [aria-pressed="true"]').text()).toBe("Active");
    expect(bars().map(s => [s.left, s.width])).toEqual([["0%", "40%"], ["40%", "60%"]]);
    expect(wrapper.findAll(".tick").at(-1)?.text()).toBe("5.0s");
    await switchTo("Elapsed");
    expect(bars().map(s => [s.left, s.width])).toEqual([["0%", "25%"], ["62.5%", "37.5%"]]);
    expect(wrapper.findAll(".tick").at(-1)?.text()).toBe("8.0s");
    await switchTo("Events");
    expect(new Set(wrapper.findAll(".mark").map(m => (m.element as HTMLElement).style.width)).size).toBe(1);
    wrapper.unmount();
  });

  it("draws parallel tool spans at actual widths and keeps unmeasured tools as markers", async () => {
    const start = Date.parse(baseSession.records[0].responseAt) + 100;
    const tool = { name: "read", callId: "a", start, end: start + 1000, failed: false };
    const recordMeta = [{
      id: 1, calls: ["read", "read", "unknown"],
      toolExecutions: [tool, { ...tool, callId: "b", end: start + 500, failed: true }, null],
    }];
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const url = String(input);
      if (url.endsWith("/timeline")) return mockResponse({ ...baseTimeline, recordMeta });
      if (url.endsWith("/metadata")) return mockResponse(baseMetadata);
      if (url.endsWith("/genai")) return mockResponse({
        "gen_ai.input.messages": [],
        "gen_ai.output.messages": [{ role: "assistant", parts: [
          { type: "tool_call", id: "a", name: "read", arguments: {} },
          { type: "tool_call", id: "b", name: "read", arguments: {} },
        ] }],
      });
      return mockResponse(baseSession);
    });
    const wrapper = await mountTimeline();
    await flushPromises();
    const timed = wrapper.findAll('.mark[data-kind="Tool"]:not(.point)');
    expect(timed).toHaveLength(2);
    const [long, short] = timed.map(m => (m.element as HTMLElement).style);
    expect(long.left).toBe(short.left);
    expect(parseFloat(long.width)).toBeCloseTo(100 / 6);
    expect(parseFloat(short.width)).toBeCloseTo(50 / 6);
    expect(short.getPropertyValue("--lane")).not.toBe(long.getPropertyValue("--lane"));
    expect(wrapper.get('.mark.point[data-kind="Tool"]').attributes("aria-label")).toContain("unknown");
    expect(wrapper.findAll(".tick").at(-1)?.text()).toBe("6.0s");
    await timed[1].trigger("click");
    await flushPromises();
    expect(wrapper.get(".event.selected").text()).toContain("Failed · 500ms");
    expect(wrapper.get(".inspector .target").text()).toContain("read · 500ms · Failed");
    await wrapper.findAll(".modes button").find(b => b.text() === "Elapsed")!.trigger("click");
    expect(parseFloat((timed[0].element as HTMLElement).style.left)).toBeCloseTo(26.25);
    wrapper.unmount();
  });

  it("keeps zero-time requests distinguishable and invalid durations unknown", async () => {
    const records = [
      ...baseSession.records.map(r => ({ ...r, responseAt: r.requestAt })),
      { ...baseSession.records[0], id: 3, requestAt: "invalid" },
      { ...baseSession.records[1], id: 4, responseAt: baseSession.records[0].requestAt },
    ];
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const url = String(input);
      if (url.endsWith("/timeline")) return mockResponse(baseTimeline);
      if (url.endsWith("/metadata")) return mockResponse(baseMetadata);
      return mockResponse({ ...baseSession, records });
    });
    const wrapper = await mountTimeline();
    await flushPromises();
    const modes = wrapper.findAll(".modes button");
    expect(modes[0].attributes("aria-pressed")).toBe("true");
    expect(modes[1].attributes("disabled")).toBeDefined();
    expect(modes[2].attributes("disabled")).toBeUndefined();
    expect(wrapper.findAll(".step").map(r => r.text().endsWith("—"))).toEqual([false, false, true, true]);
    await modes[2].trigger("click");
    expect(wrapper.findAll(".tick").at(-1)?.text()).toBe("5.0s");
    wrapper.unmount();
  });

  it("falls back to events until durations arrive and respects a manual scale on refresh", async () => {
    let records = baseSession.records.map(r => ({ ...r, requestAt: "", responseAt: "" }));
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const url = String(input);
      if (url.endsWith("/timeline")) return mockResponse(baseTimeline);
      if (url.endsWith("/metadata")) return mockResponse(baseMetadata);
      return mockResponse({ ...baseSession, records });
    });
    const wrapper = await mountTimeline();
    await flushPromises();
    const scale = () => wrapper.get('.modes [aria-pressed="true"]');
    expect(scale().text()).toBe("Events");
    expect(wrapper.get(".hint").text()).toContain("No recorded durations");
    expect(wrapper.findAll(".mark").length).toBeGreaterThan(0);
    records = baseSession.records;
    refreshKey.value++;
    await flushPromises();
    expect(scale().text()).toBe("Active");
    await wrapper.findAll(".modes button").find(b => b.text() === "Events")!.trigger("click");
    refreshKey.value++;
    await flushPromises();
    expect(scale().text()).toBe("Events");
    wrapper.unmount();
  });

  it.each([true, false])("shows a parent link only when available (%s)", async available => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const url = String(input);
      if (url.endsWith("/timeline")) return mockResponse(baseTimeline);
      if (url.endsWith("/metadata")) return mockResponse({
        ...baseMetadata, parentSession: "base", parentSessionAvailable: available,
      });
      return mockResponse(baseSession);
    });
    const wrapper = await mountTimeline();
    await flushPromises();
    const stats = wrapper.get(".stats");
    expect(stats.text()).toContain(available ? "base" : "base (unavailable)");
    expect(stats.find(".stat-link").exists()).toBe(available);
    if (available) expect(stats.getComponent(RouterLinkStub).props("to")).toBe("/session/base");
    wrapper.unmount();
  });

  it("keeps the user prompt and counts auxiliary calls separately", async () => {
    const records = ["chat", "title", "compaction", "generate"].map((purpose, i) => ({
      ...baseSession.records[0], id: i + 1, purpose,
    }));
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const url = String(input);
      if (url.endsWith("/timeline")) return mockResponse({
        changes: records.map(r => ({ requestId: r.id, isUserCall: true })),
        recordMeta: records.map(r => ({ id: r.id, user: r.id === 1 ? "Review login flow" : "Auxiliary command" })),
      });
      if (url.endsWith("/metadata")) return mockResponse(baseMetadata);
      return mockResponse({ ...baseSession, records });
    });
    const wrapper = await mountTimeline();
    await flushPromises();
    expect(wrapper.find(".group .ellipsis").text()).toBe("Review login flow");
    expect(wrapper.findAll(".step-kind").map(node => node.text())).toEqual(["USER", "TITLE", "COMPACTION", "GENERATE"]);
    const stats = wrapper.findAll(".stats .stat-item").map(node => node.text());
    expect(stats).toEqual(expect.arrayContaining(["User1", "Agent0", "Auxiliary3", "Total4"]));
  });

  it("follows the previous record without fetching the deleted selection", async () => {
    let records = baseSession.records;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const url = String(input);
      if (url.endsWith("/timeline")) return mockResponse(baseTimeline);
      if (url.endsWith("/metadata")) return mockResponse(baseMetadata);
      return mockResponse({ ...baseSession, records });
    });
    const wrapper = await mountTimeline();
    await flushPromises();
    await wrapper.find("footer button").trigger("click");
    await flushPromises();
    expect(wrapper.find(".selected .req-num").text()).toBe("#2");
    fetch.mockClear();
    records = records.slice(0, 1);
    refreshKey.value++;
    await flushPromises();
    expect(wrapper.find(".selected .req-num").text()).toBe("#1");
    expect(wrapper.find("footer button").text()).toContain("Following");
    expect(fetch.mock.calls.some(([url]) => String(url).includes("/records/2"))).toBe(false);
    wrapper.unmount();
  });

  it("updates Errors when an existing request changes status", async () => {
    let status = 200;
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const url = String(input);
      if (url.endsWith("/timeline")) return mockResponse(baseTimeline);
      if (url.endsWith("/metadata")) return mockResponse(baseMetadata);
      return mockResponse({ ...baseSession, records: baseSession.records.map(r => ({
        ...r, status: r.id === 1 ? 200 : status,
      })) });
    });
    const wrapper = await mountTimeline();
    await flushPromises();
    await wrapper.get('[aria-label="Filter by activity"]').setValue("Errors");
    expect(wrapper.findAll(".timeline-card")).toHaveLength(0);
    status = 429;
    refreshKey.value++;
    await flushPromises();
    expect(wrapper.findAll(".timeline-card")).toHaveLength(1);
    expect(wrapper.get(".status.failed").text()).toBe("429");
    wrapper.unmount();
  });

  it("shows recovery instructions instead of the generic HTTP status", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(mockResponse({
      error: "Conflict", message: "Open each directory separately with --trace-dir.",
    }, 409));
    const wrapper = await mountTimeline();
    await flushPromises();
    expect(wrapper.get(".error-banner").text()).toContain("--trace-dir");
    wrapper.unmount();
  });

  it("renders loading state initially", async () => {
    vi.spyOn(globalThis, "fetch").mockReturnValue(new Promise(() => {}));
    const wrapper = await mountTimeline();
    expect(wrapper.find(".loading").exists()).toBe(true);
    expect(wrapper.html()).toContain("Loading timeline");
  });

  it("renders error state on fetch failure", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(mockResponse({}, 500));
    const wrapper = await mountTimeline();
    await flushPromises();
    expect(wrapper.find(".error-banner").exists()).toBe(true);
    expect(wrapper.html()).toContain("Failed to load session");
  });

  it("renders the title, subtitle, and record count", async () => {
    setFetchResponses();
    const wrapper = await mountTimeline();
    await flushPromises();
    expect(wrapper.html()).toContain("My Session");
    expect(wrapper.html()).toContain("sess-1");
    expect(wrapper.html()).toContain("2 requests");
  });

  it("falls back to sessionId when no session title is set", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/timeline")) return mockResponse(baseTimeline);
      if (url.endsWith("/metadata")) return mockResponse(baseMetadata);
      return mockResponse({ session: {}, records: [] });
    });
    const wrapper = await mountTimeline();
    await flushPromises();
    expect(wrapper.html()).toContain("sess-1");
  });

  it("renders the metadata card with token usage", async () => {
    setFetchResponses();
    const wrapper = await mountTimeline();
    await flushPromises();
    expect(wrapper.html()).toContain("Session Statistics");
    expect(wrapper.html()).toContain("Token Usage");
  });

  it("renders timeline cards with URL hosts and call-type tags", async () => {
    setFetchResponses();
    const wrapper = await mountTimeline();
    await flushPromises();
    const cards = wrapper.findAll(".timeline-card");
    expect(cards).toHaveLength(2);
    expect(wrapper.html()).toContain("api.example.com");
    expect(wrapper.html()).toContain("USER");
    expect(wrapper.html()).toContain("AGENT");
  });

  it("changes projections and reopens a closed inspector on event selection", async () => {
    setFetchResponses();
    const wrapper=await mountTimeline();
    await flushPromises();
    const modes=wrapper.findAll(".modes button");
    await modes[1].trigger("click");
    expect(wrapper.findAll(".tick").at(-1)?.text()).toBe("5.0s");
    await modes[2].trigger("click");
    expect(wrapper.findAll(".tick").at(-1)?.text()).toBe("8.0s");
    await wrapper.find('[aria-label="Zoom in"]').trigger("click");
    expect(wrapper.find('[aria-label="Zoom out"]').attributes("disabled")).toBeUndefined();
    await wrapper.find(".close").trigger("click");
    expect(wrapper.find(".inspector").exists()).toBe(false);
    await wrapper.find(".event").trigger("click");
    await flushPromises();
    expect(wrapper.find(".inspector").exists()).toBe(true);
    wrapper.unmount();
  });

  it("resizes the timeline and the request list from their grips and persists the sizes", async () => {
    // Node's built-in localStorage needs a file; supply an in-memory one.
    const memory = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => void memory.set(key, value),
      removeItem: (key: string) => void memory.delete(key),
    });
    setFetchResponses();
    // The grips measure their neighbours: 200px chart, 600px request list.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const grip = this.getAttribute("role") === "separator";
      return {
        width: this.classList.contains("ledger") ? 600 : 1200,
        height: grip ? 6 : this.classList.contains("overview") ? 200 : 400,
        top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}),
      } as DOMRect;
    });
    const wrapper = await mountTimeline();
    await flushPromises();
    try {
      const chartGrip = wrapper.get('[aria-label="Resize timeline"]').element;
      expect(wrapper.get(".overview").attributes("style")).toBeUndefined();
      // 200px chart + 40px drag, clamped to leave 145px for the panes below.
      chartGrip.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientY: 0 }));
      chartGrip.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientY: 40 }));
      chartGrip.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
      await flushPromises();
      expect((wrapper.get(".overview").element as HTMLElement).style.height).toBe("240px");
      expect(localStorage.getItem("ot-chart-height")).toBe("240");
      expect(wrapper.get('[aria-label="Resize timeline"]').attributes("aria-valuenow")).toBe("200");
      // Keyboard steps start from the stored size rather than the layout.
      await wrapper.get('[aria-label="Resize timeline"]').trigger("keydown", { key: "ArrowDown" });
      expect((wrapper.get(".overview").element as HTMLElement).style.height).toBe("256px");
      const split = wrapper.get(".split:not(.wide)").element as HTMLElement;
      expect(split.style.getPropertyValue("--pane")).toBe("");
      await wrapper.get('[aria-label="Resize request list"]').trigger("keydown", { key: "ArrowRight", shiftKey: true });
      expect(split.style.getPropertyValue("--pane")).toBe("664px");
      expect(localStorage.getItem("ot-pane-size")).toBe("664");
      // Resetting returns to the responsive default and clears the stored size.
      await wrapper.get('[aria-label="Resize timeline"]').trigger("dblclick");
      await wrapper.get('[aria-label="Resize request list"]').trigger("keydown", { key: "Enter" });
      await flushPromises();
      expect((wrapper.get(".overview").element as HTMLElement).style.height).toBe("");
      expect(split.style.getPropertyValue("--pane")).toBe("");
      expect(localStorage.getItem("ot-chart-height")).toBeNull();
      expect(localStorage.getItem("ot-pane-size")).toBeNull();
      // The pane grip disappears with the inspector.
      await wrapper.find(".close").trigger("click");
      expect(wrapper.find('[aria-label="Resize request list"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
      vi.unstubAllGlobals();
    }
  });

  it("filters intersecting requests on drag and resets the range", async () => {
    setFetchResponses();
    const wrapper = await mountTimeline();
    await flushPromises();
    const track = wrapper.find(".track");
    vi.spyOn(track.element, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, 76));
    for (const [type, x] of [["pointerdown", 204], ["pointermove", 270], ["pointerup", 270]] as const) {
      track.element.dispatchEvent(new MouseEvent(type, { clientX: x, bubbles: true }));
    }
    await flushPromises();
    expect(wrapper.findAll(".timeline-card")).toHaveLength(1);
    expect(wrapper.find(".req-num").text()).toBe("#2");
    await wrapper.find(".clear").trigger("click");
    await flushPromises();
    expect(wrapper.findAll(".timeline-card")).toHaveLength(2);
    wrapper.unmount();
  });

  it("keeps a range inside the second model anchored when an earlier tool arrives", async () => {
    let measured = false;
    const start = Date.parse(baseSession.records[0].responseAt);
    const tool = { name: "read", callId: "a", start, end: start + 2900, failed: false };
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const url = String(input);
      if (url.endsWith("/timeline")) return mockResponse({
        ...baseTimeline,
        recordMeta: [{ id: 1, calls: ["read"], toolExecutions: measured ? [tool] : [] }],
      });
      if (url.endsWith("/metadata")) return mockResponse(baseMetadata);
      return mockResponse(baseSession);
    });
    const wrapper = await mountTimeline();
    await flushPromises();
    const track = wrapper.get(".track");
    vi.spyOn(track.element, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, 76));
    for (const [type, x] of [["pointerdown", 180], ["pointermove", 210], ["pointerup", 210]] as const) {
      track.element.dispatchEvent(new MouseEvent(type, { clientX: x, bubbles: true }));
    }
    await flushPromises();
    expect(wrapper.get(".req-num").text()).toBe("#2");
    measured = true;
    refreshKey.value++;
    await flushPromises();
    expect(wrapper.findAll(".timeline-card")).toHaveLength(1);
    expect(wrapper.get(".req-num").text()).toBe("#2");
    expect(parseFloat((wrapper.get(".range").element as HTMLElement).style.left)).toBeCloseTo(5900 / 79);
    wrapper.unmount();
  });

  it("changes sort order when the sort select is changed", async () => {
    setFetchResponses();
    const wrapper = await mountTimeline();
    await flushPromises();
    const select = wrapper.find(".sort-select");
    await select.setValue("time_desc");
    await flushPromises();
    const items = wrapper.findAll(".req-num");
    expect(items[0].text()).toContain("#2");
    expect(items[1].text()).toContain("#1");
  });
});

it("links tool output across steps and keeps the Changes tab when filtering", async () => {
  const timeline = {
    recordMeta: [
      { id: 1, model: "demo", thinking: true, calls: ["lookup"], user: "Find it" },
      { id: 2, model: "demo", assistant: "Done" },
    ],
    changes: [
      { requestId: 1, isUserCall: true, delta: { msgs: [{ added: [
        { type: "tc", name: "lookup", arguments: "{}", id: "c1" },
      ] }] } },
      { requestId: 2, isUserCall: false, delta: {
        sys: { removed: [{ type: "text", text: "old instructions" }] },
        msgs: [{ added: [{ type: "tr", toolCallId: "c1", content: "found" }] }],
      } },
    ],
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (String(url).endsWith("/timeline")) return mockResponse(timeline);
    if (String(url).endsWith("/metadata")) return mockResponse(baseMetadata);
    if (String(url).endsWith("/genai")) return mockResponse({
      "gen_ai.input.messages": [{ role: "user", parts: [{ type: "text", content: "Find it" }] }],
      "gen_ai.output.messages": [{role: "assistant", parts: [
        { type: "reasoning", content: "Inspect index" },
        { type: "tool_call", id: "c1", name: "lookup", arguments: {} },
      ]}],
    });
    return mockResponse(baseSession);
  });
  const wrapper = await mountTimeline();
  try {
    await flushPromises();
    expect(wrapper.find(".inspector").text()).toContain("Inspect index");
    expect(wrapper.find(".inspector").text()).toContain("found");
    expect(wrapper.findAll(".mark").map(m=>m.attributes("data-kind"))).toEqual([
      "User","Assistant","Tool","System","Result","Assistant"
    ]);
    await wrapper.find('[title="Collapse turns"]').trigger("click");
    expect(wrapper.findAll(".event")).toHaveLength(0);
    await wrapper.find('.mark[data-kind="Tool"]').trigger("click");
    await flushPromises();
    expect(wrapper.find(".event.selected").text()).toContain("lookup");
    expect(wrapper.find(".inspector .target").text()).toContain("found");
    await wrapper.find('.mark[data-kind="System"]').trigger("click");
    await flushPromises();
    expect(wrapper.find(".inspector").text()).toContain("old instructions");
    const tab = wrapper.findAll(".inspector nav button").find(b => b.text() === "Changes")!;
    await tab.trigger("click");
    await wrapper.find('[aria-label="Filter by activity"]').setValue("Removed");
    await flushPromises();
    expect(wrapper.findAll(".timeline-card")).toHaveLength(1);
    expect(wrapper.find(".req-num").text()).toBe("#2");
    expect(wrapper.find(".inspector").text()).toContain("old instructions");
  } finally {
    wrapper.unmount();
    vi.restoreAllMocks();
  }
});
