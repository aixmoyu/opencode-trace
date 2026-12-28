import type { store } from "@opencode-trace/core";
const API_BASE = "/api";

export async function api<T = any>(path: string): Promise<T> {
  const res = await fetch(`${API_BASE}/${path}`, { headers: {} });
  if (!res.ok) await throwApiError(res);
  return res.json();
}

export async function apiPost<T = any>(
  path: string,
  body?: BodyInit | Record<string, unknown>,
): Promise<T> {
  const headers: Record<string, string> = {};
  let bodyInit: BodyInit | undefined;

  if (body !== undefined) {
    if (
      typeof body === "string" ||
      body instanceof FormData ||
      body instanceof Blob
    ) {
      bodyInit = body;
    } else {
      headers["Content-Type"] = "application/json";
      bodyInit = JSON.stringify(body);
    }
  }

  const res = await fetch(`${API_BASE}/${path}`, {
    method: "POST",
    headers,
    body: bodyInit,
  });
  if (!res.ok) await throwApiError(res);
  return res.json();
}

export async function apiDelete<T = any>(path: string): Promise<T> {
  const res = await fetch(`${API_BASE}/${path}`, {
    method: "POST",
    headers: {},
  });
  if (!res.ok) await throwApiError(res);
  return res.json();
}

export async function throwApiError(res: Response): Promise<never> {
  let message: string | undefined;
  let recovery: store.RecoveryPlan | undefined;
  try {
    const body = await res.json();
    message = body.message || body.error;
    if (res.status === 409) recovery = body.recovery;
  } catch {
    /* Non-JSON error response */
  }
  throw Object.assign(new Error(`API error: ${res.status}${message ? " — " + message : ""}`), { recovery });
}
