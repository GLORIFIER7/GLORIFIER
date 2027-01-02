import {posix} from 'node:path';

// Which tests GitHub runs. In this repository a workflow names most of its test files one by one, so
// a test in a new file passes here and is never run again. Only the owner can add a name to a
// workflow, but the agent can put its test into a file that is already named.
export const TEST = /\.test\.(?:[cm]?[jt]sx?)$/;
const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;

/** The commands of the workflows, with those of every package script that they start. */
function commandsOnGitHub(workspace) {
  let text = workspace.files().filter(path => WORKFLOW.test(path)).map(path => workspace.contents(path) ?? '').join('\n');
  let scripts = {};
  try { scripts = JSON.parse(workspace.contents('package.json') ?? '{}').scripts ?? {}; } catch { /* then only what the workflows say counts */ }
  const started = new Set();
  for (let size = -1; size !== started.size;) {
    size = started.size;
    const names = [...text.matchAll(/\brun(?:\s+-\S+)*\s+([\w:.-]+)/g)].map(([, name]) => name);
    if (/\bnpm\s+(?:t|test)\b/.test(text)) names.push('test');
    for (const name of names.filter(entry => Object.hasOwn(scripts, entry) && !started.has(entry))) {
      started.add(name);
      text += `\n${scripts[name]}`;
    }
  }
  return text;
}
/** A pattern such as tests/*.test.mjs, which stays within one folder. */
function fits(path, pattern) {
  const [head, tail, ...more] = pattern.replace(/^\.\//, '').split('*');
  return tail !== undefined && more.length === 0 && path.length >= head.length + tail.length &&
    path.startsWith(head) && path.endsWith(tail) && !path.slice(head.length, path.length - tail.length).includes('/');
}

/** The test files that a workflow runs. In doubt a file counts as run: a package in a folder of its own has scripts of its own. */
export function testsOnGitHub(workspace) {
  const text = commandsOnGitHub(workspace), all = workspace.files(), tests = all.filter(path => TEST.test(path));
  const patterns = text.split(/[\s'"`()]+/).filter(word => word.includes('*') && word.includes('.test.'));
  const run = new Set(tests.filter(path => text.includes(path) || patterns.some(pattern => fits(path, pattern))));
  // One test file can bring in others. A set also gives what is added to it on the way.
  for (const path of run) {
    for (const [, name] of (workspace.contents(path) ?? '').matchAll(/['"`](\.{1,2}\/[^'"`\n]+)['"`]/g)) {
      const file = posix.join(posix.dirname(path), name);
      for (const brought of [file, `${file}.ts`, `${file}.tsx`]) if (tests.includes(brought)) run.add(brought);
    }
  }
  if (run.size === 0) return run;
  const packages = all.filter(path => path.endsWith('/package.json')).map(path => path.slice(0, -'package.json'.length));
  for (const path of tests) if (packages.some(folder => path.startsWith(folder))) run.add(path);
  return run;
}

/** Of these tests, the one that speaks most of what the new test imports, or null when none does. */
export function homeFor(workspace, path, candidates) {
  const names = [...(workspace.contents(path) ?? '').matchAll(/\{([^{}]*)\}\s*(?:from|=\s*await\s+import\()\s*['"]\./g)]
    .flatMap(([, list]) => list.split(',')).map(name => name.trim().split(/\s/)[0]).filter(Boolean);
  const shared = candidate => {
    const words = new Set((workspace.contents(candidate) ?? '').split(/[^\w$]+/));
    return names.filter(name => words.has(name)).length;
  };
  const [best] = candidates.map(candidate => ({candidate, count: shared(candidate)})).sort((a, b) => b.count - a.count);
  return best?.count > 0 ? best.candidate : null;
}
