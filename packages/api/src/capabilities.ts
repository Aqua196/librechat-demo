import axios from 'axios';
import { logger } from '@librechat/data-schemas';
import {
  CAPABILITY_SCHEMA_VERSION,
  ReasoningControl,
  ReasoningSupport,
  STANDARD_REASONING_EFFORTS,
  modelCapabilitiesSchema,
} from 'librechat-data-provider';
import type { TModelCapabilities, TReasoningCapability } from 'librechat-data-provider';

const PROBE_TIMEOUT_MS = 5000;
const CACHE_TTL_MS = 10 * 60 * 1000;

export interface CapabilityProbeInput {
  endpoint: string;
  baseURL?: string;
  model: string;
}

interface CacheEntry {
  key: string;
  value: TModelCapabilities;
  expiresAt: number;
}

const descriptorCache = new Map<string, CacheEntry>();

/**
 * Cache identity: endpoint + baseURL + model + digest + version + schema
 * version. A model re-pulled under the same name produces a new entry once
 * the probe reports a different digest; stale entries expire on TTL.
 * Lookup uses the (endpoint, baseURL, model) prefix since digest/version are
 * only known after a probe.
 */
function fullCacheKey(input: CapabilityProbeInput, digest: string, version: string): string {
  return [
    input.endpoint,
    input.baseURL ?? '',
    input.model,
    digest,
    version,
    CAPABILITY_SCHEMA_VERSION,
  ].join('\n');
}

function lookupCache(input: CapabilityProbeInput): TModelCapabilities | undefined {
  const prefix = `${input.endpoint}\n${input.baseURL ?? ''}\n${input.model}\n`;
  let freshest: CacheEntry | undefined;
  const now = Date.now();
  for (const [key, entry] of descriptorCache) {
    if (!key.startsWith(prefix)) {
      continue;
    }
    if (entry.expiresAt <= now) {
      descriptorCache.delete(key);
      continue;
    }
    if (freshest == null || entry.expiresAt > freshest.expiresAt) {
      freshest = entry;
    }
  }
  return freshest?.value;
}

/** Test hook: reset the in-memory descriptor cache. */
export function __resetCapabilitiesCache(): void {
  descriptorCache.clear();
}

/** Strip a `/v1`-style API suffix so probes hit the Ollama root endpoints. */
export function toOllamaBase(baseURL: string): string {
  return baseURL.replace(/\/+$/, '').replace(/\/v1$/i, '');
}

interface OllamaShowResponse {
  capabilities?: string[];
  thinking?: {
    values?: Array<boolean | string>;
    default?: boolean | string;
  };
  details?: { digest?: string };
  digest?: string;
  model_info?: Record<string, unknown>;
}

async function fetchOllamaShow(baseURL: string, model: string): Promise<OllamaShowResponse> {
  const url = `${toOllamaBase(baseURL)}/api/show`;
  const response = await axios.post<OllamaShowResponse>(
    url,
    { model },
    {
      timeout: PROBE_TIMEOUT_MS,
    },
  );
  return response.data;
}

async function fetchOllamaVersion(baseURL: string): Promise<string> {
  try {
    const response = await axios.get<{ version?: string }>(`${toOllamaBase(baseURL)}/api/version`, {
      timeout: PROBE_TIMEOUT_MS,
    });
    return response.data?.version ?? '';
  } catch {
    return '';
  }
}

/**
 * Translate an Ollama `/api/show` response into the shared reasoning
 * descriptor. Three outcomes:
 *  - no `thinking` in capabilities -> unsupported (hide the control);
 *  - thinking supported but pinned (e.g. `values: [true]`) -> supported,
 *    control hidden with a "fixed at <value>" reason;
 *  - genuinely adjustable -> supported + slider on the standard scale.
 */
