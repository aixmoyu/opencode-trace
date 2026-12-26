import { it, expect, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { createRouter, createMemoryHistory } from "vue-router";
import App from "./App.vue";
import SessionsView from "./views/SessionsView.vue";

it("separates quarantine from a new deletion confirmation and allows cancelling either", async () => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", name: "sessions", component: SessionsView }],
  });
  await router.push("/");
  await router.isReady();
  const calls: string[] = [];
  let recovered = false;
  const revision = "f".repeat(64);
  const result = (body: unknown, status = 200) =>
    ({ ok: status === 200, status, json: async () => body }) as Response;
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (url, init) => {
      const path = String(url);
      if (path.endsWith("trace/status")) return result({ globalEnabled: true });
      if (path.endsWith("/tree"))
        return result([
          { id: "child", title: "First", requestCount: 1, children: [] },
        ]);
      calls.push(path);
      if (path.endsWith("/deletion-plan")) {
        return recovered
          ? result({
              plans: [
                {
                  id: "child",
                  ids: ["child"],
                  traceDir: "sample",
                  revisions: ["new"],
                },
              ],
            })
          : result(
              {
                error: "missing owner",
                recovery: {
                  sessionId: "child",
                  reason: "unknown",
                  files: ["2.pending"],
                  revision,
                },
              },
              409,
            );
      }
      if (path.endsWith("/quarantine")) {
        expect(JSON.parse(String(init?.body))).toEqual({ revision });
        recovered = true;
        return result({ destination: "recovery-folder" });
      }
      throw new Error("Unexpected request " + path);
    });
  const wrapper = mount(App, {
    global: {
      plugins: [router],
      stubs: { Teleport: true, ToastContainer: true },
    },
  });
  try {
    await flushPromises();
    const preview = async () => {
      await wrapper.get(".session-more-btn").trigger("click");
      await wrapper.get(".dropdown-item.danger").trigger("click");
      await flushPromises();
    };
    await preview();
    expect(wrapper.get(".confirm-message").text()).toContain(
      "Stop all recorders",
    );
    expect(wrapper.get(".confirm-message").text()).toContain("2.pending");
    expect(wrapper.get(".confirm-btn.danger").text()).toBe(
      "Quarantine and retry",
    );
    await wrapper.get(".confirm-btn.cancel").trigger("click");
    expect(calls).toEqual(["/api/sessions/deletion-plan"]);
    await preview();
    await wrapper.get(".confirm-btn.danger").trigger("click");
    await flushPromises();
    expect(calls.slice(-2)).toEqual([
      "/api/sessions/child/quarantine",
      "/api/sessions/deletion-plan",
    ]);
    expect(wrapper.get(".confirm-btn.danger").text()).toBe("Delete");
    await wrapper.get(".confirm-btn.cancel").trigger("click");
    expect(calls.some((path) => path.endsWith("/delete"))).toBe(false);
  } finally {
    wrapper.unmount();
    fetch.mockRestore();
  }
});
