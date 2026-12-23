import type { Readable, Writable } from 'node:stream';
import { AmbiguousProviderExecutionError } from './completion';

type Operation = 'open-session' | 'start-turn';
type Fault = 'invalid-state' | 'unauthorized' | 'protocol' | 'timeout' | 'remote';
type TerminalStatus = 'completed' | 'failed' | 'interrupted';

export interface ProviderTerminal {
  status: TerminalStatus;
  nativeId: string;
}

export interface ProviderExecutionAdapter {
  initialize(): Promise<void>;
  openThread(resumeId?: string): Promise<string>;
  startTurn(text: string, onText?: (delta: string) => void | boolean): Promise<{
    nativeId: string;
    completion: Promise<ProviderTerminal>;
  }>;
  interrupt(): Promise<void>;
  close(): void;
}

export class ProviderExecutionError extends Error {
  constructor(readonly code: Fault, readonly phase: string, readonly remoteCode?: number) {
    super(`Provider execution ${code} (${phase})`);
    this.name = 'ProviderExecutionError';
  }
}

const MAX_FRAME = 256 * 1024;
const MAX_STREAM = 1024 * 1024;
const MAX_INPUT = 32 * 1024;
const asObject = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const validId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x20]/.test(value);

type ConfirmThreadBinding = (binding: {
  nativeId: string;
  resumed: boolean;
  signal: AbortSignal;
}) => Promise<boolean>;

interface Pending {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: ProviderExecutionError) => void;
  timer: ReturnType<typeof setTimeout>;
  onResult?: (value: unknown) => void;
}

interface Active {
  nativeId?: string;
  onText?: (delta: string) => void | boolean;
  resolve: (value: ProviderTerminal) => void;
  reject: (error: AmbiguousProviderExecutionError) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Codex App Server JSONL over an injected local stdio pipe. Never starts a
 * process, selects credentials, authorizes tool requests, retries, or reconnects.
 * Its caller must own process containment and durable admission/reconciliation.
 */
export class CodexStdioAdapter implements ProviderExecutionAdapter {
  private state: 'new' | 'initializing' | 'ready' | 'opening' | 'thread' | 'closed' = 'new';
  private serial = 0;
  private received = 0;
  private threadId?: string;
  private remainder = Buffer.alloc(0);
  private pending = new Map<number, Pending>();
  private active?: Active;
  private threadBinding?: AbortController;
  private used = false;
  private interrupting = false;
  private checkingAuthorization = false;

  constructor(
    private readonly input: Writable,
    private readonly output: Readable,
    private readonly authorize: (operation: Operation, threadId?: string) => boolean,
    private readonly deadlineMs = 10_000,
    // Caller must verify resume ownership before sending the request via authorize.
    // This second gate confirms existing ownership on resume, or durably records
    // a new thread under the caller's already-authorized attempt before any turn.
    private readonly confirmThreadBinding?: ConfirmThreadBinding,
  ) {
    if (!Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 120_000) {
      throw new RangeError('Invalid provider deadline');
    }
    output.on('data', (data: Buffer | string) => this.read(Buffer.isBuffer(data) ? data : Buffer.from(data)));
    output.on('end', this.close);
    output.on('close', this.close);
    output.on('error', this.close);
    input.on('close', this.close);
    input.on('error', this.close);
  }

  async initialize() {
    if (this.state !== 'new') throw new ProviderExecutionError('invalid-state', 'initialize');
    this.state = 'initializing';
    try {
      await this.request('initialize', { clientInfo: { name: 'glorifier', version: '0.1.0' } }, result => {
        if (typeof asObject(result)?.userAgent !== 'string') throw new ProviderExecutionError('protocol', 'initialize');
      });
      this.ensureConnected('initialize');
      this.write({ method: 'initialized' });
      this.ensureConnected('initialize');
      this.state = 'ready';
    } catch (error) {
      this.close();
      throw error;
    }
  }

