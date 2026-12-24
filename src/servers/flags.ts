import type { ModelCapabilitiesFlags, ModelEntry } from "../api/endpoints.ts"
import { asBool } from "../utils/numbers.ts"

/** Capability flags of a models-list entry. ik_llama.cpp's string array is synthesized into flags (absent = undefined, not false). */
export function capabilityFlags(model: ModelEntry | undefined): ModelCapabilitiesFlags | undefined {
  const caps = model?.capabilities
  if (!caps) return undefined
  if (Array.isArray(caps)) {
    const flags: ModelCapabilitiesFlags = {}
    if (caps.includes("tools")) flags.tools = true
    if (caps.includes("reasoning")) flags.reasoning = true
    if (caps.includes("embedding")) flags.embedding = true
    return flags
  }
  // Object form: only real booleans (+ `reasoning_efforts`) — `1`/`"false"` counts as not reported.
  const flags: ModelCapabilitiesFlags = {}
  for (const key of ["chat", "tools", "reasoning", "grammar", "embedding", "image", "video", "audio"] as const) {
    const value = asBool(caps[key])
    if (value !== undefined) flags[key] = value
  }
  if (caps.reasoning_efforts !== undefined) flags.reasoning_efforts = caps.reasoning_efforts
  return flags
}

/** True when an entry is an embedding model (not offered for sessions, so discovery skips it). */
export function isEmbeddingModel(model: ModelEntry): boolean {
  return capabilityFlags(model)?.embedding === true
}
