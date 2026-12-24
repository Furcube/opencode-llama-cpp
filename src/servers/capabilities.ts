import type { ModelEntry, PropsResponse } from "../api/endpoints.ts"
import { asBool } from "../utils/numbers.ts"
import {
  propsThenList,
  usesProps,
  withOverrideDefault,
  type DetectionContext,
  type Modality,
  type Sourced,
} from "./shared.ts"

/** Modalities from coerced flags (shared by `/props`/list paths). ≥1 defined flag — even all-false — counts as detection; none → `undefined` (fall through, don't pin text-only). */
function modalitiesFromFlags(
  flags: { image?: boolean; video?: boolean; audio?: boolean },
  source: string,
): Sourced<Modality[]> | undefined {
  if (flags.image === undefined && flags.video === undefined && flags.audio === undefined) return undefined
  const out: Modality[] = ["text"]
  if (flags.image) out.push("image")
  if (flags.video) out.push("video")
  if (flags.audio) out.push("audio")
  return { value: out, source }
}

/** Modalities from `architecture.input_modalities`: filtered to known modalities, deduped in server order, with `"text"` prepended only when absent. `undefined` when nothing usable is reported. */
function architectureModalitiesSourced(model: ModelEntry | undefined): Sourced<Modality[]> | undefined {
  const mods = model?.architecture?.input_modalities
  const filtered = mods?.filter((m): m is Modality => m === "text" || m === "image" || m === "video" || m === "audio")
  if (filtered && filtered.length > 0) {
    const deduped = [...new Set(filtered)]
    return {
      value: deduped.includes("text") ? deduped : ["text", ...deduped],
      source: "architecture.input_modalities",
    }
  }
  return undefined
}

/** Modalities from a models-list entry: flag object, ik `"multimodal"` array, or `architecture.input_modalities`. `undefined` when nothing is reported. */
export function listModalitiesSourced(model: ModelEntry | undefined): Sourced<Modality[]> | undefined {
  const caps = model?.capabilities
  if (Array.isArray(caps)) {
    // Only "multimodal" is a signal; otherwise fall through (don't pin text-only).
    // Consult architecture first so video/audio are not lost to the image-only fallback.
    if (caps.includes("multimodal")) {
      return architectureModalitiesSourced(model) ?? { value: ["text", "image"], source: "capabilities[]" }
    }
  } else if (caps) {
    // Explicit boolean (even false) is authoritative, symmetric with /props — all-false means text-only, no override fall-through.
    const detected = modalitiesFromFlags(
      { image: asBool(caps.image), video: asBool(caps.video), audio: asBool(caps.audio) },
      "capabilities flags",
    )
    if (detected) return detected
  }
  return architectureModalitiesSourced(model)
}

/** Detected modalities with provenance, or `undefined` when no source reported anything. */
async function detectCapabilities(ctx: DetectionContext, modelId: string): Promise<Sourced<Modality[]> | undefined> {
  return propsThenList(ctx.client, modelId, {
    props: usesProps(ctx.mode)
      ? (props: PropsResponse) =>
          // Only ≥1 recognized boolean flag counts; `/props` names the image flag `vision`. Saying nothing falls through to list/override.
          modalitiesFromFlags(
            {
              image: asBool(props.modalities?.vision),
              video: asBool(props.modalities?.video),
              audio: asBool(props.modalities?.audio),
            },
            "props.modalities",
          )
      : undefined,
    list: (model) => listModalitiesSourced(model),
  })
}

export async function capabilitiesSourced(ctx: DetectionContext, modelId: string): Promise<Sourced<Modality[]>> {
  return withOverrideDefault(
    () => detectCapabilities(ctx, modelId),
    () =>
      ctx.overrideOf(modelId)?.vision === true ? { value: ["text", "image"], source: "override.vision" } : undefined,
    { value: ["text"], source: "default (text only)" },
  )
}

/** Input modalities: detection wins; vision override is a default when detection reported nothing. */
export async function capabilities(ctx: DetectionContext, modelId: string): Promise<Modality[]> {
  return (await capabilitiesSourced(ctx, modelId)).value
}
