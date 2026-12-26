<template>
  <main v-if="access !== 'ready'" class="access">
    <form v-if="access === 'locked'" @submit.prevent="signIn">
      <h2>OpenCode Trace</h2>
      <label
        >Viewer API key
        <input
          v-model="key"
          type="password"
          autocomplete="current-password"
          required
        />
      </label>
      <button type="submit" :disabled="signingIn">Sign in</button>
    </form>
    <button v-if="access === 'error'" @click="loadTraceStatus">Retry</button>
    <p v-if="accessMessage" role="alert">{{ accessMessage }}</p>
  </main>
  <template v-else>
    <a href="#main-content" class="skip-link">Skip to content</a>
    <div
      id="a11y-live-region"
      class="sr-only"
      role="status"
      aria-live="polite"
      aria-atomic="true"
    ></div>

    <AppHeader
      :trace-enabled="traceEnabled"
      @toggle-theme="toggleTheme"
      @toggle-trace="toggleTraceEnabled"
      @import="showImportModal = true"
      @export="handleExport"
      @keyboard-help="showKeyboardHelp = true"
    />

    <div v-if="configWarning" class="error-banner" role="alert">{{ configWarning }}</div>
    <Breadcrumb v-if="$route.name !== 'timeline'" />

    <main id="main-content">
      <router-view v-slot="{ Component }">
        <component :is="Component" :key="importRevision" />
      </router-view>
    </main>

    <FabButtons v-if="$route.name !== 'timeline'" />

    <ToastContainer />

    <ConfirmDialog
      v-if="confirmState"
      :title="confirmState.title"
      :message="confirmState.message"
      :action="confirmState.action"
      @confirm="handleConfirm"
      @cancel="confirmState = null"
    />

    <KeyboardHelp v-if="showKeyboardHelp" @close="showKeyboardHelp = false" />

    <ImportModal
      v-if="showImportModal"
      @close="showImportModal = false"
      @imported="onImported"
    />
  </template>
</template>

<script setup lang="ts">
import { ref, provide, watch } from "vue";
import { traceRevision } from "./composables/useSSE";
import { useRouter } from "vue-router";
import AppHeader from "./components/AppHeader.vue";
import Breadcrumb from "./components/Breadcrumb.vue";
import FabButtons from "./components/FabButtons.vue";
import ToastContainer from "./components/ToastContainer.vue";
import ConfirmDialog from "./components/ConfirmDialog.vue";
import KeyboardHelp from "./components/KeyboardHelp.vue";
import ImportModal from "./components/ImportModal.vue";
import { useTheme } from "./composables/useTheme";
import { useToast } from "./composables/useToast";
import { useKeyboard } from "./composables/useKeyboard";
import type { store } from "@opencode-trace/core";
import { api, apiPost, throwApiError } from "./composables/useApi";

const { toggleTheme, initTheme } = useTheme();
initTheme();
const access = ref<"loading" | "locked" | "ready" | "error">("loading");
const key = ref("");
const signingIn = ref(false);
const accessMessage = ref("");
const importRevision = ref(0);
const { showToast } = useToast();
const router = useRouter();

const traceEnabled = ref(false);
const configWarning = ref("");
const showKeyboardHelp = ref(false);
const showImportModal = ref(false);

interface ConfirmState {
  title: string;
  message: string;
  onConfirm: () => void;
  action?: string;
}
const confirmState = ref<ConfirmState | null>(null);

function showConfirm(title: string, message: string, onConfirm: () => void) {
  confirmState.value = { title, message, onConfirm };
}

function handleConfirm() {
  if (confirmState.value) {
    confirmState.value.onConfirm();
    confirmState.value = null;
  }
}

