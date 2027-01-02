import {posix} from 'node:path';

// Which tests GitHub runs. In this repository a workflow names most of its test files one by one, so
// a test in a new file passes here and is never run again. Only the owner can add a name to a
// workflow, but the agent can put its test into a file that is already named.
// The agent acts on what this says, so in doubt a file counts as run.
export const TEST = /\.test\.(?:[cm]?[jt]sx?)$/;
const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
/** What starts a workflow, such as a change of a test file. That runs nothing yet. */
const TRIGGERS = /^(?:on|'on'|"on"):.*\r?\n(?:(?:[ \t#-].*)?\r?\n)*/m;
const MANAGERS = ['npm', 'pnpm', 'yarn', 'bun', 'run'];
const SEARCHING = ['vitest', 'jest', 'mocha', 'ava'];

/** One word of a command without the signs of the shell around it. The brackets of a pattern stay. */
function bare(word) {
  const inner = word.replace(/^[$(]+/, '');
  return (inner.includes('(') ? inner : inner.replace(/\)+$/, '')).replace(/^(?:\.{1,2}\/)+/, '');
}
/** Each command of a text as its words. */
const commandsIn = text => text.replace(/\\\r?\n/g, ' ').split(/\n|;|&&|\|\||\s\|\s/).map(line => line.split(/[\s'"`]+/).map(bare).filter(Boolean));

/** The package scripts that a command starts. Every word counts that is the name of one, because pnpm and yarn need no "run" in front. */
function scriptsOf(words, scripts) {
  if (!words.some(word => MANAGERS.includes(word))) return [];
  return words.map(word => word === 't' ? 'test' : word).filter(word => Object.hasOwn(scripts, word));
}
/** True for a runner that looks for the test files itself: Bun's own, Node's when no file follows, and the common packages. */
function runsAll(words) {
  const node = words.indexOf('--test'), bun = words.indexOf('bun');
  return words.some(word => SEARCHING.includes(posix.basename(word))) || (node >= 0 && !words.slice(node + 1).some(word => /[/.]/.test(word))) ||
    (bun >= 0 && words.slice(bun + 1).find(word => !word.startsWith('-')) === 'test');
}

/** The commands of the workflows, with those of every package script that they start. */
function commandsOnGitHub(workspace) {
  let scripts = {};
  try { scripts = JSON.parse(workspace.contents('package.json') ?? '{}').scripts ?? {}; } catch { /* then only what the workflows say counts */ }
  const commands = workspace.files().filter(path => WORKFLOW.test(path)).flatMap(path => commandsIn((workspace.contents(path) ?? '').replace(TRIGGERS, '')));
  const started = new Set();
  // The list grows while it is read: a script can start others.
  for (const words of commands) {
    for (const name of scriptsOf(words, scripts).filter(entry => !started.has(entry))) {
      started.add(name);
      commands.push(...commandsIn(String(scripts[name])));
    }
  }
  return commands;
}

/** True when a word of a command names this file, by itself or with a pattern. The command may run in a folder further down. */
const names = (word, path) => word.includes(path) || path.endsWith(`/${word}`) ||
  (/[*?[{]/.test(word) && [word, `**/${word}`].some(pattern => posix.matchesGlob(path, pattern)));

const withoutEnding = path => path.replace(/\.[cm]?[jt]sx?$/, '');
/** The tests that a test file brings in. An import may leave the ending out, or say .js for a .ts file. */
function broughtIn(workspace, path, tests) {
  const files = [...(workspace.contents(path) ?? '').matchAll(/['"`](\.{1,2}\/[^'"`\n]+)['"`]/g)]
    .map(([, name]) => withoutEnding(posix.join(posix.dirname(path), name)));
  return tests.filter(test => files.includes(withoutEnding(test)));
}

/** The test files that a workflow runs. A package in a folder of its own has scripts of its own, so its tests count as run. */
export function testsOnGitHub(workspace) {
  const commands = commandsOnGitHub(workspace), all = workspace.files(), tests = all.filter(path => TEST.test(path));
  if (commands.some(runsAll)) return new Set(tests);
  const words = [...new Set(commands.flat())].filter(word => word.includes('test'));
  const run = new Set(tests.filter(path => words.some(word => names(word, path))));
  // A set also gives what is added to it on the way.
  for (const path of run) for (const brought of broughtIn(workspace, path, tests)) run.add(brought);
  if (run.size === 0) return run;
  const packages = all.filter(path => path.endsWith('/package.json')).map(path => path.slice(0, -'package.json'.length));
  for (const path of tests) if (packages.some(folder => path.startsWith(folder))) run.add(path);
  return run;
}

/** The name that one entry of an import takes: pageCount in "pageCount as count", "pageCount: count" and "type pageCount". */
function importedName(entry) {
  const [first, second] = entry.trim().split(/[\s:]+/);
  return first === 'type' && second && second !== 'as' ? second : first;
}
/** Of these tests, the one that speaks most of what the new test imports, or null when none does. */
export function homeFor(workspace, path, candidates) {
  const imported = [...(workspace.contents(path) ?? '').matchAll(/\{([^{}]*)\}\s*(?:from|=\s*await\s+import\()\s*['"]\./g)]
    .flatMap(([, list]) => list.split(',')).map(importedName).filter(Boolean);
  const shared = candidate => {
    const words = new Set((workspace.contents(candidate) ?? '').split(/[^\w$]+/));
    return imported.filter(name => words.has(name)).length;
  };
  const [best] = candidates.map(candidate => ({candidate, count: shared(candidate)})).sort((a, b) => b.count - a.count);
  return best?.count > 0 ? best.candidate : null;
}
