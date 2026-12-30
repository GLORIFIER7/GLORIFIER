export type ComputeResourceKind = 'cpu' | 'gpu' | 'inference' | 'worker';

export interface ComputeResource {
  id: string;
  name: string;
  kind: ComputeResourceKind;
  provider: string;
  status: 'ready' | 'degraded' | 'offline';
  endpoint?: string;
  models: string[];
  concurrency: number;
  capabilities: string[];
}

export interface ComputeTask {
  id: string;
  objective: string;
  taskType: 'inference' | 'batch' | 'embedding' | 'code' | 'data';
  preferredModel?: string;
  priority?: number;
}

export interface ComputeTaskResult {
  taskId: string;
  resourceId: string;
  /** Exact requested model when one was selected. */
  model?: string;
  /** Runtime-reported identity, never synthesized from the request. */
  servedModel?: string;
  status: 'completed' | 'failed' | 'queued';
  /** Failed after dispatch does not prove that the worker did not execute. */
  dispatchOutcome?: 'not-dispatched' | 'unconfirmed' | 'completed';
  text?: string;
  latencyMs?: number;
  error?: string;
}

export interface ComputeSnapshot {
  resources: ComputeResource[];
  queuedTasks: number;
  activeTasks: number;
  completedTasks: number;
  failedTasks: number;
  capacity: {
    totalConcurrency: number;
    readyConcurrency: number;
    gpuResources: number;
    inferenceResources: number;
  };
}
