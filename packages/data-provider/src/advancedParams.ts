/**
 * Generation-parameter keys governed by the conversation-level
 * `advancedParamsEnabled` switch. Both wire spellings are listed so
 * saved conversations and presets from different endpoint styles
 * observe the same rule.
 */
export const advancedGenerationParamKeys: ReadonlySet<string> = new Set([
  'temperature',
  'top_p',
  'topP',
  'topK',
  'frequency_penalty',
  'presence_penalty',
  'frequencyPenalty',
  'presencePenalty',
  'max_tokens',
  'maxTokens',
  'maxOutputTokens',
  'stop',
]);

/**
 * Whether conversation-sourced advanced overrides apply to a request:
 * the switch must be on and the owning model (when recorded) must
 * match the model being requested.
 */
export function advancedOverridesApply({
  enabled,
  currentModel,
  owningModel,
}: {
  enabled?: boolean;
  currentModel?: string | null;
  owningModel?: string | null;
}): boolean {
  if (enabled !== true) {
    return false;
  }
  if (owningModel == null || owningModel === '') {
    return true;
  }
  return owningModel === currentModel;
}
