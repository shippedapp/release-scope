import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'release-scope.mjs');

// Environment for git and the tool: no user or system git config, fixed identity, no CI variables.
function cleanEnv(extra = {}) {
  const env = { PATH: process.env.PATH, HOME: tmpdir(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  Object.assign(env, { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' });
  return Object.assign(env, extra);
}

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'release-scope-test-'));
  let clock = 1_700_000_000;
  const git = (...args) => {
    clock += 60;
    const date = `${clock} +0000`;
    return execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: cleanEnv({ GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }) }).trim();
  };
  git('init', '-q', '-b', 'main');
  let n = 0;
  const commit = (message, file = 'file.txt') => {
    n += 1;
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), `${n}\n`);
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const run = (args, env = {}) => {
    const res = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8', env: cleanEnv(env) });
    return { status: res.status, stdout: res.stdout, stderr: res.stderr };
  };
  const json = (args, env) => {
    const res = run([...args, '--format', 'json'], env);
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  return { dir, git, commit, run, json, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('a linear history: the range is previous tag to tag', (t) => {
  const r = repo();
  t.after(r.cleanup);
  r.commit('ABC-1 first');
  r.git('tag', 'v1.0.0');
  r.commit('ABC-2 second');
  r.commit('typo');
  r.commit('ABC-3 third\n\nAlso closes WEB-9 and mentions UTF-8.');
  r.git('tag', '-a', 'v1.1.0', '-m', 'v1.1.0');

  const first = r.json(['--tag', 'v1.0.0']);
  assert.equal(first.previousTag, null);
  assert.deepEqual(first.keys, ['ABC-1']);

  const out = r.json(['--tag', 'v1.1.0']);
  assert.equal(out.previousTag, 'v1.0.0');
  assert.equal(out.tagGlob, 'v*');
  assert.deepEqual(out.keys, ['ABC-2', 'ABC-3', 'WEB-9']);
  assert.equal(out.jql, 'key in (ABC-2, ABC-3, WEB-9)');
  assert.deepEqual(out.unlinked.map((c) => c.subject), ['typo']);
  assert.deepEqual(out.ignoredProjects, ['UTF']);
  assert.equal(out.commitCount, 3);

  // With no --tag the tag at HEAD is used.
  assert.deepEqual(r.json([]).keys, out.keys);
  assert.equal(r.run(['--tag', 'v1.1.0', '--format', 'keys']).stdout, 'ABC-2\nABC-3\nWEB-9\n');
  assert.equal(r.run(['--tag', 'v1.1.0', '--format', 'jql']).stdout, 'key in (ABC-2, ABC-3, WEB-9)\n');
  assert.match(r.run(['--tag', 'v1.1.0', '--format', 'markdown', '--jira-base-url', 'acme.atlassian.net']).stdout, /^- \[ABC-2\]\(https:\/\/acme\.atlassian\.net\/browse\/ABC-2\): second\n/);
  assert.match(r.run(['--tag', 'v1.1.0']).stdout, /tag v1\.1\.0, previous tag v1\.0\.0, 3 commit\(s\)[\s\S]*JQL: key in \(ABC-2, ABC-3, WEB-9\)[\s\S]*1 commit\(s\) with no ticket/);
});

test('a hotfix tagged after the next release only contains the hotfix', (t) => {
  const r = repo();
  t.after(r.cleanup);
  r.commit('ABC-1 base');
  r.git('tag', 'v1.0.0');
  r.commit('ABC-2 feature');
  r.git('tag', 'v1.1.0');
  r.git('checkout', '-q', '-b', 'hotfix/1.0', 'v1.0.0');
  r.commit('ABC-3 hotfix', 'hotfix.txt');
  r.git('tag', 'v1.0.1'); // created last, but it is not the newest version

  const hotfix = r.json(['--tag', 'v1.0.1']);
  assert.equal(hotfix.previousTag, 'v1.0.0');
  assert.deepEqual(hotfix.keys, ['ABC-3']);

  const feature = r.json(['--tag', 'v1.1.0']);
  assert.equal(feature.previousTag, 'v1.0.0');
  assert.deepEqual(feature.keys, ['ABC-2']);
});

test('after the hotfix is merged back, the next release does not repeat earlier tickets', (t) => {
  const r = repo();
  t.after(r.cleanup);
  r.commit('ABC-1 base');
  r.git('tag', 'v1.0.0');
  r.commit('ABC-2 feature');
  r.commit('ABC-4 another feature', 'b.txt');
  r.git('tag', 'v1.1.0');
  r.git('checkout', '-q', '-b', 'hotfix/1.0', 'v1.0.0');
  r.commit('ABC-3 hotfix', 'hotfix.txt');
  r.git('tag', 'v1.0.1');
  r.git('checkout', '-q', 'main');
  r.git('merge', '-q', '--no-ff', '-m', "Merge branch 'hotfix/1.0'", 'hotfix/1.0');
  r.commit('ABC-5 next', 'c.txt');
  r.git('tag', 'v1.2.0');

  // Both v1.1.0 and v1.0.1 are in the history of v1.2.0. Whichever is named as "previous",
  // ABC-2, ABC-3 and ABC-4 already shipped and must not show up again.
  const out = r.json(['--tag', 'v1.2.0']);
  assert.deepEqual(out.keys, ['ABC-5']);
  assert.ok(['v1.1.0', 'v1.0.1'].includes(out.previousTag));
  assert.deepEqual(out.unlinked, []); // the merge commit is not listed as "no ticket"

  // An explicit previous tag is a plain two-tag range.
  assert.deepEqual(r.json(['--tag', 'v1.2.0', '--previous-tag', 'v1.0.1']).keys, ['ABC-2', 'ABC-4', 'ABC-5']);
});

test('a tag on a merge commit finds the earlier tag on the merged side', (t) => {
  const r = repo();
  t.after(r.cleanup);
  r.commit('ABC-1 base');
  r.git('checkout', '-q', '-b', 'release');
  r.commit('ABC-2 on release', 'r.txt');
  r.git('tag', 'v1.0.0');
  r.git('checkout', '-q', 'main');
  r.commit('ABC-3 on main', 'm.txt');
  r.git('merge', '-q', '--no-ff', '-m', "Merge branch 'release'", 'release');
  r.git('tag', 'v1.1.0');

  const out = r.json(['--tag', 'v1.1.0']);
  assert.equal(out.previousTag, 'v1.0.0');
  assert.deepEqual(out.keys, ['ABC-3']);
});

test('monorepo: per-component tags and path filters', (t) => {
  const r = repo();
  t.after(r.cleanup);
  r.commit('API-1 api start', 'services/api/a.txt');
  r.git('tag', 'api@1.0.0');
  r.commit('WEB-1 web start', 'services/web/a.txt');
  r.git('tag', 'web@1.0.0');
  r.commit('API-2 api change', 'services/api/b.txt');
  r.commit('WEB-2 web change', 'services/web/b.txt');
  r.git('tag', 'web@1.1.0');
  r.commit('API-3 api again', 'services/api/c.txt');
  r.git('tag', 'api@1.1.0');

  const all = r.json(['--tag', 'api@1.1.0']);
  assert.equal(all.tagGlob, 'api@*');
  assert.equal(all.previousTag, 'api@1.0.0');
  assert.deepEqual(all.keys, ['API-2', 'API-3', 'WEB-1', 'WEB-2']);

  const api = r.json(['--tag', 'api@1.1.0', '--paths', 'services/api']);
  assert.deepEqual(api.keys, ['API-2', 'API-3']);
  assert.equal(api.commitCount, 2);

  const web = r.json(['--tag', 'web@1.1.0', '--paths', 'services/web docs']);
  assert.equal(web.previousTag, 'web@1.0.0');
  assert.deepEqual(web.keys, ['WEB-2']);
});

test('pre-release tags: used as the base by default, skipped on request', (t) => {
  const r = repo();
  t.after(r.cleanup);
  r.commit('ABC-1 base');
  r.git('tag', 'v1.0.0');
  r.commit('ABC-2 feature');
  r.git('tag', 'v1.1.0-rc1');
  r.commit('ABC-3 fix found in rc');
  r.git('tag', 'v1.1.0-rc2');
  r.git('tag', 'v1.1.0'); // the release candidate is promoted without a new commit

  const sinceRc = r.json(['--tag', 'v1.1.0']);
  assert.equal(sinceRc.previousTag, 'v1.1.0-rc1');
  assert.deepEqual(sinceRc.keys, ['ABC-3']);

  const full = r.json(['--tag', 'v1.1.0', '--skip-prerelease-base']);
  assert.equal(full.previousTag, 'v1.0.0');
  assert.deepEqual(full.keys, ['ABC-2', 'ABC-3']);
});

test('options: project lists, lower-case keys and the commit limit', (t) => {
  const r = repo();
  t.after(r.cleanup);
  r.commit('ABC-1 one, web-2 two, ES-6 modules');
  r.commit('OPS-4 four');
  r.git('tag', '2026.12.1');

  assert.equal(r.json([]).tagGlob, '[0-9]*');
  assert.deepEqual(r.json([]).keys, ['ABC-1', 'OPS-4']);
  assert.deepEqual(r.json(['--case-insensitive']).keys, ['ABC-1', 'OPS-4', 'WEB-2']);
  assert.deepEqual(r.json(['--ignore-projects', 'none']).keys, ['ABC-1', 'ES-6', 'OPS-4']);
  assert.deepEqual(r.json(['--ignore-projects=OPS,abc']).keys, ['ES-6']);
  assert.deepEqual(r.json(['--projects', 'OPS ES']).keys, ['ES-6', 'OPS-4']);
  const limited = r.json(['--max-commits', '1']);
  assert.equal(limited.truncated, true);
  assert.deepEqual(limited.keys, ['OPS-4']);
});

test('GitHub Actions: inputs from the environment, outputs and the job summary', (t) => {
  const r = repo();
  t.after(r.cleanup);
  r.commit('ABC-1 base');
  r.git('tag', 'v1.0.0');
  r.commit('ABC-2 add @someone to owners');
  r.commit('Revert "ABC-7 risky change"\n\nThis reverts commit 1234567890abcdef1234567890abcdef12345678.');
  r.git('tag', 'v1.1.0');
  const output = join(r.dir, '..', `out-${process.pid}-${Date.now()}`);
  const summary = `${output}.md`;
  writeFileSync(output, '');
  writeFileSync(summary, '');
  t.after(() => {
    rmSync(output, { force: true });
    rmSync(summary, { force: true });
  });
  r.git('checkout', '-q', '--detach', 'v1.0.0'); // the tag comes from the environment, not from HEAD

  const res = r.run([], {
    GITHUB_ACTIONS: 'true',
    GITHUB_REF_TYPE: 'tag',
    GITHUB_REF_NAME: 'v1.1.0',
    GITHUB_OUTPUT: output,
    GITHUB_STEP_SUMMARY: summary,
    'INPUT_JIRA-BASE-URL': 'https://acme.atlassian.net/',
    'INPUT_MENTION-SHIPPED': 'false',
    'INPUT_TAG-GLOB': '',
    'INPUT_UPDATE-RELEASE': 'false',
  });
  assert.equal(res.status, 0, res.stderr);

  const outputs = {};
  for (const m of readFileSync(output, 'utf8').matchAll(/^([\w-]+)<<(rs_[\w-]+)\n([\s\S]*?)\n\2$/gm)) outputs[m[1]] = m[3];
  assert.equal(outputs.tag, 'v1.1.0');
  assert.equal(outputs['previous-tag'], 'v1.0.0');
  assert.equal(outputs.keys, 'ABC-2 ABC-7');
  assert.equal(outputs['keys-csv'], 'ABC-2,ABC-7');
  assert.equal(outputs.count, '2');
  assert.equal(outputs.jql, 'key in (ABC-2, ABC-7)');
  assert.equal(outputs['jql-url'], 'https://acme.atlassian.net/issues/?jql=key%20in%20(ABC-2%2C%20ABC-7)');
  assert.equal(outputs['commit-count'], '2');
  assert.equal(outputs['unlinked-count'], '0');
  assert.equal(outputs['reverted-keys'], 'ABC-7');
  assert.match(outputs.markdown, /^- \[ABC-2\]\(https:\/\/acme\.atlassian\.net\/browse\/ABC-2\): add @\u200bsomeone to owners$/m);

  const md = readFileSync(summary, 'utf8');
  assert.match(md, /### Release scope: `v1\.1\.0`/);
  assert.match(md, /`v1\.0\.0` → `v1\.1\.0` · 2 commits · 2 Jira tickets · 0 commits with no ticket/);
  assert.doesNotMatch(md, /Shipped/);

  // The Shipped line is on by default, and only in the summary.
  writeFileSync(summary, '');
  r.run([], { GITHUB_ACTIONS: 'true', GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v1.1.0', GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary });
  assert.match(readFileSync(summary, 'utf8'), /Shipped\]\(https:\/\/shipped-app\.dev\/\)/);
  assert.doesNotMatch(readFileSync(output, 'utf8'), /Shipped|shipped-app/);
});

test('configuration errors exit with 2 and say why', (t) => {
  const r = repo();
  t.after(r.cleanup);
  r.commit('ABC-1 base');
  for (const [args, pattern] of [
    [['--tag', 'v9.9.9'], /tag 'v9\.9\.9' does not exist/],
    [[], /no tag given and none found at HEAD/],
    [['--nope'], /unknown option: --nope/],
    [['--tag'], /--tag needs a value/],
    [['--format', 'xml'], /--format must be/],
    [['--max-commits', '0'], /--max-commits must be/],
    [['--jira-base-url', 'javascript:alert(1)'], /not a web address/],
  ]) {
    const res = r.run(args);
    assert.equal(res.status, 2, `${args.join(' ')}: ${res.stderr}`);
    assert.match(res.stderr, pattern);
  }
  r.git('tag', 'v1.0.0');
  assert.match(r.run(['--tag', 'v1.0.0', '--previous-tag', 'v0.0.1']).stderr, /previous tag 'v0\.0\.1' does not exist/);
  assert.equal(r.run(['--version']).stdout.trim(), '1.0.0');
  assert.match(r.run(['--help']).stdout, /Usage: release-scope\.mjs/);

  const outside = mkdtempSync(join(tmpdir(), 'release-scope-nogit-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const res = spawnSync(process.execPath, [CLI, '--tag', 'v1'], { cwd: outside, encoding: 'utf8', env: cleanEnv({ GIT_CEILING_DIRECTORIES: tmpdir() }) });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /not inside a git repository/);
});

test('a shallow clone is deepened before the range is computed', (t) => {
  const r = repo();
  t.after(r.cleanup);
  r.commit('ABC-1 base');
  r.git('tag', 'v1.0.0');
  r.commit('ABC-2 two');
  r.commit('ABC-3 three');
  r.git('tag', 'v1.1.0');
  const clone = mkdtempSync(join(tmpdir(), 'release-scope-shallow-'));
  t.after(() => rmSync(clone, { recursive: true, force: true }));
  execFileSync('git', ['clone', '-q', '--depth', '1', '--branch', 'v1.1.0', `file://${r.dir}`, clone], { env: cleanEnv(), stdio: 'ignore' });
  const res = spawnSync(process.execPath, [CLI, '--tag', 'v1.1.0', '--format', 'json'], { cwd: clone, encoding: 'utf8', env: cleanEnv() });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.previousTag, 'v1.0.0');
  assert.deepEqual(out.keys, ['ABC-2', 'ABC-3']);
  assert.equal(out.truncated, false);
});
