#!/usr/bin/env node
// release-scope: list the Jira tickets in a git tag.
//
// Finds the commits that are new in a tag (not in any earlier tag of the same family), reads the
// Jira issue keys out of their messages, and prints them as a list, a JQL query and Markdown.
// Needs git and Node 20 or later. No Jira credentials, no network access (unless asked to update
// a GitHub Release). As a GitHub Action it also writes step outputs and the job summary.
//
// Exit codes: 0 = done, 2 = configuration error (not a git repository, tag not found, bad option).

import { execFileSync } from 'node:child_process';
import { appendFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  VERSION,
  analyse,
  globForTag,
  normaliseJiraBase,
  releaseSection,
  replaceSection,
  searchUrl,
  toJql,
  toMarkdown,
  toSummary,
} from './scope-core.mjs';

const OPTIONS = {
  tag: 'string',
  'previous-tag': 'string',
  'tag-glob': 'string',
  paths: 'string',
  'skip-prerelease-base': 'bool',
  projects: 'string',
  'ignore-projects': 'string',
  'case-insensitive': 'bool',
  'jira-base-url': 'string',
  'update-release': 'bool',
  'github-token': 'string',
  'mention-shipped': 'bool',
  'max-commits': 'string',
  format: 'string',
};

const USAGE = `Usage: release-scope.mjs [options]

  --tag TAG                 Tag to describe (default: the tag being built, else the tag at HEAD)
  --previous-tag TAG        Compare with this tag (default: worked out from history, see below)
  --tag-glob GLOB           Which tags belong together, e.g. 'v*' or 'api@*' (default: from the tag)
  --paths "P1 P2"           Monorepo: only commits touching these paths
  --skip-prerelease-base    Ignore pre-release tags (v1.5.0-rc1) when looking for earlier tags
  --projects "ABC WEB"      Only these Jira projects
  --ignore-projects LIST    Projects to leave out (default: UTF, SHA, ISO, CVE and similar; 'none' for no list)
  --case-insensitive        Also match lower-case keys such as abc-123
  --jira-base-url URL       e.g. https://acme.atlassian.net, to turn keys into links
  --format FORMAT           text (default), json, markdown, keys or jql
  --max-commits N           Stop after N commits (default 5000)
  --version, -h, --help

In GitHub Actions the same options are the action's inputs, plus update-release and mention-shipped.

The scope of a tag is every commit reachable from it that is not reachable from an earlier tag
matching the same glob. So a hotfix that was released on its own and merged back later is not
listed a second time in the next release.`;

const inActions = process.env.GITHUB_ACTIONS === 'true';

class ConfigError extends Error {}

function annotate(level, message) {
  if (inActions) process.stderr.write(`::${level} title=release-scope::${String(message).replace(/\r?\n/g, ' ')}\n`);
  else process.stderr.write(`release-scope: ${level === 'notice' ? '' : `${level}: `}${message}\n`);
}

function truthy(value) {
  return /^(1|true|yes|on)$/i.test(String(value ?? '').trim());
}

/** Options from flags first, then from the Action's INPUT_* environment variables. */
export function readOptions(argv, env) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') return { help: true };
    if (arg === '--version') return { version: true };
    if (!arg.startsWith('--')) throw new ConfigError(`unexpected argument: ${arg}`);
    const eq = arg.indexOf('=');
    const name = arg.slice(2, eq === -1 ? undefined : eq);
    const kind = OPTIONS[name];
    if (!kind) throw new ConfigError(`unknown option: --${name}`);
    if (kind === 'bool') {
      opts[name] = eq === -1 ? true : truthy(arg.slice(eq + 1));
    } else if (eq !== -1) {
      opts[name] = arg.slice(eq + 1);
    } else {
      if (i + 1 >= argv.length) throw new ConfigError(`--${name} needs a value`);
      opts[name] = argv[(i += 1)];
    }
  }
  for (const [name, kind] of Object.entries(OPTIONS)) {
    if (name in opts) continue;
    const raw = env[`INPUT_${name.toUpperCase()}`] ?? env[`INPUT_${name.toUpperCase().replace(/-/g, '_')}`];
    if (raw == null || raw === '') continue;
    opts[name] = kind === 'bool' ? truthy(raw) : raw;
  }
  return opts;
}

