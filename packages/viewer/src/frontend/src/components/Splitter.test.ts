import { describe, it, expect, vi, afterEach } from "vitest";
import { mount } from "@vue/test-utils";
import Splitter from "./Splitter.vue";

// jsdom has no layout engine, so the pane boxes are mocked per test.
// `wide` models a grip that is wider than it is tall (a vertical divider).
function boxes(primary: number, secondary: number, handle: number, wide = false) {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const isGrip = this.getAttribute("role") === "separator";
    const pane = this.classList.contains("a") ? primary : secondary;
    return {
      width: isGrip && wide ? 1000 : pane,
      height: isGrip ? handle : pane,
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
  });
}

async function fixture(props: Record<string, unknown> = {}) {
  const host = document.createElement("div");
  host.innerHTML = '<div class="a"></div><div class="b"></div>';
  document.body.append(host);
  const wrapper = mount(Splitter, {
    attachTo: host,
    props: {
      modelValue: null,
      axis: "y",
      min: 100,
      minSecondary: 145,
      label: "Resize timeline",
      ...props,
    },
  });
  // The grip must sit between the two panes, not after them. Moving it is a
  // resize from the observer's point of view.
  host.insertBefore(wrapper.element, host.querySelector(".b")!);
  observers.forEach((observe) => observe());
  await wrapper.vm.$nextTick();
  return wrapper;
}

// jsdom has no ResizeObserver; the mocks below hand the component its
// layout changes.
const observers: (() => void)[] = [];
vi.stubGlobal(
  "ResizeObserver",
  class {
    constructor(readonly callback: () => void) {
      observers.push(callback);
    }
    observe() {}
    disconnect() {}
  },
);
// MouseEvent exposes clientX/clientY as read-only getters, so build the
// event directly instead of going through trigger()'s option merging.
const fire = (target: Element, type: string, init: MouseEventInit = {}) =>
  target.dispatchEvent(
    new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init }),
  );

describe("Splitter", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    document.body.className = "";
    vi.restoreAllMocks();
  });

  it("emits the clamped pane size while dragging and releases on pointerup", async () => {
    boxes(200, 300, 6);
    const wrapper = await fixture();
    const grip = wrapper.get("[role=separator]");
    expect(grip.attributes("aria-orientation")).toBe("horizontal");
    expect(grip.attributes("aria-valuemin")).toBe("100");
    expect(grip.attributes("aria-valuemax")).toBe("355");
    expect(grip.attributes("aria-valuenow")).toBe("200");
    fire(grip.element, "pointerdown", { clientY: 50 });
    expect(document.body.className).toBe("resize-y");
    fire(grip.element, "pointermove", { clientY: 90 });
    expect(wrapper.emitted("update:modelValue")?.at(-1)).toEqual([240]);
    // The drag stops at the minimum size of the secondary pane.
    fire(grip.element, "pointermove", { clientY: 600 });
    expect(wrapper.emitted("update:modelValue")?.at(-1)).toEqual([355]);
    fire(grip.element, "pointermove", { clientY: -100 });
    expect(wrapper.emitted("update:modelValue")?.at(-1)).toEqual([100]);
    fire(document.body, "pointerup");
    expect(document.body.className).toBe("");
    wrapper.unmount();
  });

  it("ignores non-primary buttons and keeps the declared axis without layout", async () => {
    boxes(200, 300, 6);
    const wrapper = await fixture({ axis: "x" });
    const grip = wrapper.get("[role=separator]");
    // offsetWidth/offsetHeight are 0 in jsdom, so the axis prop decides.
    expect(grip.attributes("aria-orientation")).toBe("vertical");
    fire(grip.element, "pointerdown", { clientX: 50, button: 2 });
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    expect(document.body.className).toBe("");
    fire(grip.element, "pointerdown", { clientX: 50 });
    fire(grip.element, "pointermove", { clientX: 30 });
    expect(wrapper.emitted("update:modelValue")?.at(-1)).toEqual([180]);
    wrapper.unmount();
  });

  it("moves by keyboard steps and resets with Enter or a double click", async () => {
    boxes(200, 300, 6);
    const wrapper = await fixture({ modelValue: 200 });
    const grip = wrapper.get("[role=separator]");
    await grip.trigger("keydown", { key: "ArrowDown" });
    expect(wrapper.emitted("update:modelValue")?.at(-1)).toEqual([216]);
    await grip.trigger("keydown", { key: "ArrowUp", shiftKey: true });
    // Steps start from the model value, which this test never writes back.
    expect(wrapper.emitted("update:modelValue")?.at(-1)).toEqual([136]);
    await grip.trigger("keydown", { key: "Home" });
    expect(wrapper.emitted("update:modelValue")?.at(-1)).toEqual([100]);
    await grip.trigger("keydown", { key: "End" });
    expect(wrapper.emitted("update:modelValue")?.at(-1)).toEqual([355]);
    await grip.trigger("keydown", { key: "ArrowRight" });
    expect(wrapper.emitted("update:modelValue")?.at(-1)).toEqual([216]);
    await grip.trigger("keydown", { key: "Enter" });
    expect(wrapper.emitted("update:modelValue")?.at(-1)).toEqual([null]);
    await grip.trigger("dblclick");
    expect(wrapper.emitted("update:modelValue")?.at(-1)).toEqual([null]);
    wrapper.unmount();
  });
});