export function describeReasoning(
  model: string,
  info: OllamaShowResponse | null | undefined,
): TReasoningCapability {
  const capabilities = info?.capabilities ?? [];
  if (!capabilities.includes('thinking')) {
    return {
      support: ReasoningSupport.unsupported,
      control: ReasoningControl.hidden,
      reason: 'model reports no thinking capability',
    };
  }

  const thinking = info?.thinking;
  const values = Array.isArray(thinking?.values) ? thinking.values : undefined;
  if (values != null && values.length <= 1) {
    const fixedValue = values?.[0] ?? thinking?.default ?? true;
    return {
      support: ReasoningSupport.supported,
      control: ReasoningControl.hidden,
      fixed: true,
      fixedValue,
      reason: `thinking is fixed at ${String(fixedValue)} for ${model} — not adjustable`,
    };
  }

  return {
    support: ReasoningSupport.supported,
    control: ReasoningControl.slider,
    allowedValues: [...STANDARD_REASONING_EFFORTS],
    defaultValue: 'medium',
  };
}

function unknownDescriptor(input: CapabilityProbeInput): TModelCapabilities {
  return modelCapabilitiesSchema.parse({
    endpoint: input.endpoint,
    baseURL: input.baseURL,
    model: input.model,
    schemaVersion: CAPABILITY_SCHEMA_VERSION,
    fetchedAt: new Date().toISOString(),
    reasoning: {
      support: ReasoningSupport.unknown,
      control: ReasoningControl.hidden,
      reason: 'capability probe failed',
    },
  });
}

/**
 * Resolve capabilities for (endpoint, baseURL, model). Probes Ollama
 * `/api/show` through the trusted endpoint config supplied by the caller —
 * never a client-provided URL. Probe failures return `unknown` and never
 * block the chat path.
 */
export async function getModelCapabilities(
  input: CapabilityProbeInput,
): Promise<TModelCapabilities> {
  const cached = lookupCache(input);
  if (cached != null) {
    return cached;
  }

  if (!input.baseURL) {
    return unknownDescriptor(input);
  }

  try {
    const [info, version] = await Promise.all([
      fetchOllamaShow(input.baseURL, input.model),
      fetchOllamaVersion(input.baseURL),
    ]);
    const digest = info?.digest ?? info?.details?.digest ?? '';
    const descriptor = modelCapabilitiesSchema.parse({
      endpoint: input.endpoint,
      baseURL: input.baseURL,
      model: input.model,
      digest: digest || undefined,
      version: version || undefined,
      schemaVersion: CAPABILITY_SCHEMA_VERSION,
      fetchedAt: new Date().toISOString(),
      reasoning: describeReasoning(input.model, info),
    });
    descriptorCache.set(fullCacheKey(input, digest, version), {
      key: fullCacheKey(input, digest, version),
      value: descriptor,
      expiresAt: Date.now() + CACHE_TTL_MS,
    });
    return descriptor;
  } catch (error) {
    logger.warn(
      `[capabilities] probe failed for ${input.model} at ${input.baseURL}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return unknownDescriptor(input);
  }
}

export type ReasoningValidationResult =
  | { ok: true }
  | {
      ok: false;
      code: 'reasoning_unsupported' | 'reasoning_not_adjustable' | 'reasoning_invalid_value';
      reason?: string;
    };

/**
 * Validate an explicit user-supplied `reasoning_effort` against the resolved
 * descriptor. Unknown support fails closed for explicit values (the provider
 * may reject them) but never blocks a request that leaves the param unset.
 */
export function validateReasoningEffort(
  descriptor: TModelCapabilities | null | undefined,
  requestedEffort: string,
): ReasoningValidationResult {
  const reasoning = descriptor?.reasoning;
  if (reasoning == null || reasoning.support !== ReasoningSupport.supported) {
    return { ok: false, code: 'reasoning_unsupported', reason: reasoning?.reason };
  }
  if (reasoning.fixed === true || reasoning.control !== ReasoningControl.slider) {
    return { ok: false, code: 'reasoning_not_adjustable', reason: reasoning.reason };
  }
  if (reasoning.allowedValues != null && !reasoning.allowedValues.includes(requestedEffort)) {
    return {
      ok: false,
      code: 'reasoning_invalid_value',
      reason: `reasoning_effort "${requestedEffort}" is not in the model's supported values`,
    };
  }
  return { ok: true };
}
