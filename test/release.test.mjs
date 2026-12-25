import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'release-scope.mjs');
const baseEnv = () => ({
  PATH: process.env.PATH,
  HOME: tmpdir(),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
});

function makeRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'release-scope-rel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: baseEnv() });
  git('init', '-q', '-b', 'main');
  for (const [i, msg] of ['ABC-1 base', 'ABC-2 feature', 'typo'].entries()) {
    writeFileSync(join(dir, 'f.txt'), `${i}\n`);
    git('add', '-A');
    git('commit', '-q', '-m', msg);
    if (i === 0) git('tag', 'v1.0.0');
  }
  git('tag', 'v1.1.0');
  return dir;
}

// A stand-in for the GitHub REST API. `releases` is what the repository has; requests are recorded.
async function fakeGitHub(t, releases) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
      const send = (status, json) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(json));
      };
      const byTag = /^\/repos\/acme\/api\/releases\/tags\/(.+)$/.exec(req.url);
      const byId = /^\/repos\/acme\/api\/releases\/(\d+)$/.exec(req.url);
      if (req.method === 'GET' && byTag) {
        const found = releases.find((r) => !r.draft && r.tag_name === decodeURIComponent(byTag[1]));
        return found ? send(200, found) : send(404, { message: 'Not Found' });
      }
      if (req.method === 'GET' && req.url.startsWith('/repos/acme/api/releases?')) return send(200, releases);
      if (req.method === 'PATCH' && byId) {
        const found = releases.find((r) => r.id === Number(byId[1]));
        if (!found) return send(404, { message: 'Not Found' });
        if (found.readOnly) return send(403, { message: 'Resource not accessible by integration' });
        found.body = JSON.parse(body).body;
        return send(200, found);
      }
      return send(500, { message: 'unexpected request' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}

function run(dir, api, extra = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, '--tag', 'v1.1.0', '--update-release', '--jira-base-url', 'acme.atlassian.net'], {
      cwd: dir,
      env: { ...baseEnv(), GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'acme/api', GITHUB_API_URL: api, 'INPUT_GITHUB-TOKEN': 'test-token', ...extra },
    });
    let stderr = '';
    child.stderr.on('data', (c) => (stderr += c));
    child.stdout.resume();
    child.on('close', (status) => resolve({ status, stderr }));
  });
}

test('update-release adds the ticket list to a published release and replaces it on the next run', async (t) => {
  const dir = makeRepo(t);
  const releases = [{ id: 7, tag_name: 'v1.1.0', draft: false, body: 'Written by hand.' }];
  const api = await fakeGitHub(t, releases);

  let res = await run(dir, api.url);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(
    releases[0].body,
    'Written by hand.\n\n<!-- release-scope:start -->\n### Jira tickets\n\n- [ABC-2](https://acme.atlassian.net/browse/ABC-2): feature\n<!-- release-scope:end -->\n',
  );
  assert.ok(api.seen.every((r) => r.auth === 'Bearer test-token'));
  assert.doesNotMatch(releases[0].body, /Shipped|shipped-app/);

  // A second run changes nothing, so it does not write.
  const before = api.seen.length;
  res = await run(dir, api.url);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(api.seen.slice(before).map((r) => r.method), ['GET']);
});

test('update-release finds a draft release, and reports problems without failing the job', async (t) => {
  const dir = makeRepo(t);
  const releases = [{ id: 9, tag_name: 'v1.1.0', draft: true, body: '' }];
  const api = await fakeGitHub(t, releases);
  let res = await run(dir, api.url);
  assert.equal(res.status, 0, res.stderr);
  assert.match(releases[0].body, /^<!-- release-scope:start -->\n### Jira tickets\n\n- \[ABC-2\]/);

  releases[0] = { id: 9, tag_name: 'v1.1.0', draft: false, body: '', readOnly: true };
  res = await run(dir, api.url);
  assert.equal(res.status, 0);
  assert.match(res.stderr, /::warning title=release-scope::could not update the release for v1\.1\.0 \(HTTP 403\)\. The job needs "permissions: contents: write"/);

  releases.length = 0;
  res = await run(dir, api.url);
  assert.equal(res.status, 0);
  assert.match(res.stderr, /::notice title=release-scope::no GitHub Release exists for v1\.1\.0 yet/);

  res = await run(dir, 'http://127.0.0.1:9', {}); // nothing listens there
  assert.equal(res.status, 0);
  assert.match(res.stderr, /::warning title=release-scope::could not update the release for v1\.1\.0/);

  res = await run(dir, api.url, { 'INPUT_GITHUB-TOKEN': '' });
  assert.equal(res.status, 0);
  assert.match(res.stderr, /update-release needs GITHUB_REPOSITORY and a token/);
});