function offerRecovery(error: unknown, retry: () => void) {
  const plan = (error as { recovery?: store.RecoveryPlan })?.recovery;
  if (!plan) return false;
  const warning = plan.reason === "unknown"
    ? "The old reservation has no process ID. Stop all recorders for this session before continuing."
    : "The recording process exited before it finished writing.";
  confirmState.value = {
    title: "Unfinished recording",
    message: warning + "\n\n" + plan.sessionId + "\n" + plan.files.join("\n") +
      "\n\nMove these files to a separate .recovered- folder and retry? Completed requests and their numbers will stay unchanged.",
    action: "Quarantine and retry",
    async onConfirm() {
      try {
        const result = await apiPost<{destination:string}>(
          "sessions/" + encodeURIComponent(plan.sessionId) + "/quarantine", {revision: plan.revision},
        );
        showToast("Files preserved in " + result.destination, "success");
        retry();
      } catch (e) {
        showToast("Recovery failed: " + (e as Error).message, "error");
      }
    },
  };
  return true;
}
provide("offerRecovery", offerRecovery);
provide("showConfirm", showConfirm);
provide("showToast", showToast);

async function loadTraceStatus() {
  accessMessage.value = "";
  try {
    const res = await fetch("/api/trace/status");
    if (res.status === 401) {
      access.value = "locked";
      return;
    }
    if (!res.ok) throw new Error("Failed to read trace status");
    const status = await res.json();
    traceEnabled.value = status.globalEnabled;
    configWarning.value = [
      status.configError && "Global: " + status.configError,
      status.localConfigError && "Project: " + status.localConfigError,
    ].filter(Boolean).join(" ");
    access.value = "ready";
  } catch (e) {
    access.value = "error";
    accessMessage.value = (e as Error).message;
  }
}

async function signIn() {
  if (signingIn.value) return;
  signingIn.value = true;
  try {
    const res = await fetch("/api/auth", {
      method: "POST",
      headers: { "X-API-Key": key.value },
    });
    if (!res.ok)
      throw new Error(
        res.status === 401 ? "Invalid API key" : "Sign in failed",
      );
    await loadTraceStatus();
    if (access.value === "locked")
      accessMessage.value = "Allow cookies to sign in";
  } catch (e) {
    accessMessage.value = (e as Error).message;
  } finally {
    signingIn.value = false;
    key.value = "";
  }
}

async function toggleTraceEnabled() {
  const isOn = traceEnabled.value;
  try {
    const result = await api<{ globalEnabled: boolean }>(
      `trace/${isOn ? "disable" : "enable"}`,
    );
    traceEnabled.value = result.globalEnabled;
    if (configWarning.value) await loadTraceStatus();
    showToast(
      `Trace ${traceEnabled.value ? "enabled" : "disabled"}`,
      "success",
    );
  } catch (e) {
    showToast(`Failed to toggle trace: ${(e as Error).message}`, "error");
  }
}

function handleExport() {
  const route = router.currentRoute.value;
  if (route.name === "timeline" && route.params.sessionId) {
    exportSession(route.params.sessionId as string);
  }
}

async function exportSession(sessionId: string) {
  try {
    showToast("Exporting session...", "info");
    const res = await fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/export`,
      { method: "POST" },
    );
    if (!res.ok) await throwApiError(res);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${sessionId}.zip`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast("Session exported!", "success");
  } catch (e) {
    if (offerRecovery(e, () => exportSession(sessionId))) return;
    showToast(`Export failed: ${(e as Error).message}`, "error");
  }
}

function onImported(count: number) {
  showImportModal.value = false;
  showToast(
    count ? `Imported ${count} session(s)` : "All sessions skipped",
    count ? "success" : "info",
  );
  if (count) importRevision.value++;
}

useKeyboard({
  "/": () => {
    const input = document.querySelector<HTMLInputElement>(
      "#session-search, .search-input, input[type=search]",
    );
    input?.focus();
  },
  "?": () => {
    showKeyboardHelp.value = true;
  },
  e: () => {
    const route = router.currentRoute.value;
    if (route.name === "timeline" && route.params.sessionId) {
      exportSession(route.params.sessionId as string);
    }
  },
  Escape: () => {
    showKeyboardHelp.value = false;
    showImportModal.value = false;
    confirmState.value = null;
  },
});

watch(traceRevision, loadTraceStatus);
loadTraceStatus();
</script>

<style scoped>
.access {
  max-width: 380px;
  margin: 12vh auto;
  padding: 24px;
}
.access form,
.access label {
  display: grid;
  gap: 12px;
}
.access input,
.access button {
  padding: 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
}
.access button {
  background: var(--accent);
  color: white;
}
.access [role="alert"] {
  margin-top: 12px;
}
</style>