  async openThread(resumeId?: string) {
    if (this.state !== 'ready' || (resumeId !== undefined && !validId(resumeId))) {
      throw new ProviderExecutionError('invalid-state', 'open-session');
    }
    const confirm = this.confirmThreadBinding;
    if (!confirm) throw new ProviderExecutionError('unauthorized', 'thread binding');
    this.requireApproval('open-session', resumeId);
    this.state = 'opening';
    try {
      const method = resumeId ? 'thread/resume' : 'thread/start';
      await this.request(method, {
        ...(resumeId ? { threadId: resumeId } : {}),
        approvalPolicy: 'never',
        sandbox: 'read-only',
      }, result => {
        const id = asObject(asObject(result)?.thread)?.id;
        if (!validId(id) || (resumeId !== undefined && resumeId !== id)) {
          throw new ProviderExecutionError('protocol', 'open-session');
        }
        this.threadId = id;
      });
      this.ensureConnected('open-session');
      if (!this.threadId) throw new ProviderExecutionError('protocol', 'open-session');
      await this.requireThreadBinding(confirm, this.threadId, resumeId !== undefined);
      this.ensureConnected('open-session');
      this.state = 'thread';
      return this.threadId;
    } catch (error) {
      this.close();
      // A correlated remote rejection is a known result, not a lost creation.
      if (error instanceof ProviderExecutionError && error.code === 'remote') throw error;
      if (resumeId === undefined) throw new AmbiguousProviderExecutionError();
      throw error;
    }
  }

  async startTurn(text: string, onText?: (delta: string) => void | boolean) {
    if (this.state !== 'thread' || this.used || !this.threadId) {
      throw new ProviderExecutionError('invalid-state', 'start-turn');
    }
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > MAX_INPUT) {
      throw new ProviderExecutionError('protocol', 'start-turn input');
    }
    this.requireApproval('start-turn', this.threadId);
    this.used = true;
    let resolve!: Active['resolve'];
    let reject!: Active['reject'];
    const completion = new Promise<ProviderTerminal>((ok, fail) => { resolve = ok; reject = fail; });
    // Loss can occur before the caller receives the completion promise.
    void completion.catch(() => {});
    const turn: Active = { resolve, reject, onText, timer: setTimeout(this.close, this.deadlineMs) };
    this.active = turn;
    try {
      await this.request('turn/start', {
        threadId: this.threadId, input: [{ type: 'text', text, text_elements: [] }],
      }, result => {
        const id = asObject(asObject(result)?.turn)?.id;
        if (!validId(id)) throw new ProviderExecutionError('protocol', 'turn/start');
        turn.nativeId = id;
      });
      if (!turn.nativeId) throw new ProviderExecutionError('protocol', 'turn/start');
      return { nativeId: turn.nativeId, completion };
    } catch (error) {
      this.close();
      // Preserve a definitive, correlated rejection. All unknown outcomes
      // after dispatch remain ambiguous and cannot be replayed here.
      if (error instanceof ProviderExecutionError && error.code === 'remote') throw error;
      throw new AmbiguousProviderExecutionError();
    }
  }

  async interrupt() {
    const turnId = this.active?.nativeId;
    if (this.state !== 'thread' || !turnId || this.interrupting) {
      throw new ProviderExecutionError('invalid-state', 'interrupt');
    }
    this.interrupting = true;
    try {
      await this.request('turn/interrupt', { threadId: this.threadId, turnId });
    } catch {
      this.close();
      throw new AmbiguousProviderExecutionError();
    }
  }

