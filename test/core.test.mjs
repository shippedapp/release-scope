import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_IGNORED_PROJECTS,
  analyse,
  compareKeys,
  escapeMarkdown,
  extractKeys,
  globForTag,
  normaliseJiraBase,
  parseLog,
  releaseSection,
  replaceSection,
  searchUrl,
  toJql,
  toMarkdown,
  toSummary,
} from '../scope-core.mjs';

test('extractKeys finds keys in subjects, branch names and bodies', () => {
  assert.deepEqual(extractKeys('ABC-123 Fix rounding'), ['ABC-123']);
  assert.deepEqual(extractKeys('feature/ABC-123-rounding'), ['ABC-123']);
  assert.deepEqual(extractKeys('Refs: ABC-130, WEB-7 and API_2-9'), ['ABC-130', 'WEB-7', 'API_2-9']);
  assert.deepEqual(extractKeys('[ABC-1](link) (WEB-2) feat(EC-12345): x'), ['ABC-1', 'WEB-2', 'EC-12345']);
  assert.deepEqual(extractKeys('ABC-1 again ABC-1'), ['ABC-1']);
});

test('extractKeys rejects leading zeros, embedded keys and lower case', () => {
  assert.deepEqual(extractKeys('ABC-0 ABC-012 xABC-5 ABC-5x _ABC-6 A-1'), []);
  assert.deepEqual(extractKeys('fix abc-12'), []);
  assert.deepEqual(extractKeys('fix abc-12', { caseInsensitive: true }), ['ABC-12']);
  assert.deepEqual(extractKeys(''), []);
  assert.deepEqual(extractKeys(null), []);
});

test('compareKeys sorts by project, then number', () => {
  assert.deepEqual(['WEB-2', 'ABC-10', 'ABC-2', 'AB-3'].sort(compareKeys), ['AB-3', 'ABC-2', 'ABC-10', 'WEB-2']);
});

test('parseLog reads --oneline output, with ref names and graph marks', () => {
  const commits = parseLog(
    [
      '3f2a1b9 (HEAD -> main, tag: v1.5.0, origin/main) ABC-7 Add export',
      '* 9c8d7e6 Merge pull request #41 from acme/WEB-3-login',
      '| * 1a2b3c4 WEB-3: fix login redirect',
      '|/',
      'deadbeef1 (api) tidy imports',
      '',
      'defaced the page',
    ].join('\r\n'),
  );
  assert.deepEqual(
    commits.map((c) => [c.sha, c.subject]),
    [
      ['3f2a1b9', 'ABC-7 Add export'],
      ['9c8d7e6', 'Merge pull request #41 from acme/WEB-3-login'],
      ['1a2b3c4', 'WEB-3: fix login redirect'],
      ['deadbeef1', '(api) tidy imports'],
      [null, 'defaced the page'],
    ],
  );
});

test('parseLog reads plain git log output, bodies included', () => {
  const text = `commit 3f2a1b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a (HEAD -> main)
Merge: 1111111 2222222
Author: Someone <someone@example.com>
Date:   Tue Dec 1 10:00:00 2026 +0000

    Merge branch 'feature/ABC-9'

commit 1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b
Author: Someone <someone@example.com>
Date:   Mon Nov 30 10:00:00 2026 +0000

    Fix rounding

    Refs: ABC-9, WEB-4

 src/money.js | 2 +-
 1 file changed, 1 insertion(+), 1 deletion(-)
`;
  const commits = parseLog(text);
  assert.equal(commits.length, 2);
  assert.equal(commits[0].isMerge, true);
  assert.equal(commits[0].subject, "Merge branch 'feature/ABC-9'");
  assert.equal(commits[1].subject, 'Fix rounding');
  assert.equal(commits[1].body, 'Refs: ABC-9, WEB-4');
  assert.deepEqual(analyse(commits).keys, ['ABC-9', 'WEB-4']);
});

test('parseLog falls back to one entry per line', () => {
  const commits = parseLog('- ABC-1 first thing\n- no ticket here\n');
  assert.deepEqual(commits.map((c) => c.subject), ['ABC-1 first thing', 'no ticket here']);
});

