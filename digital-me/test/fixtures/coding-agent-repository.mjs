import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';

/** A throwaway git repository with the given files in its first commit. */
export function makeRepository(t, files) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'coding-agent-repository-')));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), {recursive: true});
    writeFileSync(join(root, path), contents);
  }
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.autocrlf=false', ...args], {stdio: 'pipe', env: {PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1'}});
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  return root;
}

/** A search path that begins with another program called git, and a way to see whether that one ran. */
export function withOtherGit(t) {
  const folder = mkdtempSync(join(tmpdir(), 'coding-agent-other-git-')), mark = join(folder, 'ran');
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  writeFileSync(join(folder, 'git'), `#!/bin/sh\necho ran > '${mark}'\nexec /usr/bin/git "$@"\n`, {mode: 0o755});
  return {path: `${folder}:${process.env.PATH}`, ran: () => existsSync(mark)};
}
