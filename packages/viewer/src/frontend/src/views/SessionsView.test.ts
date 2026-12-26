import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { ref } from "vue";
import { createRouter, createMemoryHistory } from "vue-router";
import { RouterLinkStub } from "@vue/test-utils";

vi.mock("../composables/useSSE", () => ({
  useSSE: () => ({ refreshKey: ref(0), lastEvent: ref(null), connected: ref(false) }),
}));

import SessionsView from "./SessionsView.vue";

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
  ],
});

const baseTree = [
  {
    id: "sess-a",
    title: "Alpha",
    folderPath: "/projects/alpha",
    requestCount: 3,
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-02T00:00:00Z",
    children: [
      {
        id: "sess-a-1",
        title: "Alpha child",
        folderPath: "/projects/alpha",
        requestCount: 1,
      },
    ],
  },
  {
    id: "sess-b",
    title: "Beta",
    folderPath: "/projects/beta",
    requestCount: 5,
    createdAt: "2024-01-03T00:00:00Z",
    updatedAt: "2024-01-04T00:00:00Z",
  },
];

async function mountSessions(showConfirm = vi.fn()) {
  await router.push("/");
  await router.isReady();
  return mount(SessionsView, {
    global: {
      plugins: [router],
      stubs: { "router-link": RouterLinkStub },
      provide: {
        showConfirm,
        showToast: vi.fn(),
      },
    },
  });
}

describe("SessionsView", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders loading state initially", () => {
    vi.spyOn(globalThis, "fetch").mockReturnValue(new Promise(() => {}));
    return mountSessions().then((wrapper) => {
      expect(wrapper.find(".loading").exists()).toBe(true);
    });
  });

  it("renders error state on fetch failure", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      mockResponse({}, 500),
    );
    const wrapper = await mountSessions();
    await flushPromises();
    expect(wrapper.find(".error-banner").exists()).toBe(true);
  });

  it("renders the empty state when no sessions exist", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(mockResponse([]));
    const wrapper = await mountSessions();
    await flushPromises();
    expect(wrapper.find(".empty-state").exists()).toBe(true);
    expect(wrapper.html()).toContain("No sessions found");
  });

  it("renders folder groups with session cards", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(mockResponse(baseTree));
    const wrapper = await mountSessions();
    await flushPromises();
    expect(wrapper.html()).toContain("Alpha");
    expect(wrapper.html()).toContain("Beta");
    const folderGroups = wrapper.findAll(".folder-group");
    expect(folderGroups.length).toBe(2);
    const sessionCards = wrapper.findAll(".session-card");
    expect(sessionCards.length).toBeGreaterThanOrEqual(2);
  });

  it("filters sessions by search query", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(mockResponse(baseTree));
    const wrapper = await mountSessions();
    await flushPromises();
    const searchInput = wrapper.find('input[type="search"]');
    await searchInput.setValue("Beta");
    await flushPromises();
    expect(wrapper.html()).toContain("Beta");
    expect(wrapper.html()).not.toContain("Alpha");
  });

  it("shows the full cascade and returns the reviewed plan only on confirmation", async () => {
    const showConfirm = vi.fn();
    const plan = { plans: [{ id: "sess-a", ids: ["sess-a", "sess-a-1"], traceDir: "test" }] };
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(mockResponse([baseTree[0]]))
      .mockResolvedValueOnce(mockResponse(plan))
      .mockResolvedValueOnce(mockResponse({ success: true }))
      .mockResolvedValueOnce(mockResponse([]));
    const wrapper = await mountSessions(showConfirm);
    await flushPromises();
    await wrapper.find(".session-more-btn").trigger("click");
    await wrapper.find(".dropdown-item.danger").trigger("click");
    await flushPromises();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1][0]).toBe("/api/sessions/deletion-plan");
    const [, message, confirm] = showConfirm.mock.calls[0];
    expect(message).toContain("sess-a\nsess-a-1");
    await confirm();
    expect(fetch.mock.calls[2][0]).toBe("/api/sessions/sess-a/delete");
    expect(JSON.parse(fetch.mock.calls[2][1]!.body as string)).toEqual(plan);
    wrapper.unmount();
  });

  it("toggles batch mode and selects a session", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(mockResponse(baseTree));
    const wrapper = await mountSessions();
    await flushPromises();
    const toggle = wrapper.find(".batch-toggle-btn");
    await toggle.trigger("click");
    expect(toggle.text()).toBe("Cancel");
    const checkbox = wrapper.find('input[type="checkbox"]');
    expect(checkbox.exists()).toBe(true);
  });

  it("shows multiple levels of subsessions on expansion", async () => {
    const root = baseTree[0];
    const child = { ...root.children![0], children: [{ id: "leaf", title: "Nested leaf", requestCount: 1 }] };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(mockResponse([{ ...root, children: [child] }]));
    const wrapper = await mountSessions();
    await flushPromises();
    const moreBtn = wrapper.find(".session-more-btn");
    await moreBtn.trigger("click");
    await flushPromises();
    const subsessionBtn = wrapper.findAll(".dropdown-item").find((b) =>
      b.text().includes("subsessions"),
    );
    expect(subsessionBtn).toBeDefined();
    await subsessionBtn!.trigger("click");
    expect(wrapper.html()).toContain("Alpha child");
    expect(wrapper.html()).toContain("Nested leaf");
  });
});
