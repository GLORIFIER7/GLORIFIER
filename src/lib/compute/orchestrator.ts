import type { ComputeResource, ComputeSnapshot, ComputeTask, ComputeTaskResult } from './types';
import { listComputeResources } from './registry';
import { ollamaModelMatches, ollamaServerUrl } from '../ai/ollama-endpoint';
import { normalizeOpenAIFinishReason, reportedServedModel } from '../ai/completion';

const counters = { completed: 0, failed: 0 };
let activeTasks = 0;
let queuedTasks = 0;
const REQUEST_TIMEOUT_MS = Math.max(5_000, Number(process.env.GLORIFIER_COMPUTE_TIMEOUT_MS || 120_000));

function authHeaders(token?: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {})
  };
}

// The same 2 MiB wire-response bound used by provider model discovery. Keep
// the timer active until the body finishes, not merely until response headers.
const MAX_COMPUTE_RESPONSE_BYTES = 2 * 1024 * 1024;

async function readBoundedComputeText(response: Response): Promise<string> {
  if (Number(response.headers.get('content-length') || 0) > MAX_COMPUTE_RESPONSE_BYTES) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error('Compute response exceeds byte limit.');
  }
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const chunks: string[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_COMPUTE_RESPONSE_BYTES) throw new Error('Compute response exceeds byte limit.');
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join('');
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

async function fetchTextWithTimeout(url: string, init: RequestInit): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    // Do not forward bearer tokens or prompts to a redirect destination.
    const response = await fetch(url, { ...init, redirect: 'error', signal: controller.signal });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error('Compute resource rejected the request.');
    }
    return await readBoundedComputeText(response);
  } finally {
    clearTimeout(timeout);
  }
}

function modelMatches(resource: ComputeResource, requested: string, served: string): boolean {
  return resource.id === 'ollama-gpu' ? ollamaModelMatches(requested, served) : requested === served;
}

function supportsModel(resource: ComputeResource, requested: string): boolean {
  return resource.models.some(model => modelMatches(resource, requested, model));
}

function resourceToken(resource: ComputeResource): string {
  return (resource.id === 'ollama-gpu' ? process.env.OLLAMA_AUTH_TOKEN : process.env.GLORIFIER_COMPUTE_WORKER_TOKEN)?.trim() ?? '';
}

async function runRemote(resource: ComputeResource, task: ComputeTask, model: string, token: string): Promise<ComputeTaskResult> {
  const started = Date.now();
  const body = await fetchTextWithTimeout(resource.endpoint!, {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ task: { ...task, preferredModel: model } })
  });
  const parsed = JSON.parse(body);
  // The worker contract returns ComputeTaskResult. Arbitrary HTTP text, a
  // different task's reply, or an unreported/mismatched model is not proof.
  const servedModel = reportedServedModel(parsed?.servedModel);
  if (parsed?.taskId !== task.id || parsed?.status !== 'completed' || !servedModel
      || !modelMatches(resource, model, servedModel) || (parsed.model !== undefined && parsed.model !== model)
      || typeof parsed?.text !== 'string' || !parsed.text.trim()) {
    throw new Error('External compute result was not verified.');
  }
  return {
    taskId: task.id,
    resourceId: resource.id,
    model,
    servedModel,
    status: 'completed',
    text: parsed.text,
    latencyMs: Date.now() - started
  };
}

