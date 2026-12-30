import { ref, watch } from "vue";

const theme = ref<string>("dark");

export function useTheme() {
  function initTheme() {
    try {
      const saved = localStorage.getItem("ot-theme");
      if (saved) {
        theme.value = saved;
      }
    } catch {
      // Storage is unavailable (private mode, quota): keep the default theme.
    }
    applyTheme();
  }

  function applyTheme() {
    document.documentElement.setAttribute("data-theme", theme.value);
  }

  function toggleTheme() {
    theme.value = theme.value === "dark" ? "light" : "dark";
    try {
      localStorage.setItem("ot-theme", theme.value);
    } catch {
      // Storage is unavailable: the choice just won't persist.
    }
    applyTheme();
  }

  watch(theme, applyTheme);

  return { theme, toggleTheme, initTheme };
}
