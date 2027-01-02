import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {containsCredential, isReadable, isWritable, workspacePath} from './policy.mjs';

// The files a coding job works on: one clean git checkout, changed only through the methods
// below. Every method answers {ok, text}: `text` is what the model reads, so a mistake comes
// back as help instead of an exception.
const READ_LINES = 160, READ_BYTES = 10_000, SEARCH_LINES = 25, LINE_WIDTH = 200, LIST_ENTRIES = 60;
const MAX_FILE_BYTES = 2_000_000, MAX_WRITE_BYTES = 60_000;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const good = text => ({ok: true, text});
const bad = text => ({ok: false, text});
const short = line => line.length > LINE_WIDTH ? `${line.slice(0, LINE_WIDTH)}…` : line;
const numbered = (lines, first) => lines.map((line, index) => `${first + index}| ${line}`).join('\n');

const unix = text => text.replace(/\r\n/g, '\n');
const NUMBERED = /^ *\d+\| ?/, CODE = /\.(?:[cm]?[jt]sx?|css)$/;

// Nothing in the checkout or on the machine may make git run another program.
const GIT_ENV = {PATH: '/usr/bin:/bin', LC_ALL: 'C', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0'};
const GIT_SAFE = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', '-c', 'core.autocrlf=false', '-c', 'safe.directory=*'];

export function openWorkspace(directory) {
  const root = realpathSync(directory);
  function git(args, {env = {}, allow = [0]} = {}) {
    const run = spawnSync('/usr/bin/git', ['-C', root, ...GIT_SAFE, ...args], {
      env: {...GIT_ENV, ...env}, maxBuffer: 64 * 1024 * 1024, timeout: 30_000,
    });
    if (run.error || !allow.includes(run.status)) throw Error(`git ${args[0]} failed: ${String(run.stderr ?? run.error).trim().slice(0, 300)}`);
    return {status: run.status, out: run.stdout};
  }
  const list = args => git(args).out.toString('utf8').split('\0').filter(Boolean);

  if (realpathSync(git(['rev-parse', '--show-toplevel']).out.toString('utf8').trim()) !== root) throw Error('The coding agent needs the top folder of a git checkout.');
  const base = git(['rev-parse', '--verify', 'HEAD^{commit}']).out.toString('utf8').trim();
  if (git(['status', '--porcelain', '-z']).out.length > 0) throw Error('The coding agent needs a clean checkout to start from.');

  // Absolute places inside the git folder, which a second worktree shares with the first.
  const place = name => git(['rev-parse', '--path-format=absolute', '--git-path', name]).out.toString('utf8').trim();

  const files = () => list(['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--deduplicate'])
    .filter(path => isReadable(path) && existsSync(join(root, path))).sort();
  const original = path => git(['cat-file', 'blob', `${base}:${path}`], {allow: [0, 128]});

  /** The regular file behind a path, reached without following any link, or null. */
  function regular(path) {
    const full = join(root, path);
    try {
      const entry = lstatSync(full);
      return entry.isFile() && realpathSync(full) === full ? {full, entry} : null;
    } catch { return null; }
  }
  function contents(path) {
    const file = regular(path);
    if (!file || file.entry.size > MAX_FILE_BYTES) return null;
    const handle = openSync(file.full, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const bytes = readFileSync(handle);
      return bytes.includes(0) ? null : bytes.toString('utf8');
    } finally { closeSync(handle); }
  }
  /** True when no existing folder on the way to a path is a link. */
  function direct(path) {
    for (let folder = dirname(path); ; folder = dirname(folder)) {
      const full = join(root, folder);
      if (existsSync(full)) return realpathSync(full) === full;
      if (folder === '.') return true;
    }
  }
  function store(path, text, mode) {
    if (!direct(path)) return false;
    mkdirSync(dirname(join(root, path)), {recursive: true});
    const full = join(root, path), draft = `${full}.coding-agent-draft`;
    const handle = openSync(draft, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode ?? 0o644);
    try { writeSync(handle, text); } finally { closeSync(handle); }
    renameSync(draft, full);
    return true;
  }
  /** Deletes a file, and the folders that it leaves empty, which git does not know either. */
  function erase(path) {
    unlinkSync(join(root, path));
    for (let folder = dirname(path); folder !== '.'; folder = dirname(folder)) {
      try { rmdirSync(join(root, folder)); } catch { return; }
    }
  }
  function suggestion(path) {
    const stem = name => basename(name).toLowerCase().split('.')[0];
    const wanted = stem(path);
    const near = files().filter(file => wanted.length > 2 && (stem(file).startsWith(wanted) || wanted.startsWith(stem(file)) && stem(file).length > 2));
    near.sort((left, right) => Math.abs(stem(left).length - wanted.length) - Math.abs(stem(right).length - wanted.length));
    return near.length ? ` Did you mean ${near.slice(0, 3).join(' or ')}?` : ' Use list_files or search to find it.';
  }
  function load(path) {
    const clean = workspacePath(path);
    if (!clean || !isReadable(clean)) return {error: bad(`${JSON.stringify(path)} can't be opened. Use a path inside the repository, such as src/lib/example.ts.`)};
    const text = contents(clean);
    if (text === null) return {error: bad(`There is no readable text file at ${clean}.${suggestion(clean)}`)};
    if (containsCredential(text)) return {error: bad(`${clean} holds something that looks like a credential, so it stays closed.`)};
    return {path: clean, text};
  }
  /** A clean folder path, '' for the top folder, or null. */
  const folderOf = path => ['', '.', './'].includes(path) ? '' : workspacePath(path.endsWith('/') ? path.slice(0, -1) : path);
  const closed = path => bad(path.includes('%') ? `${path} can't be changed here, because its name holds a percent sign.` : `${path} is for the owner to change, not for the coding agent. Solve the job without it, or say in finish what the owner has to change there.`);

  /** A file to change, with plain line ends, or the reason why not. */
  function open(path) {
    const file = load(path);
    if (file.error) return file;
    return isWritable(file.path) ? {...file, text: unix(file.text), crlf: file.text.includes('\r\n')} : {error: closed(file.path)};
  }
  function save(file, changed, line, added, gone = '') {
    const next = file.text.endsWith('\n\n') || !changed.endsWith('\n\n') ? changed : `${withoutEnd(changed, '\n')}\n`;
    if (Buffer.byteLength(next) > MAX_FILE_BYTES) return bad('The file would become too large.');
    if (containsCredential(added)) return bad('new_text looks like it holds a credential. Read secrets from the environment instead.');
    if (!store(file.path, file.crlf ? next.replace(/\n/g, '\r\n') : next, regular(file.path).entry.mode & 0o777)) return bad(`${file.path} can't be written.`);
    const first = Math.max(1, line - 2), lines = next.split('\n'), last = Math.min(lines.length, line + added.split('\n').length + 1, first + 40);
    const taken = gone && ` These lines are gone:\n${gone.split('\n').slice(0, 20).map(short).join('\n')}\n`;
    return good(`Changed ${file.path}.${taken || ' '}It now reads:\n${numbered(lines.slice(first - 1, last).map(short), first)}`);
  }
  /** Puts text in the place of the lines start to end, or in front of start when end is smaller. */
  function splice(file, start, end, added) {
    const lines = linesOf(file.text);
    if (start < 1 || end > lines.length || start > lines.length + 1) return bad(`There is no such line. ${file.path} has ${lines.length} lines.`);
    const removed = lines.slice(start - 1, end).join('\n');
    const before = lines.slice(0, start - 1).map(line => `${line}\n`).join('');
    const indent = end < start ? indentBetween(lines, start - 1) : indentOf(removed);
    const plain = tidy(withoutNumbers(`${unix(added)}\n`), file, before).replace(/\n{1,2}$/, '');
    const text = isInText(file.text, before) ? plain : withIndent(withLevelRest(plain, file.path), indent, file.path);
    lines.splice(start - 1, Math.max(0, end - start + 1), ...(added === '' ? [] : text.split('\n')));
    const next = `${lines.join('\n')}\n`;
    return next === file.text ? bad('The new lines are the same as the old ones, so nothing would change.') : save(file, next, start, text, removed);
  }

  return {
    root, base, files, contents, gitPlaces: {objects: place('objects'), index: place('index'), shallow: place('shallow')},

    /** Puts a candidate that was made elsewhere into this clean checkout, whole or not at all. Its bytes are only data here. */
    apply(candidate) {
      if (candidate.base !== base) throw Error(`The change is for commit ${candidate.base}, but this checkout is at ${base}.`);
      if (this.changes().files.length > 0) throw Error('The change needs a clean checkout.');
      for (const {path, before, contents: given} of candidate.files) {
        if (workspacePath(path) !== path || !isWritable(path)) throw Error(`${JSON.stringify(path)} is for the owner to change.`);
        const now = this.baseContents(path);
        if ((now && sha256(now)) !== before) throw Error(`${path} is not the file that the change was made from.`);
        if (given === null ? !regular(path) : !direct(path)) throw Error(`${path} can't be written.`);
      }
      // First what goes, because a new file can stand where a folder was.
      for (const {path, contents: given} of candidate.files) if (given === null) erase(path);
      for (const {path, contents: given} of candidate.files) {
        if (given !== null) store(path, Buffer.from(given, 'base64'), (regular(path)?.entry.mode & 0o777) || undefined);
      }
    },

    /** Goes back to a candidate that was made here earlier. */
    restore(candidate) {
      const {files: changed} = this.changes();
      for (const {path} of [...changed.filter(({kind}) => kind === 'added'), ...changed.filter(({kind}) => kind !== 'added')]) this.revert({path});
      this.apply(candidate);
    },

    list({path = '', name} = {}) {
      const folder = folderOf(path);
      if (folder === null) return bad('Give a folder inside the repository, such as src/lib.');
      const inside = files().filter(file => folder === '' || file.startsWith(`${folder}/`));
      if (inside.length === 0) return bad(`There is no folder ${folder}.${suggestion(folder)}`);
      const entries = name ? inside.filter(file => basename(file).toLowerCase().includes(name.toLowerCase())) : entriesOf(folder, inside);
      if (entries.length === 0) return good(`No file name in ${folder || 'the repository'} contains "${name}".`);
      const more = entries.length > LIST_ENTRIES ? `\n(${entries.length} entries, the first ${LIST_ENTRIES} are shown. Give a folder or a name.)` : '';
      return good(entries.slice(0, LIST_ENTRIES).join('\n') + more);
    },

    search({text, path, regex = false}) {
      const folder = folderOf(path ?? '');
      if (folder === null) return bad('Give a folder or file inside the repository.');
      let found = '';
      try {
        found = git(['--literal-pathspecs', 'grep', '--untracked', '-n', '-I', '-z', '--no-color', regex ? '-E' : '-F', '-e', text, '--', folder || '.'], {allow: [0, 1]}).out.toString('utf8');
      } catch { return bad('That search pattern is not valid. Search for plain text, or fix the regular expression.'); }
      const lines = found.split('\n').filter(Boolean).map(line => line.split('\0')).filter(([file]) => isReadable(file));
      if (lines.length === 0) return good(`No match for ${JSON.stringify(text)}${folder ? ` in ${folder}` : ''}.`);
      const shown = lines.slice(0, SEARCH_LINES).map(([file, number, ...rest]) => {
        const line = rest.join(' ').trim();
        return `${file}:${number}: ${containsCredential(line) ? '(left out: looks like a credential)' : short(line)}`;
      });
      const more = lines.length > SEARCH_LINES ? `\n(${lines.length} matches, the first ${SEARCH_LINES} are shown. Search in one folder or for a longer text.)` : '';
      return good(shown.join('\n') + more);
    },

    read({path, start = 1, end}) {
      const file = load(path);
      if (file.error) return file.error;
      const lines = file.text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
      const first = Math.min(Math.max(1, start), lines.length);
      let last = Math.min(lines.length, Math.max(first, end ?? first + READ_LINES - 1), first + READ_LINES - 1);
      // A few lines are shown whole, because a model can't change what it can't see.
      const shown = last - first < 5 ? line => line : short;
      let body = numbered(lines.slice(first - 1, last).map(shown), first);
      while (Buffer.byteLength(body) > READ_BYTES && last > first) {
        last = first + Math.floor((last - first) / 2);
        body = numbered(lines.slice(first - 1, last).map(shown), first);
      }
      const more = /…$/m.test(body) ? '(A line that ends in … goes on. Read up to 5 lines to see all of it.)\n' : '';
      return good(`${file.path}, lines ${first} to ${last} of ${lines.length}\n${body}\n${more}`);
    },

    edit({path, old_text: before, new_text: after}) {
      const file = open(path);
      if (file.error) return file.error;
      const {text} = file, {wanted, given} = fitToFile(text, unix(before), unix(after));
      if (!wanted.trim()) return bad('old_text must hold the text to replace. To add lines, use insert_lines.');
      const places = placesOf(text, wanted), lineAt = at => text.slice(0, at).split('\n').length;
      const ahead = text.slice(0, places[0] ?? 0), plain = tidy(given, file, ahead);
      const replacement = isInText(text, ahead) ? plain : withLevelRest(plain, file.path, ahead.slice(ahead.lastIndexOf('\n') + 1));
      if (wanted === replacement) return bad('old_text and new_text are the same, so nothing would change.');
      if (places.length > 1) {
        const where = places.map(lineAt);
        return bad(`old_text is in ${places.length} places, at lines ${where.slice(0, -1).join(', ')} and ${where.at(-1)}. Add the lines around the one you mean, or use replace_lines.`);
      }
      if (places.length === 0) return bad(`old_text is not in ${file.path}.${closest(text, wanted)}\nYou can also use replace_lines.`);
      return save(file, text.slice(0, places[0]) + replacement + text.slice(places[0] + wanted.length), lineAt(places[0]), replacement);
    },

    insert({path, after, new_text: added}) {
      const file = open(path);
      if (file.error) return file.error;
      return splice(file, after + 1, after, added);
    },

    replace({path, start, end, new_text: added}) {
      const file = open(path);
      if (file.error) return file.error;
      if (end < start || end < 1) return bad(`Give the first and the last line to replace. ${file.path} has ${linesOf(file.text).length} lines.`);
      return splice(file, start, end, added);
    },

    write({path, content}) {
      const clean = workspacePath(path);
      if (!clean) return bad('Give a path inside the repository, such as src/lib/example.ts.');
      if (!isWritable(clean)) return closed(clean);
      if (!direct(clean) || existsSync(join(root, clean)) && !regular(clean)) return bad(`${clean} can't be written.`);
      if (original(clean).status === 0) return bad(`${clean} already exists. Change it with edit_file, one piece at a time.`);
      if (git(['check-ignore', '-q', '--', clean], {allow: [0, 1]}).status === 0) return bad(`${clean} is ignored by git, so it would not be part of the change. Choose another place.`);
      if (Buffer.byteLength(content) > MAX_WRITE_BYTES || content.includes('\0')) return bad('Write text of at most 60 kB, or split it into several files.');
      if (containsCredential(content)) return bad('The content looks like it holds a credential. Read secrets from the environment instead.');
      const text = content === '' ? '' : `${withoutEnd(withoutSpacesAtEnd(`${unix(content)}\n`, clean), '\n')}\n`;
      if (!store(clean, text)) return bad(`${clean} can't be written.`);
      return good(`Wrote ${clean}, ${linesOf(text).length} lines.`);
    },

    remove({path}) {
      const clean = workspacePath(path);
      if (!clean || !isReadable(clean) || !regular(clean)) return bad(`There is no file ${JSON.stringify(path)}.`);
      if (!isWritable(clean)) return closed(clean);
      erase(clean);
      return good(`Deleted ${clean}.`);
    },

    revert({path}) {
      const clean = workspacePath(path);
      if (!clean || !isWritable(clean)) return bad('Give a path that this job changed.');
      const first = original(clean);
      if (first.status === 0) {
        const mode = git(['--literal-pathspecs', 'ls-tree', base, '--', clean]).out.toString('utf8').startsWith('100755') ? 0o755 : 0o644;
        return store(clean, first.out, mode) ? good(`${clean} is back to how it was at the start.`) : bad(`${clean} can't be written.`);
      }
      if (!regular(clean)) return bad(`${clean} was not changed.`);
      erase(clean);
      return good(`Removed the new file ${clean}.`);
    },

    /** Keeps a file as it is now, and returns what puts it back, or null where there is no file. */
    remember(path) {
      const file = regular(path), bytes = file && readFileSync(file.full);
      return bytes && (() => store(path, bytes, file.entry.mode & 0o777));
    },

    /** What differs from the base commit, read from git with an index of its own. */
    changes() {
      const own = mkdtempSync(join(tmpdir(), 'coding-agent-index-'));
      const env = {GIT_INDEX_FILE: join(own, 'index')};
      try {
        git(['read-tree', base], {env});
        git(['add', '-A'], {env});
        const compare = ['diff', '--cached', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color'];
        const kinds = {A: 'added', D: 'deleted', M: 'changed', T: 'changed'};
        const raw = git([...compare, '--raw', '--no-abbrev', '-z', base], {env}).out.toString('utf8').split('\0');
        const changed = new Map();
        for (let at = 0; at + 1 < raw.length; at += 2) {
          const [, mode, , blob, status] = raw[at].split(' ');
          changed.set(raw[at + 1], {path: raw[at + 1], kind: kinds[status] ?? 'changed', blob, symlink: raw[at].startsWith(':120000') || mode === '120000'});
        }
        for (const line of git([...compare, '--numstat', '-z', base], {env}).out.toString('utf8').split('\0').filter(Boolean)) {
          const [additions, deletions, path] = line.split('\t');
          Object.assign(changed.get(path), additions === '-' ? {binary: true, additions: 0, deletions: 0} : {binary: false, additions: Number(additions), deletions: Number(deletions)});
        }
        const problems = git([...compare, '--check', base], {env, allow: [0, 2]}).out.toString('utf8').trim();
        return {files: [...changed.values()], diff: git([...compare, base], {env}).out.toString('utf8'), whitespace: problems};
      } finally { rmSync(own, {recursive: true, force: true}); }
    },

    /** The bytes of a file at the base commit, or null where it did not exist. */
    baseContents(path) {
      const first = original(path);
      return first.status === 0 ? first.out : null;
    },

    /** Everything a publisher needs to make the same change on the same base, and nothing else. */
    candidate() {
      const change = this.changes();
      const contentsOf = change.files.map(({path, kind, blob}) => {
        const before = this.baseContents(path), now = kind === 'deleted' ? null : readFileSync(join(root, path));
        // The checks and the reviewer saw what git made of the file. A git setting can make that differ from the file itself.
        if (now && git(['hash-object', '--no-filters', '--', path]).out.toString('utf8').trim() !== blob) throw Error(`${path} can't go out: git shows other bytes than the file holds.`);
        return {path, before: before && sha256(before), after: now && sha256(now), contents: now?.toString('base64') ?? null};
      });
      return {schema: 'glorifier.coding-candidate/v1', base, files: contentsOf, sha256: sha256(JSON.stringify([base, contentsOf.map(({path, before, after}) => [path, before, after])]))};
    },
  };
}

/** The files of a folder and its subfolders with the number of files in each. */
function entriesOf(folder, inside) {
  const counts = new Map();
  for (const file of inside) {
    const rest = folder === '' ? file : file.slice(folder.length + 1), at = rest.indexOf('/');
    const entry = at === -1 ? file : `${folder && `${folder}/`}${rest.slice(0, at)}/`;
    counts.set(entry, (counts.get(entry) ?? 0) + 1);
  }
  return [...counts].map(([entry, count]) => entry.endsWith('/') ? `${entry} (${count} files)` : entry);
}

const linesOf = text => text.replace(/\n$/, '').split('\n');
const withoutNumbers = text => linesOf(text).every(line => NUMBERED.test(line)) ? text.split('\n').map(line => line.replace(NUMBERED, '')).join('\n') : text;
/** A model at times writes new text as a patch: a plus in front of added lines, a space in front of the others. */
function withoutPatchMarks(text, file) {
  const known = new Set(file.split('\n').filter(line => !line.startsWith('+'))), lines = text.split('\n');
  const marked = line => line.startsWith('+') || /^[- ]/.test(line) && known.has(line.slice(1));
  const fresh = lines.filter(line => line && !known.has(line));
  // The first line often goes without its mark, because it stands right after the quote.
  if (!fresh.some(line => line.startsWith('+')) || !fresh.every((line, at) => at === 0 || marked(line))) return text;
  return lines.filter(line => known.has(line) || !(line.startsWith('-') && marked(line))).map(line => known.has(line) || !marked(line) ? line : line.slice(1)).join('\n');
}
/** True where a text stops inside a template literal or a fenced block of a document: there every space counts. A backtick in a remark opens nothing. */
const opensText = text => (text.replace(/(?:^[ \t]*(?:\/?\*|#)|(?:^|[ \t])\/\/).*/gm, '').match(/(?<!\\)`/g)?.length ?? 0) % 2 === 1;
/** A file with an odd number of them doesn't show where its texts begin, so no place in it counts as code. */
const isInText = (file, before) => opensText(before) || opensText(file);
const isOdd = line => (line.length - line.trimStart().length) % 2 === 1;
const indented = text => text.split('\n').filter(line => line.trim() && !line.trimStart().startsWith('*'));
/** Where a whole file is indented by even steps, a new line with one space too many loses it. */
function withUsualIndent(text, file, before) {
  if (opensText(file) || indented(file).some(isOdd)) return text;
  // The first new line can go on in the middle of an old one.
  let fixed = opensText(before) || before !== '' && !before.endsWith('\n'), literal = opensText(before);
  return text.split('\n').map(line => {
    const keep = fixed || !isOdd(line) || line.trimStart().startsWith('*');
    if (opensText(line)) literal = !literal;
    fixed = literal;
    return keep ? line : line.slice(1);
  }).join('\n');
}
const indentOf = text => /^\s*/.exec(text.split('\n').find(line => line.trim()) ?? '')[0];
/** The indentation that new lines need at a place: that of the line before it, or of the one after it when that is smaller and does not just close a block. */
function indentBetween(lines, at) {
  const before = lines.slice(0, at).findLast(line => line.trim()) ?? '', after = lines.slice(at).find(line => line.trim()) ?? '';
  return /^\s*(?:[)\]}]|<\/)/.test(after) || indentOf(before).length < indentOf(after).length ? indentOf(before) : indentOf(after);
}
/** New code that starts at the edge of the file moves to the place around it: as a whole, or its first line when only that had lost its spaces. */
function withIndent(text, indent, path) {
  if (!indent || /^\s/.test(text) || !CODE.test(path)) return text;
  const [first, ...rest] = text.split('\n'), placed = rest.at(-1)?.startsWith(indent);
  return [indent + first, ...rest.map(line => placed || !line ? line : indent + line)].join('\n');
}
const widthOf = line => line.length - line.trimStart().length;
/** After a finished statement the next line stands no deeper, unless they belong to a case. So lines that do move back together. `head` is what stands in front of the text on its first line. */
function withLevelRest(text, path, head = '') {
  const [first, ...rest] = text.split('\n'), filled = rest.filter(line => line.trim());
  const extra = Math.min(...filled.map(widthOf)) - widthOf(head + first);
  if (!CODE.test(path) || !/[;}]\s*$/.test(first) || /^\s*(?:case\b|default:)/.test(head + first) || !filled.length || extra <= 0 || goesOnInText([first, ...rest])) return text;
  return [first, ...rest.map(line => line.slice(Math.min(extra, widthOf(line))))].join('\n');
}
/** True when a template literal of these lines goes on in the next one. */
function goesOnInText(lines) {
  let inside = false;
  return lines.some(line => (inside = inside !== opensText(line)));
}
/** A text without these signs at its end. A regular expression for this takes minutes on a long run of them. */
function withoutEnd(text, signs) {
  let end = text.length;
  while (end > 0 && signs.includes(text[end - 1])) end -= 1;
  return text.slice(0, end);
}
/** Every line but the last, which may go on, loses its spaces at the end. */
const withoutSpacesAtEnd = (text, path) => /\.mdx?$/.test(path) ? text : text.split('\n').map((line, at, lines) => at === lines.length - 1 ? line : withoutEnd(line, ' \t')).join('\n');
/** `before` is the text of the file in front of the new text. */
const tidy = (added, {path, text}, before) => withoutSpacesAtEnd(withUsualIndent(withoutPatchMarks(added, text), text, before), path);
/** Copied line numbers and lost or added spaces at line ends are the other usual slips of a model. */
function fitToFile(text, before, after) {
  if (text.includes(before)) return {wanted: before, given: after};
  const plain = withoutNumbers(before), loose = value => value.split('\n').map(line => line.trimEnd()).join('\n');
  return {
    wanted: !text.includes(plain) && loose(text) === text ? loose(plain) : plain,
    given: plain === before ? after : withoutNumbers(after),
  };
}
function placesOf(text, wanted) {
  const places = [];
  for (let at = text.indexOf(wanted); at !== -1 && places.length < 50; at = text.indexOf(wanted, at + 1)) places.push(at);
  return places;
}

/** The part of a file that looks most like the text a model asked for. */
function closest(text, wanted) {
  const words = value => new Set(value.toLowerCase().match(/[a-z_$][\w$]*/g) ?? []);
  const lines = text.split('\n'), size = Math.min(wanted.split('\n').length, 12), target = words(wanted);
  let best = -1, score = 0;
  for (let at = 0; at + size <= lines.length && lines.length < 20_000; at++) {
    const here = words(lines.slice(at, at + size).join('\n'));
    const shared = [...target].filter(word => here.has(word)).length / Math.max(1, target.size + here.size);
    if (shared > score) { score = shared; best = at; }
  }
  if (best === -1 || score < 0.25) return ' Read the file again and copy the text exactly.';
  return ` Copy it exactly. The closest text in the file is:\n${lines.slice(best, best + size).join('\n')}`;
}
