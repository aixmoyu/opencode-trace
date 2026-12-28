import type { Conversation } from "../model/types.js";

function count(value: unknown): number {
  return typeof value === "number" && value > 0 ? value : 0;
}

export function totalInputTokens(usage: Conversation["usage"]) {
  if (usage?.inputMissTokens == null && usage?.inputHitTokens == null && usage?.cacheWriteTokens == null)
    return undefined;
  return (usage.inputMissTokens ?? 0) + (usage.inputHitTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
}

export function chatUsage(usage: Record<string, unknown>): Conversation["usage"] {
  const details = usage.prompt_tokens_details as { cached_tokens?: unknown } | undefined;
  const hit = count(details?.cached_tokens ?? usage.prompt_cache_hit_tokens);
  const miss = count(usage.prompt_cache_miss_tokens ?? count(usage.prompt_tokens) - hit);
  return {
    inputMissTokens: miss || null,
    inputHitTokens: hit || null,
    outputTokens: count(usage.completion_tokens) || null,
  };
}

// Anthropic reports uncached input separately. message_delta may provide
// only cumulative output, so retain input counts from message_start.
export function anthropicUsage(
  usage: Record<string, unknown>,
  previous: Conversation["usage"] = null,
): NonNullable<Conversation["usage"]> {
  const writes = count(usage.cache_creation_input_tokens) || previous?.cacheWriteTokens;
  return {
    inputMissTokens: count(usage.input_tokens) || previous?.inputMissTokens || null,
    ...(writes ? { cacheWriteTokens: writes } : {}),
    inputHitTokens: count(usage.cache_read_input_tokens) || previous?.inputHitTokens || null,
    outputTokens: count(usage.output_tokens) || previous?.outputTokens || null,
  };
}
