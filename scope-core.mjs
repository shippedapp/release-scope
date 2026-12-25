// release-scope core: find Jira issue keys in commit text and format the result.
// No dependencies and no I/O, so the same file runs in Node (the Action and the script)
// and in the browser (the paste page on shipped-app.dev).

export const VERSION = '1.0.0';

// Project key: a letter followed by letters, digits or underscores. Issue number: no leading zero.
// The look-behind and look-ahead stop matches inside larger tokens ("xABC-5", "ABC-5x").
const KEY_RE = /(?<![A-Za-z0-9_])([A-Za-z][A-Za-z0-9_]+)-([1-9][0-9]{0,9})(?![A-Za-z0-9_])/g;

// Upper-case words that are followed by "-<number>" in ordinary commit messages and are almost
// never Jira projects: UTF-8, SHA-256, ISO-8601, CVE-2026-1234, GH-12 and so on.
// Without Jira credentials nothing can check whether a project exists, so these are left out
// by default. Override with the `projects` or `ignoreProjects` option.
export const DEFAULT_IGNORED_PROJECTS = Object.freeze([
  'AES', 'AMD', 'ARM', 'BASE', 'BCP', 'BIP', 'COVID', 'CP', 'CSS', 'CVE', 'CWE', 'DES', 'ECMA', 'EIP',
  'EPSG', 'ERC', 'ES', 'FIPS', 'GH', 'GMT', 'GPT', 'HTML', 'HTTP', 'IEC', 'IEEE', 'IPV', 'ISO', 'JDK',
  'LATIN', 'MD', 'NIST', 'OAUTH', 'PEP', 'RFC', 'RSA', 'SHA', 'SOC', 'SSL', 'TLS', 'UCS', 'UTC', 'UTF',
  'WIN', 'WINDOWS', 'X86',
]);

/** Issue keys in `text`, upper-cased, without duplicates, in the order they appear. */
export function extractKeys(text, { caseInsensitive = false } = {}) {
  if (!text) return [];
  const out = new Set();
  for (const m of String(text).matchAll(KEY_RE)) {
    const project = m[1];
    if (!caseInsensitive && project !== project.toUpperCase()) continue;
    out.add(`${project.toUpperCase()}-${m[2]}`);
  }
  return [...out];
}

export function projectOf(key) {
  return key.slice(0, key.lastIndexOf('-'));
}

/** Sort by project, then by issue number (ABC-2 before ABC-10). */
export function compareKeys(a, b) {
  const pa = projectOf(a);
  const pb = projectOf(b);
  if (pa !== pb) return pa < pb ? -1 : 1;
  return Number(a.slice(pa.length + 1)) - Number(b.slice(pb.length + 1));
}

/** "ABC, web api_2" -> ["ABC", "WEB", "API_2"]. Accepts an array or a string split on commas and spaces. */
export function parseProjectList(value) {
  const items = Array.isArray(value) ? value : String(value ?? '').split(/[\s,]+/);
  return [...new Set(items.map((s) => String(s).trim().toUpperCase()).filter(Boolean))];
}

const MERGE_SUBJECT = /^Merge (branch|branches|pull request|remote-tracking branch|tag|commit) /;
const REVERT_SUBJECT = /^Revert "/;
const REVERT_BODY = /^This reverts commit [0-9a-f]{7,40}/m;

export function isMergeCommit(commit) {
  if (typeof commit.isMerge === 'boolean') return commit.isMerge;
  return MERGE_SUBJECT.test(commit.subject || '');
}

export function isRevertCommit(commit) {
  return REVERT_SUBJECT.test(commit.subject || '') || REVERT_BODY.test(commit.body || '');
}

// "(HEAD -> main, tag: v1.5.0, origin/main) Fix x" -> "Fix x". Only strips a leading bracket that is
// clearly a list of refs, so a subject like "(api) fix x" is kept as it is.
function stripDecoration(line) {
  const m = /^\(([^()]*)\)\s+(?=\S)/.exec(line);
  if (!m) return line;
  const refs = m[1].split(',').map((s) => s.trim());
  const isRef = (r) => /^(HEAD( -> \S+)?|tag: \S+|[\w.@/+-]+)$/.test(r);
  const sure = (r) => /^(HEAD\b|tag: )/.test(r) || r.includes('/');
  return refs.every(isRef) && refs.some(sure) ? line.slice(m[0].length) : line;
}