test('analyse groups by key, lists commits with no ticket, and skips merges there', () => {
  const result = analyse(
    parseLog(
      ['a1b2c3d ABC-2 second', 'b1b2c3d ABC-10 tenth', 'c1b2c3d typo', "d1b2c3d Merge branch 'main' into x", 'e1b2c3d ABC-2 more', 'f1b2c3d WEB-1 and ABC-10'].join('\n'),
    ),
  );
  assert.deepEqual(result.keys, ['ABC-2', 'ABC-10', 'WEB-1']);
  assert.equal(result.tickets[0].commits.length, 2);
  assert.deepEqual(result.unlinked.map((c) => c.subject), ['typo']);
  assert.equal(result.commitCount, 6);
  assert.deepEqual(result.projects, [
    { project: 'ABC', count: 2, included: true, standard: false },
    { project: 'WEB', count: 1, included: true, standard: false },
  ]);
});

test('analyse leaves out standards by default and can be told otherwise', () => {
  const commits = parseLog('a1b2c3d Use UTF-8, SHA-256, ISO-8601 and GPT-4, fix CVE-2026-1234 for ABC-1\nb1b2c3d bump to TLS-1');
  const result = analyse(commits);
  assert.deepEqual(result.keys, ['ABC-1']);
  assert.deepEqual(result.unlinked.map((c) => c.subject), ['bump to TLS-1']);
  assert.deepEqual(result.projects.filter((p) => !p.included).map((p) => p.project), ['CVE', 'GPT', 'ISO', 'SHA', 'TLS', 'UTF']);
  assert.ok(result.projects.find((p) => p.project === 'UTF').standard);

  assert.deepEqual(analyse(commits, { ignoreProjects: [] }).keys, ['ABC-1', 'CVE-2026', 'GPT-4', 'ISO-8601', 'SHA-256', 'TLS-1', 'UTF-8']);
  assert.deepEqual(analyse(commits, { ignoreProjects: 'ABC' }).keys.includes('UTF-8'), true);
  assert.deepEqual(analyse(commits, { projects: 'sha, abc' }).keys, ['ABC-1', 'SHA-256']);
  assert.ok(DEFAULT_IGNORED_PROJECTS.every((p) => p === p.toUpperCase()));
});

test('analyse marks tickets that appear in a revert', () => {
  const result = analyse([
    { sha: 'c'.repeat(40), subject: 'Revert "ABC-1 add export"', body: `This reverts commit ${'a'.repeat(40)}.` },
    { sha: 'b'.repeat(40), subject: 'ABC-2 other', body: '' },
    { sha: 'a'.repeat(40), subject: 'ABC-1 add export', body: '' },
  ]);
  assert.deepEqual(result.revertedKeys, ['ABC-1']);
  assert.match(toMarkdown(result), /^- ABC-1: add export \(a commit for this ticket is a revert\)\n- ABC-2: other$/);
});

test('toJql and searchUrl', () => {
  assert.equal(toJql([]), '');
  assert.equal(toJql(['ABC-1', 'WEB-2']), 'key in (ABC-1, WEB-2)');
  assert.equal(searchUrl('https://acme.atlassian.net', ['ABC-1', 'WEB-2']), 'https://acme.atlassian.net/issues/?jql=key%20in%20(ABC-1%2C%20WEB-2)');
});

test('normaliseJiraBase accepts what people paste', () => {
  assert.equal(normaliseJiraBase('acme.atlassian.net'), 'https://acme.atlassian.net');
  assert.equal(normaliseJiraBase(' https://acme.atlassian.net/ '), 'https://acme.atlassian.net');
  assert.equal(normaliseJiraBase('https://acme.atlassian.net/browse/ABC-1'), 'https://acme.atlassian.net');
  assert.equal(normaliseJiraBase('https://acme.atlassian.net/jira/software/projects/ABC/boards/1'), 'https://acme.atlassian.net');
  assert.equal(normaliseJiraBase('https://jira.acme.com/jira/browse/ABC-1'), 'https://jira.acme.com/jira');
  assert.equal(normaliseJiraBase('javascript:alert(1)'), '');
  assert.equal(normaliseJiraBase('ftp://acme.example.com'), '');
  assert.equal(normaliseJiraBase('acme'), '');
  assert.equal(normaliseJiraBase(''), '');
});

