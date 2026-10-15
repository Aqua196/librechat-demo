import axios from 'axios';
import {
  ReasoningControl,
  ReasoningSupport,
  STANDARD_REASONING_EFFORTS,
} from 'librechat-data-provider';
import {
  describeReasoning,
  getModelCapabilities,
  validateReasoningEffort,
  __resetCapabilitiesCache,
} from './capabilities';

jest.mock('axios');

const mockedAxios = axios as jest.Mocked<typeof axios>;

const input = {
  endpoint: 'Ollama (Local)',
  baseURL: 'http://localhost:11435/v1',
  model: 'qwen3:4b',
};

beforeEach(() => {
  jest.clearAllMocks();
  __resetCapabilitiesCache();
  mockedAxios.get.mockResolvedValue({ data: { version: '0.34.4' } } as never);
});

describe('describeReasoning', () => {
  it('reports unsupported when the model has no thinking capability', () => {
    const result = describeReasoning('qwen2.5:3b-32k', {
      capabilities: ['completion', 'tools'],
    });
    expect(result.support).toBe(ReasoningSupport.unsupported);
    expect(result.control).toBe(ReasoningControl.hidden);
    expect(result.reason).toBe('model reports no thinking capability');
  });

  it('reports fixed thinking as supported-but-hidden with a reason', () => {
    const result = describeReasoning('qwen3:4b', {
      capabilities: ['completion', 'tools', 'thinking'],
      thinking: { values: [true], default: true },
    });
    expect(result.support).toBe(ReasoningSupport.supported);
    expect(result.control).toBe(ReasoningControl.hidden);
    expect(result.fixed).toBe(true);
    expect(result.reason).toBe('thinking is fixed at true for qwen3:4b — not adjustable');
  });
});

describe('getModelCapabilities', () => {
  it('probes /api/show via the trusted baseURL and caches the descriptor', async () => {
    mockedAxios.post.mockResolvedValue({
      data: { capabilities: ['completion', 'tools'], details: { digest: 'abc123' } },
    } as never);

    const first = await getModelCapabilities(input);
    expect(first.reasoning.support).toBe(ReasoningSupport.unsupported);
    expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    expect(mockedAxios.post).toHaveBeenCalledWith(
      'http://localhost:11435/api/show',
      { model: 'qwen3:4b' },
      expect.objectContaining({ timeout: expect.any(Number) }),
    );

    const second = await getModelCapabilities(input);
    expect(second).toEqual(first);
    expect(mockedAxios.post).toHaveBeenCalledTimes(1);
  });

  it('returns unknown on probe failure without throwing', async () => {
    mockedAxios.post.mockRejectedValue(new Error('ECONNREFUSED'));
    const result = await getModelCapabilities(input);
    expect(result.reasoning.support).toBe(ReasoningSupport.unknown);
    expect(result.reasoning.control).toBe(ReasoningControl.hidden);
  });
});

describe('validateReasoningEffort', () => {
  it('rejects explicit values for unsupported and fixed models, accepts adjustable', async () => {
    mockedAxios.post.mockResolvedValue({ data: { capabilities: ['completion'] } } as never);
    const unsupported = await getModelCapabilities(input);
    expect(validateReasoningEffort(unsupported, 'high')).toEqual(
      expect.objectContaining({ ok: false, code: 'reasoning_unsupported' }),
    );

    const fixed = {
      ...unsupported,
      reasoning: {
        ...unsupported.reasoning,
        support: ReasoningSupport.supported,
        fixed: true,
      },
    };
    expect(validateReasoningEffort(fixed, 'high').ok).toBe(false);

    const adjustable = {
      ...unsupported,
      reasoning: {
        ...unsupported.reasoning,
        support: ReasoningSupport.supported,
        control: ReasoningControl.slider,
        allowedValues: [...STANDARD_REASONING_EFFORTS],
      },
    };
    expect(validateReasoningEffort(adjustable, 'high')).toEqual({ ok: true });
    expect(validateReasoningEffort(adjustable, 'bogus').ok).toBe(false);
  });
});
