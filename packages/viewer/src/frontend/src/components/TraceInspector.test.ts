import { flushPromises, mount, RouterLinkStub } from "@vue/test-utils";
import { expect, it, vi } from "vitest";
import TraceInspector from "./TraceInspector.vue";

it("keeps the recovered reply and warning when an earlier request finishes late", async () => {
  let release!: () => void;
  const slow = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const path = String(url);
    const earlier = path.includes("/records/1/");
    if (earlier) await slow;
    if (!path.endsWith("/genai")) {
      return Response.json({
        request: { body: "\x1f\ufffd\x08", headers: { "content-encoding": "gzip" } },
      });
    }
    return Response.json({
      "opencode_trace.input_warning": earlier ? undefined : "Input unavailable",
      "gen_ai.input.messages": [],
      "gen_ai.output.messages": [
        {
          role: "assistant",
          parts: [{ type: "text", content: earlier ? "stale reply" : "已完成" }],
        },
      ],
    });
  });
  const wrapper = mount(TraceInspector, {
    props: { sessionId: "old", id: 1, revision: 0, results: new Map(), change: null },
    global: { stubs: { RouterLink: RouterLinkStub } },
  });
  try {
    await wrapper.setProps({ id: 2 });
    await flushPromises();
    expect(wrapper.text()).toContain("已完成");
    release();
    await flushPromises();
    expect(wrapper.text()).toContain("已完成");
    expect(wrapper.text()).toContain("Input unavailable");
    expect(wrapper.text()).not.toContain("No parsed output");
    expect(wrapper.text()).not.toContain("stale reply");

    await wrapper
      .findAll("nav button")
      .find((b) => b.text() === "Request")!
      .trigger("click");
    expect(wrapper.text()).toContain("Input unavailable");
    expect(wrapper.text()).toContain("content-encoding");
    expect(wrapper.text()).not.toContain("\ufffd");
  } finally {
    release();
    wrapper.unmount();
    fetch.mockRestore();
  }
});