test('toMarkdown links keys, strips the key from the subject and defuses mentions', () => {
  const result = analyse([
    { sha: '2'.repeat(40), subject: 'Merge pull request #4 from acme/ABC-1-export', body: '', isMerge: true },
    { sha: '1'.repeat(40), subject: '[ABC-1] Add *export* for @sam <b>', body: '' },
    { sha: '0'.repeat(40), subject: 'feat(WEB-2): new | page', body: '' },
  ]);
  assert.equal(
    toMarkdown(result, { jiraBaseUrl: 'acme.atlassian.net' }),
    ['- [ABC-1](https://acme.atlassian.net/browse/ABC-1): Add \\*export\\* for @\u200bsam \\<b\\>', '- [WEB-2](https://acme.atlassian.net/browse/WEB-2): feat(WEB-2): new \\| page'].join('\n'),
  );
  assert.equal(toMarkdown(result, { subjects: false }), '- ABC-1\n- WEB-2');
  assert.equal(escapeMarkdown('a  b\nc'), 'a b c');
});

test('replaceSection appends once and replaces afterwards', () => {
  const first = releaseSection(analyse(parseLog('a1b2c3d ABC-1 one')));
  const body = replaceSection('Notes by hand.\n', first);
  assert.equal(body, `Notes by hand.\n\n${first}\n`);
  const second = releaseSection(analyse(parseLog('a1b2c3d ABC-1 one\nb1b2c3d ABC-2 two')));
  const again = replaceSection(`${body}\nFooter`, second);
  assert.equal(again, `Notes by hand.\n\n${second}\n\nFooter`);
  assert.equal(replaceSection('', first), `${first}\n`);
  assert.match(releaseSection(analyse([])), /No Jira tickets found/);
});

test('toSummary has the table, the JQL, the commits with no ticket and the optional Shipped line', () => {
  const result = analyse(parseLog('a1b2c3d ABC-1 one\nb1b2c3d typo\nc1b2c3d UTF-8 fix'));
  const summary = toSummary(result, { tag: 'api@1.2.0', previousTag: 'api@1.1.0' }, { jiraBaseUrl: 'acme.atlassian.net' });
  assert.match(summary, /### Release scope: `api@1\.2\.0`/);
  assert.match(summary, /`api@1\.1\.0` → `api@1\.2\.0` · 3 commits · 1 Jira ticket · 2 commits with no ticket/);
  assert.match(summary, /\| \[ABC-1\]\(https:\/\/acme\.atlassian\.net\/browse\/ABC-1\) \| 1 \| one \|/);
  assert.match(summary, /key in \(ABC-1\)/);
  assert.match(summary, /- `b1b2c3d` typo/);
  assert.match(summary, /Left out as not Jira projects: `UTF`/);
  assert.match(summary, /Shipped\]\(https:\/\/shipped-app\.dev\/\)/);
  assert.doesNotMatch(toSummary(result, { tag: 'v1' }, { mentionShipped: false }), /Shipped/);
  assert.match(toSummary(result, { tag: 'v1' }), /everything up to `v1` \(no earlier tag\)/);
});

test('globForTag works out the tag family', () => {
  assert.equal(globForTag('v1.5.0'), 'v*');
  assert.equal(globForTag('v1.5.0-rc1'), 'v*');
  assert.equal(globForTag('1.5.0'), '[0-9]*');
  assert.equal(globForTag('api@1.2.3'), 'api@*');
  assert.equal(globForTag('api2@1.0.0'), 'api2@*');
  assert.equal(globForTag('services/api/v1.2.0'), 'services/api/v*');
  assert.equal(globForTag('release-2026.12'), 'release-*');
  assert.equal(globForTag('v7'), 'v*');
  assert.equal(globForTag('latest'), '*');
});