function git(args, { input, allowFail = false } = {}) {
  try {
    return execFileSync('git', args, { input, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] }).replace(/\n+$/, '');
  } catch (err) {
    if (allowFail) return null;
    throw new ConfigError(`git ${args.slice(0, 3).join(' ')} failed: ${String(err.stderr || err.message).trim().split('\n')[0]}`);
  }
}

const lines = (text) => (text ? text.split('\n').filter(Boolean) : []);
const globEscape = (s) => s.replace(/[\\*?[\]]/g, '\\$&');

function detectTag(env, glob) {
  if (env.GITHUB_REF_TYPE === 'tag' && env.GITHUB_REF_NAME) return env.GITHUB_REF_NAME;
  if (env.CI_COMMIT_TAG) return env.CI_COMMIT_TAG;
  if (env.BITBUCKET_TAG) return env.BITBUCKET_TAG;
  if (env.TAG_NAME) return env.TAG_NAME;
  if ((env.BUILD_SOURCEBRANCH || '').startsWith('refs/tags/')) return env.BUILD_SOURCEBRANCH.slice('refs/tags/'.length);
  if (env.CIRCLE_TAG) return env.CIRCLE_TAG;
  const args = ['describe', '--tags', '--exact-match'];
  if (glob) args.push('--match', glob);
  return git([...args, 'HEAD'], { allowFail: true }) || '';
}

function ensureHistory() {
  if (git(['rev-parse', '--is-shallow-repository'], { allowFail: true }) !== 'true') return false;
  annotate('notice', 'shallow clone detected, fetching full history and tags');
  if (git(['fetch', '--unshallow', '--tags', '--quiet'], { allowFail: true }) !== null) return false;
  annotate('warning', 'could not fetch the full history, so the range may be incomplete. Use fetch-depth: 0 (GitHub), GIT_DEPTH: 0 (GitLab) or clone depth: full (Bitbucket).');
  return true;
}

/**
 * Work out the scope of `tag`: its commits, and the tag it is compared with.
 * Returns { tag, sha, glob, previousTag, excluded, commits, truncated }.
 */
export function scopeOfTag({ tag, glob, previousTag = '', paths = [], skipPrerelease = false, maxCommits = 5000 }) {
  const ref = `refs/tags/${tag}`;
  if (git(['rev-parse', '-q', '--verify', ref], { allowFail: true }) === null) {
    git(['fetch', '--quiet', 'origin', `${ref}:${ref}`], { allowFail: true });
    if (git(['rev-parse', '-q', '--verify', ref], { allowFail: true }) === null) throw new ConfigError(`tag '${tag}' does not exist in this clone`);
  }
  const sha = git(['rev-list', '-n', '1', ref]);

  let excluded = [];
  let previous = previousTag;
  if (previous) {
    if (git(['rev-parse', '-q', '--verify', `refs/tags/${previous}`], { allowFail: true }) === null) throw new ConfigError(`previous tag '${previous}' does not exist in this clone`);
    excluded = [previous];
  } else {
    // Every earlier tag of the same family that is part of this tag's history. Tags on this very
    // commit are the same release under another name, so they are not "earlier".
    const here = new Set(lines(git(['tag', '--points-at', sha, '--list', glob])));
    here.add(tag);
    const pre = skipPrerelease ? new Set(lines(git(['tag', '--merged', sha, '--list', `${glob}-*`]))) : new Set();
    excluded = lines(git(['tag', '--merged', sha, '--list', glob])).filter((t) => !here.has(t) && !pre.has(t));
    if (excluded.length) {
      // The one to name as "previous" is the nearest of them.
      const args = ['describe', '--tags', '--abbrev=0', '--match', glob];
      for (const t of here) args.push('--exclude', globEscape(t));
      if (skipPrerelease) args.push('--exclude', `${glob}-*`);
      previous = git([...args, sha], { allowFail: true }) || excluded[excluded.length - 1];
    }
  }

  const revs = [sha, ...excluded.map((t) => `^refs/tags/${t}`)].join('\n');
  const args = ['log', '--no-color', '--format=%H%x1f%P%x1f%s%x1f%b%x1e', '-n', String(maxCommits + 1), '--stdin'];
  if (paths.length) args.push('--', ...paths);
  const raw = git(args, { input: `${revs}\n` });
  let commits = raw
    .split('\x1e')
    .map((r) => r.replace(/^\n+/, ''))
    .filter(Boolean)
    .map((r) => {
      const [hash, parents, subject, body] = r.split('\x1f');
      const parentList = (parents || '').split(' ').filter(Boolean);
      return { sha: hash, subject: subject || '', body: (body || '').replace(/\n+$/, ''), isMerge: parentList.length > 1 };
    });
  const truncated = commits.length > maxCommits;
  if (truncated) commits = commits.slice(0, maxCommits);
  return { tag, sha, glob, previousTag: previous, excluded, commits, truncated };
}

