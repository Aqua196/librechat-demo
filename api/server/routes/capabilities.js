const express = require('express');
const { getModelCapabilities } = require('@librechat/api');
const requireJwtAuth = require('~/server/middleware/requireJwtAuth');
const configMiddleware = require('~/server/middleware/config/app');

const router = express.Router();

/**
 * GET /api/capabilities?endpoint=<name>&model=<id>
 * Resolve a model's capability descriptor by probing the provider through
 * the *trusted* endpoint config (librechat.yaml) — never a client-supplied
 * URL. Only configured custom endpoints are probed; anything else is a 400.
 * Probe failures yield `reasoning.support: 'unknown'` so ordinary chat is
 * never blocked by this feature.
 */
router.get('/', requireJwtAuth, configMiddleware, async (req, res) => {
  const { endpoint, model } = req.query ?? {};
  if (typeof endpoint !== 'string' || typeof model !== 'string' || !endpoint || !model) {
    return res.status(400).json({ error: 'endpoint and model query params are required' });
  }

  const customEndpoint = req.config?.endpoints?.custom?.find((e) => e.name === endpoint);
  if (customEndpoint == null) {
    return res.status(400).json({ error: `unknown or unsupported endpoint: ${endpoint}` });
  }

  try {
    const descriptor = await getModelCapabilities({
      endpoint,
      baseURL: customEndpoint.baseURL,
      model,
    });
    return res.status(200).json(descriptor);
  } catch (error) {
    return res.status(502).json({ error: 'capability probe failed' });
  }
});

module.exports = router;
