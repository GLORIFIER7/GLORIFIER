// Inspect supplied output only. No launcher, model API, tools, or mission writes.
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { TextDecoder } from 'node:util';

const MAX_BYTES = 1024 * 1024;
const MAX_RECORDS = 4096;
const formats = new Set(['deepseek-harness', 'qwen-code', 'qwen-agent']);
const allowedDsh = new Set(['text', 'status', 'thinking', 'tool_call', 'tool_result']);
const isRecord = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const invalid = () => ({ status: 'NOT_VERIFIED', verified: false, executionAuthorized: false });
const validSession = (x) => typeof x === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(x);

function checkDeepSeek(records) {
  const [first] = records;
  const last = records.at(-1);
  if (records.length < 2 || first.type !== 'session' || !validSession(first.sessionId)) return false;
  if (last.type !== 'final' || last.sessionId !== first.sessionId || last.reason?.kind !== 'completed') return false;
  return records.slice(1, -1).every((item) =>
    allowedDsh.has(item.type) && (item.sessionId === undefined || item.sessionId === first.sessionId));
}

// Only the simple foreground stream is supported. Ambiguous nested results,
// older clients without terminal_reason, and policy stops yield no completion.
function checkQwenCode(records) {
  const [first] = records;
  const last = records.at(-1);
  if (records.length < 2 || first.type !== 'system' || first.subtype !== 'session_start'
      || !validSession(first.session_id)) return false;
  if (records.some((item) => item.session_id !== first.session_id || item.parent_tool_use_id != null)) return false;
  return last.type === 'result' && last.subtype === 'success' && last.is_error === false
    && last.terminal_reason === 'completed'
    && records.slice(1, -1).every((item) => item.type === 'assistant'
      && item.message?.role === 'assistant' && Array.isArray(item.message.content));
}

// A Qwen-Agent response list is a snapshot. It has no terminal event.
function checkQwenAgent(records) {
  return records.every((item) => item.role === 'assistant' && item.function_call == null
    && item.tool_calls == null && (typeof item.content === 'string' ? item.content.trim().length > 0
      : Array.isArray(item.content) && item.content.length > 0
        && item.content.every((part) => isRecord(part) && typeof part.text === 'string' && part.text.trim().length > 0)));
}

export function inspectAgentOutput(format, exitCode, bytes) {
  if (!formats.has(format) || exitCode !== 0 || !Buffer.isBuffer(bytes)
      || !bytes.length || bytes.length > MAX_BYTES) return invalid();
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    let records;
    if (format === 'qwen-agent') {
      records = JSON.parse(text);
    } else {
      const lines = text.split(/\r?\n/, MAX_RECORDS + 2);
      if (lines.at(-1) === '') lines.pop();
      if (lines.length > MAX_RECORDS) return invalid();
      records = lines.map((line) => JSON.parse(line));
    }
    if (!Array.isArray(records) || !records.length || records.length > MAX_RECORDS
        || !records.every((r) => isRecord(r) && (r.truncated === undefined || r.truncated === false))) return invalid();
    const recognized = format === 'deepseek-harness' ? checkDeepSeek(records)
      : format === 'qwen-code' ? checkQwenCode(records) : checkQwenAgent(records);
    if (!recognized) return invalid();
    return {
      format, status: format === 'qwen-agent' ? 'MESSAGE_SNAPSHOT_ONLY' : 'REPORTED_COMPLETED',
      verified: false, executionAuthorized: false, recordCount: records.length,
      transcriptSha256: createHash('sha256').update(bytes).digest('hex'),
    };
  } catch {
    return invalid();
  }
}

async function main() {
  const [format, exit] = process.argv.slice(2);
  if (process.argv.length !== 4 || !formats.has(format) || exit !== '0') return invalid();
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_BYTES) return invalid();
    chunks.push(chunk);
  }
  return inspectAgentOutput(format, 0, Buffer.concat(chunks));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await main().catch(invalid);
  console.log(JSON.stringify(report));
  // Success means format recognition only.
  process.exitCode = report.status === 'NOT_VERIFIED' ? 1 : 0;
}