function writeOutputs(file, outputs) {
  let text = '';
  for (const [name, value] of Object.entries(outputs)) {
    const delimiter = `rs_${randomUUID()}`;
    text += `${name}<<${delimiter}\n${value}\n${delimiter}\n`;
  }
  appendFileSync(file, text);
}

async function github(env, token, method, path, body) {
  const res = await fetch(`${env.GITHUB_API_URL || 'https://api.github.com'}${path}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': `release-scope/${VERSION}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // not JSON: leave null
  }
  return { status: res.status, json };
}

/** Put the ticket list into the GitHub Release of `tag`. Never fails the job. */
async function updateRelease(env, token, tag, section) {
  const repo = env.GITHUB_REPOSITORY;
  if (!repo || !token) {
    annotate('warning', 'update-release needs GITHUB_REPOSITORY and a token; the release was not changed');
    return false;
  }
  try {
    let release = null;
    const byTag = await github(env, token, 'GET', `/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`);
    if (byTag.status === 200) release = byTag.json;
    else if (byTag.status === 404) {
      // Draft releases are not found by tag; look through the newest ones.
      const list = await github(env, token, 'GET', `/repos/${repo}/releases?per_page=30`);
      if (list.status === 200 && Array.isArray(list.json)) release = list.json.find((r) => r.tag_name === tag) || null;
    } else {
      annotate('warning', `could not read the release for ${tag} (HTTP ${byTag.status}); the release was not changed`);
      return false;
    }
    if (!release) {
      annotate('notice', `no GitHub Release exists for ${tag} yet, so nothing was written to one. Run this step after the release is created.`);
      return false;
    }
    const body = replaceSection(release.body || '', section);
    if (body === (release.body || '')) return true;
    const patched = await github(env, token, 'PATCH', `/repos/${repo}/releases/${release.id}`, { body });
    if (patched.status !== 200) {
      annotate('warning', `could not update the release for ${tag} (HTTP ${patched.status}). The job needs "permissions: contents: write".`);
      return false;
    }
    return true;
  } catch (err) {
    annotate('warning', `could not update the release for ${tag}: ${err.message}`);
    return false;
  }
}

