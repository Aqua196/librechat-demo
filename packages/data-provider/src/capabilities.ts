import { z } from 'zod';

/**
 * Shared model-capability descriptor: what the provider reports a model can
 * do, versus what the user config declares it can do. Bumped on any schema
 * change so cached descriptors invalidate.
 */
export const CAPABILITY_SCHEMA_VERSION = 'v1';

export enum ReasoningSupport {
  supported = 'supported',
  unsupported = 'unsupported',
  /** Probe failed or the endpoint cannot be probed; chat must not be blocked. */
  unknown = 'unknown',
}

export enum ReasoningControl {
  /** An adjustable effort scale is exposed; render the slider. */
  slider = 'slider',
  /** No adjustable control (unsupported, unknown, or fixed value). */
  hidden = 'hidden',
}

export const reasoningCapabilitySchema = z.object({
  support: z.nativeEnum(ReasoningSupport),
  control: z.nativeEnum(ReasoningControl),
  /** Thinking is supported but pinned (e.g. always on) — not user-adjustable. */
  fixed: z.boolean().optional(),
  /** The pinned value when `fixed` is true, rendered in the reason. */
  fixedValue: z.union([z.string(), z.boolean()]).optional(),
  /** Explicit values the model accepts for `reasoning_effort`, when known. */
  allowedValues: z.array(z.string()).optional(),
  /** Provider default when the user does not override. */
  defaultValue: z.string().optional(),
  /** Human-readable explanation shown when the control is hidden. */
  reason: z.string().optional(),
});

export type TReasoningCapability = z.infer<typeof reasoningCapabilitySchema>;

export const modelCapabilitiesSchema = z.object({
  endpoint: z.string(),
  baseURL: z.string().optional(),
  model: z.string(),
  /** Model digest reported by the provider (identity, not version). */
  digest: z.string().optional(),
  /** Provider/server version. */
  version: z.string().optional(),
  schemaVersion: z.string(),
  fetchedAt: z.string(),
  reasoning: reasoningCapabilitySchema,
});

export type TModelCapabilities = z.infer<typeof modelCapabilitiesSchema>;

/** Standard effort scale offered when a model exposes an adjustable control. */
export const STANDARD_REASONING_EFFORTS = [
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;
