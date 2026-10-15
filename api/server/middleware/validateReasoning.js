const { getModelCapabilities, validateReasoningEffort } = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');

/**
 * Capability-aware `reasoning_effort` gate, run after buildEndpointOption.
 * When the user explicitly sets a reasoning effort, validate it against the
 * probed descriptor for custom endpoints; illegal explicit values are
 * stripped before provider invocation so the provider cannot 400. Requests
 * that leave the param unset pass through untouched.
 */
const validateReasoning = async (req, res, next) => {
  const endpointOption = req.body?.endpointOption;
  const explicit =
    endpointOption?.reasoning_effort ?? endpointOption?.model_parameters?.reasoning_effort;
  if (explicit == null || explicit === '') {
    return next();
  }

  const customEndpoint = req.config?.endpoints?.custom?.find((e) => e.name === req.body?.endpoint);
  if (customEndpoint == null) {
    return next();
  }

  const model = endpointOption?.model_parameters?.model ?? endpointOption?.model ?? req.body?.model;
  try {
    const descriptor = await getModelCapabilities({
      endpoint: req.body.endpoint,
      baseURL: customEndpoint.baseURL,
      model,
    });
    const verdict = validateReasoningEffort(descriptor, String(explicit));
    if (!verdict.ok) {
      logger.warn(
        `[capabilities] dropping reasoning_effort=${explicit} for ${model}: ` +
          `${verdict.code}${verdict.reason ? ` (${verdict.reason})` : ''}`,
      );
      if (endpointOption?.reasoning_effort != null) {
        endpointOption.reasoning_effort = undefined;
      }
      if (endpointOption?.model_parameters?.reasoning_effort != null) {
        endpointOption.model_parameters.reasoning_effort = undefined;
      }
    }
  } catch (error) {
    logger.error('[capabilities] reasoning validation failed', error);
  }
  return next();
};

module.exports = validateReasoning;
