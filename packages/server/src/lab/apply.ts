/**
 * Accepting a suggestion puts it into the project, as far as it can go:
 *
 *   1. Update the files: write the edits into the project folder (where main is checked out, if it is).
 *   2. Commit to main: when that folder is on main (or master), including one with no commits yet, commit
 *      just the edited files as "agent book: <title>". Skipped, with the reason, when it's on another
 *      branch, isn't a repository, or an edited file already had uncommitted changes (they'd be swept in).
 *   3. Push: only when the remote's main is exactly one commit behind, the new one, so nothing else of
 *      yours goes out with it and nothing is forced. No remote, no push.
 *
 * Each step that doesn't happen says why; a failed step stops the ones after it.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, normalize, resolve, sep } from 'node:path';
import { editText, repoRoot } from './git.js';
import type { Edit, Suggestion } from './state.js';
import type { Source } from './workspace.js';

export interface Applied {
  /** The folder the files were written in. */
  dir: string;
  files: string[];
  at: string;
  /** Set when committed. */
  commit?: string;
  branch?: string;
  /** The remote it was pushed to, when it was. */
  pushed?: string;
  /** What happened at each step after the files were written, in order. */
  notes: string[];
}

const MAIN = ['main', 'master'];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).trim();
}
const tryGit = (cwd: string, args: string[]) => {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
};
const why = (e: unknown) => String((e as any)?.stderr || (e as Error)?.message || e).trim().split('\n').slice(0, 3).join(' ');

/** The folder a session's project is in. */
export function projectDir(source: Source | undefined): string {
  if (source?.kind === 'git') return source.repo;
  if (source?.kind === 'folder') return source.path;
  throw new Error("This session has no project folder to apply the edits to.");
}

/** Where main (or master) is checked out, if anywhere, so the edits land where they can be committed. */
function mainCheckout(repo: string): { dir: string; branch: string } | null {
  let path: string | null = null;
  for (const line of (tryGit(repo, ['worktree', 'list', '--porcelain']) ?? '').split('\n')) {
    if (line.startsWith('worktree ')) path = line.slice(9);
    const b = line.startsWith('branch refs/heads/') ? line.slice(18) : null;
    if (path && b && MAIN.includes(b)) return { dir: path, branch: b };
  }
  return null;
}

function cleanPath(file: string): string {
  const p = normalize(file).split(sep).join('/');
  if (!p || p === '..' || p.startsWith('../') || p.startsWith('/') || p.split('/')[0] === '.git') throw new Error(`${file}: outside the project`);
  return p;
}

export function applySuggestion(folder: string, sug: Pick<Suggestion, 'title' | 'description' | 'edits'>): Applied {
  const repo = repoRoot(folder);
  const main = repo ? mainCheckout(repo) : null;
  const dir = main?.dir ?? repo ?? folder;
  if (!existsSync(dir)) throw new Error(`${dir} doesn't exist.`);

  // 1. Files. Work out every new content first, so a bad edit changes nothing.
  const next = new Map<string, string>();
  for (const e of sug.edits as Edit[]) {
    const path = cleanPath(e.file);
    const abs = resolve(dir, path);
    const cur = next.get(path) ?? (existsSync(abs) ? readFileSync(abs, 'utf8') : null);
    next.set(path, editText(cur, { ...e, file: path }));
  }
  const files = [...next.keys()];
  // Tracked files with uncommitted changes, before we touch them: committing would take those changes too.
  const dirty = repo ? (tryGit(dir, ['diff', '--name-only', 'HEAD', '--', ...files]) ?? '') : '';
  for (const [path, text] of next) {
    const abs = resolve(dir, path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }
  const out: Applied = { dir, files, at: new Date().toISOString(), notes: [] };
  const note = (s: string) => out.notes.push(s);

  // 2. Commit.
  if (!repo) return note('Not committed: the project isn\'t a git repository.'), out;
  const current = tryGit(dir, ['symbolic-ref', '--short', 'HEAD']);
  if (!current || !MAIN.includes(current)) return note(`Not committed: ${dir} is on ${current ?? 'a detached HEAD'}, not main.`), out;
  if (dirty) return note(`Not committed: ${dirty.split('\n').join(', ')} already had uncommitted changes.`), out;
  try {
    git(dir, ['add', '--', ...files]);
    const message = `agent book: ${sug.title}\n\n${sug.description}`.trim();
    git(dir, ['commit', '--quiet', '-m', message, '--', ...files]);
  } catch (e) {
    return note(`Not committed: ${why(e)}`), out;
  }
  out.commit = git(dir, ['rev-parse', 'HEAD']);
  out.branch = current;

  // 3. Push: the branch's upstream remote, else origin, else the only remote.
  const remotes = (tryGit(dir, ['remote']) ?? '').split('\n').filter(Boolean);
  const remote = tryGit(dir, ['config', `branch.${current}.remote`]) ?? (remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : null);
  if (!remote) return note(remotes.length ? `Not pushed: no upstream set and several remotes (${remotes.join(', ')}).` : 'Not pushed: no remote.'), out;
  try {
    git(dir, ['fetch', '--quiet', remote]);
  } catch (e) {
    return note(`Not pushed: couldn't fetch ${remote}: ${why(e)}`), out;
  }
  const remoteMain = tryGit(dir, ['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${current}`]);
  const parent = tryGit(dir, ['rev-parse', '--verify', '--quiet', `${out.commit}^`]);
  // Exactly one ahead: the remote is at our commit's parent (or, for a first commit, has no such branch).
  const onlyThis = remoteMain ? remoteMain === parent : !parent;
  if (!onlyThis) {
    // [only on the remote, only here]
    const [theirs, ours] = remoteMain ? git(dir, ['rev-list', '--left-right', '--count', `${remoteMain}...${out.commit}`]).split(/\s+/) : [];
    return (
      note(
        remoteMain
          ? `Not pushed: ${current} is ${ours} commits ahead of ${remote}/${current}${theirs !== '0' ? ` and ${theirs} behind` : ''}, not just this one.`
          : `Not pushed: ${remote} has no ${current} yet and ${current} has other commits.`,
      ),
      out
    );
  }
  try {
    git(dir, ['push', '--quiet', remote, `${current}:${current}`]);
    out.pushed = remote;
  } catch (e) {
    note(`Not pushed: ${why(e)}`);
  }
  return out;
}