async function runOllama(resource: ComputeResource, task: ComputeTask, model: string, token: string): Promise<ComputeTaskResult> {
  const started = Date.now();
  if (!model) throw new Error('OLLAMA_MODELS or OLLAMA_MODEL must name at least one model for self-hosted inference.');

  const baseUrl = ollamaServerUrl(resource.endpoint!);
  const body = await fetchTextWithTimeout(`${baseUrl}/api/generate`, {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ model, prompt: task.objective, stream: false })
  });
  const parsed = JSON.parse(body);
  const completion = normalizeOpenAIFinishReason(parsed?.done === true ? parsed.done_reason : undefined);
  const servedModel = reportedServedModel(parsed?.model);
  if (completion.status !== 'complete' || !servedModel || !modelMatches(resource, model, servedModel)
      || typeof parsed?.response !== 'string' || !parsed.response.trim()) {
    throw new Error('Ollama completion or served model was not verified.');
  }
  return { taskId: task.id, resourceId: resource.id, model, servedModel, status: 'completed', text: parsed.response, latencyMs: Date.now() - started };
}

export async function executeComputeTask(task: ComputeTask): Promise<ComputeTaskResult> {
  const requestedModel = task.preferredModel;
  const resources = listComputeResources()
    .filter(r => r.status === 'ready' && r.capabilities.includes('llm-inference') && r.models.length > 0)
    // A nonempty request is a model pin, not a soft preference that may
    // cause an unlisted local model to load or another model to be selected.
    .filter(r => !requestedModel || supportsModel(r, requestedModel))
    .sort((a, b) => (b.kind === 'gpu' ? 1 : 0) - (a.kind === 'gpu' ? 1 : 0));
  const resource = resources[0];

  if (!resource) {
    queuedTasks += 1;
    return {
      taskId: task.id,
      resourceId: 'none',
      status: 'failed',
      dispatchOutcome: 'not-dispatched',
      error: 'No authenticated independent LLM compute resource is currently ready for the configured model.'
    };
  }

  const pinnedModel = requestedModel || resource.models[0];
  const token = resourceToken(resource);
  activeTasks += 1;
  try {
    // One selected resource, one dispatch. A lost, incomplete or rejected
    // result cannot prove the original worker did not execute. Never silently
    // retry a different (possibly billable) provider.
    const result = resource.id === 'ollama-gpu'
      ? await runOllama(resource, task, pinnedModel, token)
      : await runRemote(resource, task, pinnedModel, token);
    // Keep an in-flight result from escaping after an observed revocation or
    // change of endpoint, credential, or the exact requested model's eligibility.
    const current = listComputeResources().find(entry => entry.id === resource.id);
    if (!current || current.status !== 'ready' || current.endpoint !== resource.endpoint
        || resourceToken(current) !== token || !current.capabilities.includes('llm-inference')
        || result.model !== pinnedModel || !result.servedModel
        || !modelMatches(current, pinnedModel, result.servedModel)
        || !supportsModel(current, pinnedModel) || !supportsModel(current, result.servedModel)) {
      throw new Error('Compute authorization changed during execution.');
    }
    counters.completed += 1;
    return { ...result, dispatchOutcome: 'completed' };
  } catch {
    counters.failed += 1;
    // Provider failure bodies and credential-bearing addresses must not leave the execution boundary.
    console.warn(`[Compute] ${resource.name} request failed`);
    return {
      taskId: task.id,
      resourceId: resource.id,
      status: 'failed',
      dispatchOutcome: 'unconfirmed',
      error: `${resource.name}: request failed or unverified result; no alternate resource was dispatched.`
    };
  } finally {
    activeTasks = Math.max(0, activeTasks - 1);
  }
}

export function getComputeSnapshot(): ComputeSnapshot {
  const resources = listComputeResources();
  const ready = resources.filter(r => r.status === 'ready');
  return {
    resources,
    queuedTasks,
    activeTasks,
    completedTasks: counters.completed,
    failedTasks: counters.failed,
    capacity: {
      totalConcurrency: resources.reduce((sum, r) => sum + r.concurrency, 0),
      readyConcurrency: ready.reduce((sum, r) => sum + r.concurrency, 0),
      gpuResources: ready.filter(r => r.kind === 'gpu' || r.capabilities.includes('gpu')).length,
      inferenceResources: ready.filter(r => r.capabilities.includes('llm-inference')).length
    }
  };
}