// A leading word counts as a commit hash when it is hexadecimal, 7 to 40 characters long, and either
// full length or contains a digit (so "defaced the page" keeps its first word).
function splitSha(line) {
  const m = /^([0-9a-f]{7,40})\s+(.*)$/.exec(line);
  if (!m || (m[1].length !== 40 && !/[0-9]/.test(m[1]))) return [null, line];
  return [m[1], m[2]];
}

function parseFullLog(lines) {
  const commits = [];
  let cur = null;
  let inHeader = false;
  const flush = () => {
    if (!cur) return;
    const msg = cur.msg;
    while (msg.length && !msg[0].trim()) msg.shift();
    while (msg.length && !msg[msg.length - 1].trim()) msg.pop();
    commits.push({ sha: cur.sha, subject: (msg[0] || '').trim(), body: msg.slice(1).join('\n').trim(), isMerge: cur.isMerge });
  };
  for (const line of lines) {
    const start = /^commit ([0-9a-f]{7,40})\b/.exec(line);
    if (start) {
      flush();
      cur = { sha: start[1], msg: [], isMerge: false };
      inHeader = true;
    } else if (!cur) {
      continue;
    } else if (inHeader) {
      if (!line.trim()) inHeader = false;
      else if (/^Merge:\s/.test(line)) cur.isMerge = true;
    } else if (/^( {4}|\t)/.test(line)) {
      cur.msg.push(line.replace(/^( {4}|\t)/, ''));
    } else if (!line.trim()) {
      cur.msg.push('');
    }
    // anything else (a --stat or diff line) is not part of the message
  }
  flush();
  return commits;
}

/**
 * Turn pasted text into commits: { sha, subject, body }.
 * Understands `git log --oneline` (with or without --graph and ref names), plain `git log`,
 * and falls back to one entry per non-empty line for anything else (a changelog, a list of PR titles).
 */
export function parseLog(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  if (lines.some((l) => /^commit [0-9a-f]{7,40}\b/.test(l))) return parseFullLog(lines);
  const commits = [];
  for (const raw of lines) {
    let line = raw.replace(/^[\s|\\/_]*[*-]\s+/, '').trim();
    if (!line || /^[|\\/_\s]+$/.test(line)) continue;
    let sha;
    [sha, line] = splitSha(line);
    line = stripDecoration(line);
    commits.push({ sha, subject: line, body: '' });
  }
  return commits;
}

/**
 * Group commits by issue key.
 *
 * options.projects         only these projects count (array or string). Wins over ignoreProjects.
 * options.ignoreProjects   projects to leave out. Default: DEFAULT_IGNORED_PROJECTS. Pass [] for none.
 * options.caseInsensitive  also match lower-case keys such as abc-123.
 *
 * Returns { tickets, keys, projects, unlinked, revertedKeys, commitCount }.
 *   tickets   [{ key, project, commits, reverted }] sorted by key
 *   projects  [{ project, count, included, standard }] for every project seen, included or not
 *   unlinked  commits with no included key (merge commits are not listed)
 */
export function analyse(commits, options = {}) {
  const allow = new Set(parseProjectList(options.projects));
  const ignore = new Set(options.ignoreProjects == null ? DEFAULT_IGNORED_PROJECTS : parseProjectList(options.ignoreProjects));
  const standard = new Set(DEFAULT_IGNORED_PROJECTS);
  const included = (project) => (allow.size ? allow.has(project) : !ignore.has(project));

  const tickets = new Map();
  const projects = new Map();
  const unlinked = [];
  for (const commit of commits) {
    const found = extractKeys(`${commit.subject || ''}\n${commit.body || ''}`, options);
    let kept = 0;
    for (const key of found) {
      const project = projectOf(key);
      let p = projects.get(project);
      if (!p) projects.set(project, (p = { project, keys: new Set(), included: included(project), standard: standard.has(project) }));
      p.keys.add(key);
      if (!p.included) continue;
      kept += 1;
      let t = tickets.get(key);
      if (!t) tickets.set(key, (t = { key, project, commits: [], reverted: false }));
      t.commits.push(commit);
      if (isRevertCommit(commit)) t.reverted = true;
    }
    if (!kept && !isMergeCommit(commit)) unlinked.push(commit);
  }
  const sorted = [...tickets.values()].sort((a, b) => compareKeys(a.key, b.key));
  return {
    tickets: sorted,
    keys: sorted.map((t) => t.key),
    projects: [...projects.values()]
      .map((p) => ({ project: p.project, count: p.keys.size, included: p.included, standard: p.standard }))
      .sort((a, b) => (a.project < b.project ? -1 : 1)),
    unlinked,
    revertedKeys: sorted.filter((t) => t.reverted).map((t) => t.key),
    commitCount: commits.length,
  };
}

