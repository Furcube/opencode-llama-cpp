import { isRecord } from "./api/endpoints.ts"
import type { ModelRefLike } from "./types.ts"

/** Validate a raw model value (`{ providerID, id }`); `undefined` when malformed, empty, or an array. */
export function modelRefOf(value: unknown): ModelRefLike | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.providerID !== "string" || value.providerID.length === 0) return undefined
  if (typeof value.id !== "string" || value.id.length === 0) return undefined
  return { providerID: value.providerID, id: value.id }
}

/** Defensive `.model` extractor shared by event/hook extractors (selection event wraps it in `data`). */
function modelRefFrom(source: unknown): ModelRefLike | undefined {
  if (!isRecord(source)) return undefined
  return modelRefOf(source.model)
}

/** Extract a model ref from a `session.model.selected` event, defensively. */
export function modelRefFromEvent(event: unknown): ModelRefLike | undefined {
  const data = (event as { data?: unknown })?.data ?? event
  return modelRefFrom(data)
}

/** Extract a model ref from a `model.request` hook event. */
export function modelRefFromRequest(event: unknown): ModelRefLike | undefined {
  return modelRefFrom(event)
}
