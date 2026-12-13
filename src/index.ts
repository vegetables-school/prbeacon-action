import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { audience, maxArchive, prPattern, repositoryIdPattern, validatePublication } from './protocol.js';
import type { Method, Publication } from './protocol.js';

type Pull = { number: number; state: string; head: { sha: string; ref: string; repo: { id: number } | null } };
type Run = {
  id: number;
  event: string; conclusion: string; head_sha: string; head_branch: string;
  head_repository: { id: number; owner: { login: string } } | null;
  pull_requests?: { number: number }[];
};
function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

async function json<T>(endpoint: URL, token: string, service: string): Promise<T> {
  const response = await fetch(endpoint, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`${service} returned HTTP ${response.status}`);
  return await response.json() as T;
}

async function identifyPr(run: Run, repository: string) {
  if (run.event !== 'pull_request' || run.conclusion !== 'success' || !run.head_repository ||
      !Number.isSafeInteger(run.head_repository.id)) {
    throw new Error('Expected a successful pull request build');
  }
  const base = `${required('GITHUB_API_URL')}/repos/${repository}`;
  const token = required('INPUT_GITHUB-TOKEN');
  const lookup = <T>(path: string) => json<T>(new URL(base + path), token, 'GitHub PR lookup');
  let candidates = run.pull_requests ?? [];
  if (!candidates.length) {
    const params = new URLSearchParams({ state: 'open', head: `${run.head_repository.owner.login}:${run.head_branch}`, per_page: '100' });
    candidates = (await lookup<Pull[]>(`/pulls?${params}`)).filter(({ head }) => head.sha === run.head_sha);
  }
  const numbers = [...new Set(candidates.map(({ number }) => number))];
  const [number] = numbers;
  if (numbers.length !== 1 || !Number.isSafeInteger(number) || !prPattern.test(String(number))) {
    throw new Error('GitHub did not associate this build with exactly one PR');
  }
  const { state, head } = await lookup<Pull>(`/pulls/${number}`);
  if (state !== 'open' || head.sha !== run.head_sha || head.repo?.id !== run.head_repository.id || head.ref !== run.head_branch) {
    throw new Error('This build no longer matches the head of an open PR');
  }
  return String(number);
}

type Artifact = { id: number; name: string; digest: string; size_in_bytes: number; expired: boolean };

async function fetchArtifact(repository: string, build: string, destination: string) {
  const base = `${required('GITHUB_API_URL')}/repos/${repository}/actions`;
  const token = required('INPUT_GITHUB-TOKEN');
  const { artifacts, total_count } = await json<{ artifacts: Artifact[]; total_count: number }>(
    new URL(`${base}/runs/${build}/artifacts?name=preview-site&per_page=2`), token, 'GitHub artifact lookup');
  const [artifact] = artifacts;
  if (total_count !== 1 || artifacts.length !== 1 || artifact.name !== 'preview-site' || artifact.expired !== false ||
      !Number.isSafeInteger(artifact.id) || artifact.id <= 0 || !/^sha256:[a-f0-9]{64}$/.test(artifact.digest) ||
      !Number.isSafeInteger(artifact.size_in_bytes) || artifact.size_in_bytes <= 0 || artifact.size_in_bytes > maxArchive) {
    throw new Error('Expected exactly one unexpired preview-site artifact with a GitHub SHA-256 digest');
  }
  const signal = AbortSignal.timeout(180_000);
  let response = await fetch(`${base}/artifacts/${artifact.id}/zip`, {
    headers: { Authorization: `Bearer ${token}` }, redirect: 'manual', signal,
  });
  if (response.status === 302) {
    const next = new URL(response.headers.get('location') ?? '');
    await response.body?.cancel();
    if (next.protocol !== 'https:' || next.username || next.password) throw new Error('Invalid GitHub artifact download URL');
    response = await fetch(next, { redirect: 'error', signal });
  }
  if (!response.ok || !response.body) throw new Error('Unable to download the GitHub artifact');
  const hash = createHash('sha256');
  let size = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      if (size > artifact.size_in_bytes) return done(new Error('Artifact exceeds the GitHub size'));
      hash.update(chunk);
      done(null, chunk);
    },
  });
  await pipeline(response.body, limit, createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
  const digest = hash.digest('hex');
  if (size !== artifact.size_in_bytes || artifact.digest !== `sha256:${digest}`) throw new Error('GitHub artifact digest or size mismatch');
  return { artifact: String(artifact.id), size, digest };
}