/** JQL for a list of keys. Empty string when there are none. */
export function toJql(keys) {
  return keys.length ? `key in (${keys.join(', ')})` : '';
}

/**
 * "acme.atlassian.net", "https://acme.atlassian.net/browse/ABC-1" -> "https://acme.atlassian.net".
 * Keeps a context path ("https://jira.acme.com/jira"). Returns '' for anything that is not http(s).
 */
export function normaliseJiraBase(value) {
  let v = String(value ?? '').trim();
  if (!v) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) v = `https://${v}`;
  let url;
  try {
    url = new URL(v);
  } catch {
    return '';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
  if (!url.hostname.includes('.') && url.hostname !== 'localhost') return '';
  const path = url.pathname.replace(/\/(browse|issues|jira\/software|projects|secure|plugins|rest)(\/.*)?$/, '').replace(/\/+$/, '');
  return `${url.origin}${path}`;
}

export function issueUrl(base, key) {
  return `${base}/browse/${key}`;
}

export function searchUrl(base, keys) {
  return `${base}/issues/?jql=${encodeURIComponent(toJql(keys))}`;
}

// The commit that best describes a ticket: the oldest one that is neither a merge nor a revert.
// `git log` lists newest first, so that is the last such commit in the list.
function describingCommit(ticket) {
  const plain = ticket.commits.filter((c) => !isMergeCommit(c) && !isRevertCommit(c));
  const from = plain.length ? plain : ticket.commits;
  return from[from.length - 1];
}

// "ABC-1: Fix x", "[ABC-1] Fix x", "ABC-1 - Fix x" -> "Fix x". Other shapes are left alone.
function subjectWithoutKey(subject, key) {
  const esc = key.replace(/[_-]/g, '\\$&');
  const stripped = subject.replace(new RegExp(`^\\[?${esc}\\]?\\s*[:\\-–|]?\\s+(?=\\S)`, 'i'), '');
  return stripped || subject;
}