  close = () => {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.threadBinding?.abort();
    this.remainder = Buffer.alloc(0);
    const turn = this.active;
    this.active = undefined;
    if (turn) {
      clearTimeout(turn.timer);
      turn.reject(new AmbiguousProviderExecutionError());
    }
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new ProviderExecutionError('protocol', p.method));
    }
    this.pending.clear();
    this.input.destroy();
    this.output.destroy();
  };

  private async requireThreadBinding(confirm: ConfirmThreadBinding, nativeId: string, resumed: boolean) {
    const controller = new AbortController();
    this.threadBinding = controller;
    const denied = new ProviderExecutionError('unauthorized', 'thread binding');
    let stop!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      stop = () => reject(denied);
      controller.signal.addEventListener('abort', stop, { once: true });
    });
    const timeout = setTimeout(() => controller.abort(), this.deadlineMs);
    try {
      const confirmed = await Promise.race([
        Promise.resolve().then(() => {
          if (controller.signal.aborted) throw denied;
          return confirm({ nativeId, resumed, signal: controller.signal });
        }),
        cancelled,
      ]);
      if (confirmed !== true || controller.signal.aborted) throw denied;
    } catch {
      throw denied;
    } finally {
      clearTimeout(timeout);
      controller.signal.removeEventListener('abort', stop);
      this.threadBinding = undefined;
    }
  }

  private ensureConnected(phase: string) {
    if (this.state === 'closed') throw new ProviderExecutionError('invalid-state', phase);
  }

  private requireApproval(operation: Operation, id?: string) {
    if (this.checkingAuthorization) throw new ProviderExecutionError('invalid-state', operation);
    let allowed = false;
    this.checkingAuthorization = true;
    try { allowed = this.authorize(operation, id) === true; } catch { /* fail closed */ }
    finally { this.checkingAuthorization = false; }
    this.ensureConnected(operation);
    if (!allowed) throw new ProviderExecutionError('unauthorized', operation);
  }

  private write(frame: Record<string, unknown>) {
    if (this.input.destroyed || this.input.writableEnded) throw new ProviderExecutionError('protocol', 'write');
    this.input.write(JSON.stringify(frame) + '\n', error => { if (error) this.close(); });
  }

  private request(method: string, params: Record<string, unknown>, onResult?: Pending['onResult']) {
    return new Promise((resolve, reject) => {
      const id = ++this.serial;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ProviderExecutionError('timeout', method));
        this.close();
      }, this.deadlineMs);
      this.pending.set(id, { method, resolve, reject, timer, onResult });
      try { this.write({ method, id, params }); } catch { this.close(); }
    });
  }

  private read(data: Buffer) {
    if (this.output.destroyed) return;
    this.received += data.length;
    if (this.received > MAX_STREAM) { this.close(); return; }
    let from = 0;
    while (this.state !== 'closed' && from < data.length) {
      const newline = data.indexOf(10, from);
      const fragment = data.subarray(from, newline < 0 ? data.length : newline);
      if (this.remainder.length + fragment.length > MAX_FRAME) { this.close(); return; }
      this.remainder = Buffer.concat([this.remainder, fragment]);
      if (newline < 0) return;
      const line = this.remainder;
      this.remainder = Buffer.alloc(0);
      from = newline + 1;
      try {
        const decoded = new TextDecoder('utf-8', { fatal: true }).decode(line);
        this.receive(asObject(JSON.parse(decoded)));
      } catch { this.close(); }
    }
  }

  private receive(frame?: Record<string, unknown>) {
    if (!frame) { this.close(); return; }
    if ('id' in frame) {
      // A server RPC (including an approval request) must never auto-proceed.
      if ('method' in frame || typeof frame.id !== 'number') { this.close(); return; }
      const p = this.pending.get(frame.id);
      if (!p) { this.close(); return; }
      this.pending.delete(frame.id);
      clearTimeout(p.timer);
      const err = asObject(frame.error);
      if (err && typeof err.code === 'number' && Number.isSafeInteger(err.code) &&
          typeof err.message === 'string' && !('result' in frame)) {
        p.reject(new ProviderExecutionError('remote', p.method, err.code));
      } else if ('result' in frame && !('error' in frame)) {
        try { p.onResult?.(frame.result); p.resolve(frame.result); }
        catch { p.reject(new ProviderExecutionError('protocol', p.method)); this.close(); }
      } else {
        p.reject(new ProviderExecutionError('protocol', p.method));
        this.close();
      }
      return;
    }

    const turn = this.active;
    const params = asObject(frame.params);
    if (!turn) return;
    if (frame.method === 'item/agentMessage/delta') {
      // Validate shape before filtering. Missing attribution or contradictory
      // active-turn identity cannot be silently discarded as unrelated output.
      if (!params || !validId(params.threadId) || !validId(params.turnId) ||
          typeof params.delta !== 'string' || !turn.nativeId) { this.close(); return; }
      if (params.threadId !== this.threadId) {
        if (params.turnId === turn.nativeId) this.close();
        return;
      }
      if (params.turnId !== turn.nativeId) return;
      // This is a synchronous sink. Refusal is terminal for this transport;
      // never build an unbounded queue behind a slow consumer.
      if (turn.onText?.(params.delta) === false) this.close();
    } else if (frame.method === 'turn/completed') {
      const final = asObject(params?.turn);
      const status = final?.status;
      // A terminal event is authoritative only when the complete shape and
      // both identities agree. A partial match contradicts the active binding;
      // before the start reply we cannot prove any completion is unrelated.
      if (!params || !validId(params.threadId) || !final || !validId(final.id) ||
          !turn.nativeId || (status !== 'completed' && status !== 'failed' && status !== 'interrupted')) {
        this.close();
        return;
      }
      const threadMatches = params.threadId === this.threadId;
      const turnMatches = final.id === turn.nativeId;
      if (!threadMatches && !turnMatches) return;
      if (!threadMatches || !turnMatches) { this.close(); return; }
      this.active = undefined;
      clearTimeout(turn.timer);
      turn.resolve({ status, nativeId: turn.nativeId });
    }
  }
}
