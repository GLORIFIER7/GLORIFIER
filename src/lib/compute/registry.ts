import type { ComputeResource } from './types';

function env(name: string): string | undefined {
  const value = process.env[name];
  return value && value.trim() ? value.trim() : undefined;
}

function secureEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) return false;
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return url.protocol === 'https:' || (url.protocol === 'http:' && loopback);
  } catch {
    return false;
  }
}

export function listComputeResources(): ComputeResource[] {
  const resources: ComputeResource[] = [
    {
      id: 'local-cpu',
      name: 'GLORIFIER CPU Worker',
      kind: 'cpu',
      provider: 'Railway / Node.js',
      status: 'ready',
      concurrency: Math.max(1, Number(env('GLORIFIER_CPU_CONCURRENCY') || 2)),
      models: [],
      capabilities: ['batch', 'data', 'orchestration', 'health-monitoring']
    }
  ];

  const ollama = env('OLLAMA_BASE_URL');
  const ollamaToken = env('OLLAMA_AUTH_TOKEN');
  if (ollama) {
    // Match the existing Ollama provider opt-in. A configured bearer alone is
    // not authorization. Neither readiness nor this flag proves free entitlement.
    const models = (env('OLLAMA_MODELS') || env('OLLAMA_MODEL') || '').split(',').map(v => v.trim()).filter(Boolean);
    const configured = models.length > 0 && Boolean(ollamaToken) && process.env.OLLAMA_AUTHORIZED === 'true' && secureEndpoint(ollama);
    resources.push({
      id: 'ollama-gpu',
      name: 'Self-Hosted Ollama Inference',
      kind: 'gpu',
      provider: 'Self-hosted / Ollama',
      status: configured ? 'ready' : 'degraded',
      endpoint: ollama,
      concurrency: Math.max(1, Number(env('OLLAMA_CONCURRENCY') || 2)),
      models,
      capabilities: ['llm-inference', 'code', 'reasoning', 'local-data', ...(configured ? ['credential-configured'] : [])]
    });
  }

  const worker = env('GLORIFIER_COMPUTE_WORKER_URL');
  const workerToken = env('GLORIFIER_COMPUTE_WORKER_TOKEN');
  if (worker) {
    const models = (env('GLORIFIER_WORKER_MODELS') || '').split(',').map(v => v.trim()).filter(Boolean);
    const configured = models.length > 0 && Boolean(workerToken) && secureEndpoint(worker);
    resources.push({
      id: 'remote-gpu-worker',
      name: 'External GPU Worker',
      kind: 'worker',
      provider: env('GLORIFIER_COMPUTE_WORKER_PROVIDER') || 'External GPU',
      status: configured ? 'ready' : 'degraded',
      endpoint: worker,
      concurrency: Math.max(1, Number(env('GLORIFIER_WORKER_CONCURRENCY') || 4)),
      models,
      capabilities: ['llm-inference', 'batch', 'embedding', 'code', 'gpu', ...(configured ? ['credential-configured'] : [])]
    });
  }

  return resources;
}