// Keep commit text from turning into markup, table cells or @-mentions (which notify people on GitHub).
export function escapeMarkdown(text) {
  return String(text)
    .replace(/[\\`*_[\]<>|]/g, '\\$&')
    .replace(/@(?=[A-Za-z0-9])/g, '@\u200b')
    .replace(/\s+/g, ' ')
    .trim();
}

/** One Markdown bullet per ticket: "- [ABC-1](url): subject of its first commit". */
export function toMarkdown(result, { jiraBaseUrl = '', subjects = true } = {}) {
  const base = normaliseJiraBase(jiraBaseUrl);
  return result.tickets
    .map((t) => {
      const link = base ? `[${t.key}](${issueUrl(base, t.key)})` : t.key;
      const commit = describingCommit(t);
      const subject = subjects && commit ? subjectWithoutKey(commit.subject || '', t.key) : '';
      const note = t.reverted ? ' (a commit for this ticket is a revert)' : '';
      return `- ${link}${subject ? `: ${escapeMarkdown(subject)}` : ''}${note}`;
    })
    .join('\n');
}

const SECTION_START = '<!-- release-scope:start -->';
const SECTION_END = '<!-- release-scope:end -->';

/** The block written into a GitHub Release body. Markers let a later run replace it. */
export function releaseSection(result, options = {}) {
  const list = toMarkdown(result, options) || '_No Jira tickets found in this range._';
  return `${SECTION_START}\n### Jira tickets\n\n${list}\n${SECTION_END}`;
}

/** Replace the marked block in `body`, or append it when there is none. */
export function replaceSection(body, section) {
  const text = String(body ?? '');
  const a = text.indexOf(SECTION_START);
  const b = text.indexOf(SECTION_END);
  if (a !== -1 && b > a) return `${text.slice(0, a)}${section}${text.slice(b + SECTION_END.length)}`;
  return text.trim() ? `${text.replace(/\s+$/, '')}\n\n${section}\n` : `${section}\n`;
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/**
 * Markdown for the job summary.
 * meta: { tag, previousTag, truncated, shallow }
 */
export function toSummary(result, meta = {}, { jiraBaseUrl = '', mentionShipped = true, maxUnlinked = 50 } = {}) {
  const base = normaliseJiraBase(jiraBaseUrl);
  const out = [];
  out.push(`### Release scope${meta.tag ? `: \`${meta.tag}\`` : ''}`);
  out.push('');
  const range = meta.previousTag ? `\`${meta.previousTag}\` → \`${meta.tag}\`` : meta.tag ? `everything up to \`${meta.tag}\` (no earlier tag)` : '';
  out.push(
    [range, plural(result.commitCount, 'commit', 'commits'), plural(result.keys.length, 'Jira ticket', 'Jira tickets'), `${plural(result.unlinked.length, 'commit', 'commits')} with no ticket`]
      .filter(Boolean)
      .join(' · '),
  );
  if (meta.truncated) {
    out.push('');
    out.push('> The range was cut short (commit limit or shallow clone), so this list may be incomplete.');
  }
  if (result.tickets.length) {
    out.push('');
    out.push('| Ticket | Commits | Summary of the first commit |');
    out.push('|---|---|---|');
    for (const t of result.tickets) {
      const link = base ? `[${t.key}](${issueUrl(base, t.key)})` : t.key;
      const commit = describingCommit(t);
      const subject = commit ? escapeMarkdown(subjectWithoutKey(commit.subject || '', t.key)) : '';
      out.push(`| ${link} | ${t.commits.length} | ${subject}${t.reverted ? ' _(revert)_' : ''} |`);
    }
    out.push('');
    out.push('**JQL**');
    out.push('');
    out.push('```');
    out.push(toJql(result.keys));
    out.push('```');
    if (base) out.push(`[Open these tickets in Jira](${searchUrl(base, result.keys)})`);
  }
  if (result.unlinked.length) {
    out.push('');
    out.push(`<details><summary>${plural(result.unlinked.length, 'commit', 'commits')} with no ticket</summary>`);
    out.push('');
    for (const c of result.unlinked.slice(0, maxUnlinked)) {
      out.push(`- ${c.sha ? `\`${c.sha.slice(0, 7)}\` ` : ''}${escapeMarkdown(c.subject || '')}`);
    }
    if (result.unlinked.length > maxUnlinked) out.push(`- and ${result.unlinked.length - maxUnlinked} more`);
    out.push('');
    out.push('</details>');
  }
  const skipped = result.projects.filter((p) => !p.included);
  if (skipped.length) {
    out.push('');
    out.push(`Left out as not Jira projects: ${skipped.map((p) => `\`${p.project}\``).join(', ')}. Set \`projects\` or \`ignore-projects\` to change this.`);
  }
  if (mentionShipped) {
    out.push('');
    out.push('---');
    out.push('<sub>Want this inside Jira, with QA sign-off and drift reports? [Shipped](https://shipped-app.dev/). Hide this line with <code>mention-shipped: false</code>.</sub>');
  }
  return `${out.join('\n')}\n`;
}

/**
 * The tag pattern a tag belongs to, used to find earlier tags of the same component.
 * v1.5.0 -> v*, api@1.2.3 -> api@*, services/api/v1.2.0 -> services/api/v*, release-2026.12 -> release-*,
 * 1.5.0 -> [0-9]*
 */
export function globForTag(tag) {
  const esc = (s) => s.replace(/[\\*?[\]]/g, '\\$&');
  const m = /^(.*?)(\d+\.\d+.*|\d+)$/.exec(tag);
  if (!m) return '*';
  return m[1] === '' ? '[0-9]*' : `${esc(m[1])}*`;
}
