import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const workflowsDir = fileURLToPath(new URL('../.github/workflows/', import.meta.url));

// Parse a workflow file into jobs and their steps. Only the small YAML subset
// used by GitHub workflow files is supported: jobs and steps mappings with
// block or single-line values.
function parseJobs(source) {
  const lines = source.split(/\r?\n/);
  const jobs = [];
  let inJobs = false;
  let jobsIndent = -1;
  let jobIndent = -1;
  let currentJob = null;
  let stepsKeyIndent = -1;
  let stepItemIndent = -1;
  let currentStep = null;

  const finishStep = () => {
    if (currentJob && currentStep) currentJob.steps.push(currentStep);
    currentStep = null;
  };
  const finishJob = () => {
    finishStep();
    if (currentJob) jobs.push(currentJob);
    currentJob = null;
    stepsKeyIndent = -1;
    stepItemIndent = -1;
  };
  const indentOf = (line) => line.match(/^ */)[0].length;
  const isSkippable = (line) => line.trim() === '' || line.trim().startsWith('#');

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const lineNumber = index + 1;
    if (isSkippable(line)) continue;
    const indent = indentOf(line);
    const trimmed = line.trim();

    if (!inJobs) {
      if (/^jobs:\s*(#.*)?$/.test(line)) {
        inJobs = true;
        jobsIndent = indent;
      }
      continue;
    }

    if (indent <= jobsIndent) {
      finishJob();
      inJobs = false;
      continue;
    }

    if (currentStep) {
      // Collect every line until the next sibling step or the end of the steps block.
      const isNextStepItem = stepItemIndent >= 0 && indent === stepItemIndent
        && line.startsWith(trimmed.startsWith('- ') ? `${' '.repeat(indent)}- ` : '');
      const isOutsideSteps = stepsKeyIndent >= 0 && indent <= stepsKeyIndent;
      if (isNextStepItem || isOutsideSteps) {
        finishStep();
      } else {
        currentStep.lines.push({ lineNumber, indent, text: line });
        continue;
      }
    }

    if (stepsKeyIndent >= 0 && indent <= stepsKeyIndent) {
      stepsKeyIndent = -1;
      stepItemIndent = -1;
    }

    if (/^[A-Za-z0-9_-]+:\s*$/.test(trimmed) && (jobIndent < 0 || indent === jobIndent)) {
      if (jobIndent < 0) jobIndent = indent;
      if (indent === jobIndent) {
        finishJob();
        currentJob = { name: trimmed.slice(0, -1), lineNumber, steps: [] };
        continue;
      }
    }

    if (currentJob && /^steps:\s*(#.*)?$/.test(trimmed) && stepsKeyIndent < 0) {
      stepsKeyIndent = indent;
      stepItemIndent = -1;
      continue;
    }

    if (currentJob && stepsKeyIndent >= 0 && trimmed.startsWith('- ') && indent > stepsKeyIndent) {
      if (stepItemIndent < 0) stepItemIndent = indent;
      if (indent === stepItemIndent) {
        currentStep = {
          lineNumber,
          lines: [{ lineNumber, indent: indent + 2, text: `${' '.repeat(indent + 2)}${trimmed.slice(2)}` }],
        };
      }
    }
  }
  finishJob();
  return jobs;
}

// Extract `uses` values and run scripts from one parsed step.
function readStep(step) {
  const uses = [];
  const scripts = [];
  const lines = step.lines;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const usesMatch = line.text.match(/^\s+uses:\s*(\S+)\s*(?:#.*)?$/);
    if (usesMatch) uses.push(usesMatch[1].replace(/^['"]|['"]$/g, ''));
    const runMatch = line.text.match(/^(\s+)run:\s*(.*)$/);
    if (!runMatch) continue;
    const runIndent = runMatch[1].length;
    let value = runMatch[2].trim();
    // Drop trailing YAML comments on a single-line run value only when unquoted.
    if (!/^["']/.test(value)) value = value.replace(/\s+#.*$/, '');
    if (value === '|' || value === '|-' || value === '|+' || value === '>' || value === '>-' || value === '>+') {
      const scriptLines = [];
      for (let next = index + 1; next < lines.length; next += 1) {
        if (lines[next].indent <= runIndent) break;
        scriptLines.push(lines[next].text);
      }
      scripts.push({ lineNumber: line.lineNumber, text: scriptLines.join('\n') });
    } else {
      if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
      if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
      if (value) scripts.push({ lineNumber: line.lineNumber, text: value });
    }
  }
  return { uses, scripts };
}

// Find commands that call the `python` executable directly. `python3`, paths
// such as `.venv/bin/python`, commands such as `uv run ... python`, and text
// inside heredocs or comments do not rely on `actions/setup-python`.
export function findPythonCommands(script) {
  const found = [];
  const lines = script.split(/\r?\n/);
  let heredoc = null;
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    if (heredoc) {
      if (trimmed === heredoc) heredoc = null;
      continue;
    }
    if (!trimmed || trimmed.startsWith('#')) continue;
    const marker = trimmed.match(/<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/);
    if (marker) heredoc = marker[2];
    const withoutComment = trimmed.replace(/(^|\s)#(?![^\s]*['"`]).*$/, '').trim();
    const segments = withoutComment.split(/(?:&&|\|\||;|\|)/);
    for (const segment of segments) {
      let command = segment.trim().replace(/^[({]\s*/, '');
      command = command.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, '');
      command = command.replace(/^(?:exec|command|time|nohup)\s+/, '');
      const call = command.match(/^(?:["']?python(?:\.exe)?["']?)(?=\s|$)/);
      if (call) found.push({ text: segment.trim(), line: index });
    }
  }
  return found;
}

function analyzeWorkflow(source, filename, stats) {
  const violations = [];
  for (const job of parseJobs(source)) {
    let setupSeen = false;
    for (const step of job.steps) {
      const { uses, scripts } = readStep(step);
      if (uses.some((value) => /^actions\/setup-python@/.test(value))) setupSeen = true;
      for (const script of scripts) {
        for (const call of findPythonCommands(script.text)) {
          stats?.push({ file: filename, job: job.name, command: call.text, setupSeen });
          if (!setupSeen) {
            violations.push({
              file: filename,
              job: job.name,
              stepLine: step.lineNumber,
              command: call.text,
            });
          }
        }
      }
    }
  }
  return violations;
}

function formatViolations(violations) {
  return violations.map((item) =>
    `${item.file} (job "${item.job}", step at line ${item.stepLine}): "${item.command}" runs before actions/setup-python in the same job`,
  ).join('\n');
}

test('workflow scan rejects python before setup-python in the same job', () => {
  const workflow = [
    'jobs:',
    '  build:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - name: Run before setup',
    '        run: python script.py',
    '      - name: Set up Python',
    '        uses: actions/setup-python@v6',
    '        with:',
    '          python-version: "3.12"',
    '      - name: Run after setup',
    '        run: python script.py',
  ].join('\n');
  const violations = analyzeWorkflow(workflow, 'example.yml');
  assert.equal(violations.length, 1);
  assert.match(formatViolations(violations), /Run before setup|python script\.py/);
  assert.equal(violations[0].job, 'build');
  assert.equal(violations[0].stepLine, 5);
});

test('workflow scan accepts python after setup-python and ignores safe python references', () => {
  const workflow = [
    'jobs:',
    '  build:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/setup-python@v6',
    '      - run: python script.py',
    '  other:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    "      - run: python3 script.py",
    '      - run: .venv/bin/python script.py',
    '      - run: uv run --no-build python script.py',
    '      - run: docker run --entrypoint python image -c "print(1)"',
    '      - run: |',
    '          # python is only mentioned in a comment',
    '          python3 - <<\'PY\'',
    '          python = "not a command"',
    '          PY',
  ].join('\n');
  assert.deepEqual(analyzeWorkflow(workflow, 'example.yml'), []);
});

test('workflow scan rejects python when setup-python exists only in another job', () => {
  const workflow = [
    'jobs:',
    '  setup:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/setup-python@v6',
    '  build:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - run: "python -m pip install package"',
  ].join('\n');
  const violations = analyzeWorkflow(workflow, 'example.yml');
  assert.equal(violations.length, 1);
  assert.equal(violations[0].job, 'build');
});

test('workflow scan catches python inside multiline run blocks and command chains', () => {
  const workflow = [
    'jobs:',
    '  check:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - name: Multi',
    '        run: |',
    '          set -euo pipefail',
    '          echo start; python -m json.tool file.json',
    '      - name: Chained',
    '        run: npm ci && python script.py',
  ].join('\n');
  assert.equal(analyzeWorkflow(workflow, 'example.yml').length, 2);
});

test('every workflow calls python only after setup-python in the same job', async () => {
  const entries = (await readdir(workflowsDir)).filter((name) => /\.ya?ml$/.test(name)).sort();
  assert.ok(entries.length > 0, 'expected workflow files');
  const sources = await Promise.all(entries.map(async (name) => [name, await readFile(workflowsDir + name, 'utf8')]));
  const stats = [];
  const violations = sources.flatMap(([name, source]) => analyzeWorkflow(source, name, stats));
  // Guard against a parser regression that silently finds nothing.
  assert.ok(stats.length >= 10, `expected to find python calls in workflows, found ${stats.length}`);
  assert.equal(violations.length, 0, formatViolations(violations));
});