async function send(origin: URL, method: Method, repositoryId: string, publication: Publication, path: string,
  body: Buffer | string, size: number) {
  const oidc = new URL(required('ACTIONS_ID_TOKEN_REQUEST_URL'));
  oidc.searchParams.set('audience', audience(origin.origin, method, repositoryId, publication));
  const { value } = await json<{ value: string }>(oidc, required('ACTIONS_ID_TOKEN_REQUEST_TOKEN'), 'GitHub OIDC');
  if (!value || typeof value !== 'string') throw new Error('GitHub did not return an OIDC token');
  const headers = {
    Authorization: `Bearer ${value}`, 'Content-Length': size,
    'Content-Type': method === 'PUT' ? 'application/zip' : 'application/json',
    ...(method === 'PUT' ? { 'X-Preview-Digest': publication.digest, 'X-Preview-Build': publication.build, 'X-Preview-Artifact': publication.artifact } : {}),
  };
  return new Promise<string>((resolveResponse, reject) => {
    const outgoing = request(new URL(path, origin), { method, headers, signal: AbortSignal.timeout(180_000) });
    outgoing.once('error', reject);
    outgoing.once('response', async (response) => {
      const status = response.statusCode ?? 0;
      try {
        if (status < 200 || status >= 300) throw new Error(`${method} returned HTTP ${status}`);
        let length = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of response) {
          length += chunk.length;
          if (length > 2048) throw new Error('Publisher returned an oversized response');
          chunks.push(chunk);
        }
        resolveResponse(Buffer.concat(chunks).toString('utf8'));
      } catch (error) {
        response.destroy();
        reject(error);
      }
    });
    if (Buffer.isBuffer(body)) outgoing.end(body);
    else {
      const stream = createReadStream(body);
      stream.once('error', error => outgoing.destroy(error));
      outgoing.once('close', () => stream.destroy());
      stream.pipe(outgoing);
    }
  });
}

async function main() {
  const origin = new URL(required('INPUT_UPLOAD-URL'));
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('upload-url must be an HTTPS origin');
  }
  const repositoryId = required('GITHUB_REPOSITORY_ID');
  const repository = required('GITHUB_REPOSITORY');
  if (!repositoryIdPattern.test(repositoryId) || !/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error('GitHub returned invalid repository metadata');
  }
  const { workflow_run: run } = JSON.parse(await readFile(required('GITHUB_EVENT_PATH'), 'utf8')) as { workflow_run: Run };
  if (!Number.isSafeInteger(run?.id) || run.id <= 0) throw new Error('GitHub returned an invalid build run ID');
  const build = String(run.id);
  const pr = await identifyPr(run, repository);
  const upload = `${required('GITHUB_RUN_ID')}-${required('GITHUB_RUN_ATTEMPT')}`;
  const alias = process.env.INPUT_ALIAS || undefined;
  const temp = await mkdtemp(join(tmpdir(), 'prbeacon-upload-'));
  try {
    const path = join(temp, 'preview.zip');
    const { size, digest, artifact } = await fetchArtifact(repository, build, path);
    const publication = { pr, sha: run.head_sha, upload, digest, alias, build, artifact };
    validatePublication(publication, repositoryId);
    await send(origin, 'PUT', repositoryId, publication, `/incoming/${repositoryId}/${pr}/${publication.sha}/${upload}.zip`, path, size);
    const manifest = Buffer.from(JSON.stringify(publication));
    const { url } = JSON.parse(await send(origin, 'POST', repositoryId, publication, `/publish/${repositoryId}`, manifest, manifest.length)) as { url?: string };
    if (typeof url !== 'string' || !/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?\/?$/.test(url)) {
      throw new Error('Publisher returned an invalid preview URL');
    }
    await appendFile(required('GITHUB_OUTPUT'), `url=${url}\nsha=${publication.sha}\npr=${pr}\n`);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

main().catch(error => {
  const message = error instanceof Error ? error.message : 'Preview upload failed';
  console.error(message.replace(/[\r\n]+/g, ' '));
  process.exitCode = 1;
});