function textReport(scope, result, jiraBase) {
  const out = [];
  out.push(`tag ${scope.tag}, ${scope.previousTag ? `previous tag ${scope.previousTag}` : 'no earlier tag'}, ${result.commitCount} commit(s)`);
  if (scope.truncated) out.push('warning: the range was cut short, so this list may be incomplete');
  out.push('');
  if (result.keys.length) {
    out.push(`${result.keys.length} Jira ticket(s):`);
    for (const t of result.tickets) out.push(`  ${t.key}${t.reverted ? '  (revert)' : ''}`);
    out.push('');
    out.push(`JQL: ${toJql(result.keys)}`);
    if (jiraBase) out.push(`Open: ${searchUrl(jiraBase, result.keys)}`);
  } else {
    out.push('No Jira tickets found.');
  }
  if (result.unlinked.length) {
    out.push('');
    out.push(`${result.unlinked.length} commit(s) with no ticket:`);
    for (const c of result.unlinked.slice(0, 50)) out.push(`  ${c.sha.slice(0, 7)} ${c.subject}`);
    if (result.unlinked.length > 50) out.push(`  and ${result.unlinked.length - 50} more`);
  }
  const skipped = result.projects.filter((p) => !p.included).map((p) => p.project);
  if (skipped.length) {
    out.push('');
    out.push(`Left out as not Jira projects: ${skipped.join(', ')} (change with --projects or --ignore-projects)`);
  }
  return out.join('\n');
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const opts = readOptions(argv, env);
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (opts.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }

  const format = opts.format || 'text';
  if (!['text', 'json', 'markdown', 'keys', 'jql'].includes(format)) throw new ConfigError(`--format must be text, json, markdown, keys or jql`);
  const maxCommits = Number(opts['max-commits'] ?? 5000);
  if (!Number.isInteger(maxCommits) || maxCommits < 1) throw new ConfigError('--max-commits must be a positive number');
  const jiraBase = normaliseJiraBase(opts['jira-base-url']);
  if (opts['jira-base-url'] && !jiraBase) throw new ConfigError(`--jira-base-url is not a web address: ${opts['jira-base-url']}`);
  if (git(['rev-parse', '--git-dir'], { allowFail: true }) === null) throw new ConfigError('not inside a git repository');

  const shallow = ensureHistory();
  const tag = opts.tag || detectTag(env, opts['tag-glob']);
  if (!tag) throw new ConfigError('no tag given and none found at HEAD. Pass --tag, or run on a tag build.');
  const glob = opts['tag-glob'] || globForTag(tag);

  const scope = scopeOfTag({
    tag,
    glob,
    previousTag: opts['previous-tag'] || '',
    paths: (opts.paths || '').split(/\s+/).filter(Boolean),
    skipPrerelease: Boolean(opts['skip-prerelease-base']),
    maxCommits,
  });
  if (shallow) scope.truncated = true;

  const ignore = opts['ignore-projects'];
  const result = analyse(scope.commits, {
    projects: opts.projects,
    ignoreProjects: ignore == null ? undefined : /^none$/i.test(ignore.trim()) ? [] : ignore,
    caseInsensitive: Boolean(opts['case-insensitive']),
  });
  const markdown = toMarkdown(result, { jiraBaseUrl: jiraBase });
  const jql = toJql(result.keys);

  if (format === 'json') {
    process.stdout.write(
      `${JSON.stringify(
        {
          tag: scope.tag,
          sha: scope.sha,
          previousTag: scope.previousTag || null,
          tagGlob: scope.glob,
          truncated: scope.truncated,
          commitCount: result.commitCount,
          keys: result.keys,
          jql,
          tickets: result.tickets.map((t) => ({ key: t.key, reverted: t.reverted, commits: t.commits.map((c) => ({ sha: c.sha, subject: c.subject })) })),
          unlinked: result.unlinked.map((c) => ({ sha: c.sha, subject: c.subject })),
          ignoredProjects: result.projects.filter((p) => !p.included).map((p) => p.project),
        },
        null,
        2,
      )}\n`,
    );
  } else if (format === 'markdown') process.stdout.write(markdown ? `${markdown}\n` : '');
  else if (format === 'keys') process.stdout.write(result.keys.length ? `${result.keys.join('\n')}\n` : '');
  else if (format === 'jql') process.stdout.write(jql ? `${jql}\n` : '');
  else process.stdout.write(`${textReport(scope, result, jiraBase)}\n`);

  if (env.GITHUB_OUTPUT) {
    writeOutputs(env.GITHUB_OUTPUT, {
      tag: scope.tag,
      'previous-tag': scope.previousTag,
      keys: result.keys.join(' '),
      'keys-csv': result.keys.join(','),
      count: String(result.keys.length),
      jql,
      'jql-url': jiraBase && result.keys.length ? searchUrl(jiraBase, result.keys) : '',
      markdown,
      'commit-count': String(result.commitCount),
      'unlinked-count': String(result.unlinked.length),
      'reverted-keys': result.revertedKeys.join(' '),
    });
  }
  if (env.GITHUB_STEP_SUMMARY) {
    const mention = opts['mention-shipped'] == null ? true : Boolean(opts['mention-shipped']);
    appendFileSync(env.GITHUB_STEP_SUMMARY, toSummary(result, scope, { jiraBaseUrl: jiraBase, mentionShipped: mention }));
  }
  if (opts['update-release']) {
    await updateRelease(env, opts['github-token'] || env.GITHUB_TOKEN || '', scope.tag, releaseSection(result, { jiraBaseUrl: jiraBase }));
  }
  return 0;
}

// Run only when started as a script, not when imported by the tests.
let isEntry = false;
try {
  isEntry = Boolean(process.argv[1]) && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
} catch {
  isEntry = false;
}
if (isEntry) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      if (err instanceof ConfigError) {
        annotate('error', err.message);
        process.exit(2);
      }
      throw err;
    },
  );
}
