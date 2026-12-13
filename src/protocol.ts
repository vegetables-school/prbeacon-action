import { createHash } from 'node:crypto';

export const repositoryIdPattern = /^[1-9][0-9]{0,19}$/;
export const prPattern = /^[1-9][0-9]{0,9}$/;
const shaPattern = /^[a-f0-9]{40}$/;
const uploadPattern = /^[1-9][0-9]{0,19}-[1-9][0-9]{0,8}$/;
const aliasPattern = /^[a-z0-9](?:[a-z0-9-]{0,14}[a-z0-9])?$/;
export const maxArchive = 100 * 1024 ** 2;

export type Publication = { pr: string; sha: string; upload: string; digest: string; build: string; artifact: string; alias?: string };
export type Method = 'PUT' | 'POST';

export function validatePublication(publication: Publication, repositoryId: string) {
  const { pr, sha, upload, digest, build, artifact, alias } = publication;
  if (!repositoryIdPattern.test(repositoryId) || !prPattern.test(pr) || !shaPattern.test(sha) ||
      !uploadPattern.test(upload) || !repositoryIdPattern.test(build) || !repositoryIdPattern.test(artifact) || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new Error('Invalid publication metadata');
  }
  if (alias !== undefined && (!aliasPattern.test(alias) || /^pr-[0-9]+$/.test(alias))) {
    throw new Error('Preview alias must be 1–16 lowercase letters, digits or hyphens, start and end with a letter or digit, and not use pr-<number>');
  }
}

export function audience(origin: string, method: Method, repositoryId: string, publication: Publication) {
  const { pr, sha, upload, digest, build, artifact, alias } = publication;
  let fingerprint = createHash('sha256').update([repositoryId, pr, sha, upload, digest, build, artifact].join('/')).digest('hex');
  if (method === 'POST' && alias !== undefined) {
    fingerprint = createHash('sha256').update(`${fingerprint}/${alias}`).digest('hex');
  }
  return `${origin}/preview/v2/${method.toLowerCase()}/${fingerprint}`;
}
