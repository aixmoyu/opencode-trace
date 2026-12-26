export function esc(s: unknown): string {
  if (s == null) return "";
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function formatTime(iso: string | null | undefined): string {
  if (!iso) return "?";
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

export function relativeTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  const now = Date.now();
  const diff = now - d.getTime();
  if (diff < 60000) return "just now";
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
  return `${Math.floor(diff / 86400000)}d ago`;
}

export function formatNumber(n: number | null | undefined): string {
  if (n == null) return "0";
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export function formatLatency(n: number | null | undefined): string {
  if (n == null) return "-";
  return `${formatNumber(Number(n.toFixed(2)))}ms`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3600000)
    return `${Math.floor(ms / 60000)}m ${Math.floor((ms % 60000) / 1000)}s`;
  return `${Math.floor(ms / 3600000)}h ${Math.floor((ms % 3600000) / 60000)}m`;
}

export function getProjectName(fullPath: string | null | undefined): string {
  if (!fullPath) return "Unknown";
  return fullPath.split("/").pop() || fullPath;
}

export function truncate(s: string | null | undefined, len: number): string {
  if (!s) return "";
  s = String(s);
  return s.length > len ? s.slice(0, len) + "..." : s;
}

// Precision follows the visible interval, even an hour into a long trace.
export function formatTick(ms: number, step: number) {
  if (step < 1) return ms.toFixed(1) + "ms";
  if (
    step >= 60000 ||
    (step >= 1000 && ms < 3600000) ||
    (step >= 100 && ms < 60000) ||
    ms < 1000
  )
    return formatDuration(Math.round(ms));
  const digits = step >= 1000 ? 0 : step >= 100 ? 1 : step >= 10 ? 2 : 3;
  const seconds = (ms / 1000).toFixed(digits);
  if (ms < 60000) return seconds + "s";
  const whole = Math.floor(Number(seconds));
  const pad = (n: number) => String(n).padStart(2, "0");
  const hours = Math.floor(whole / 3600);
  return (
    (hours ? hours + ":" : "") +
    pad(Math.floor(whole / 60) % 60) +
    ":" +
    pad(whole % 60) +
    (digits ? seconds.slice(-digits - 1) : "")
  );
}
