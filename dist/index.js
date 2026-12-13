"use strict";

// src/index.ts
var import_node_crypto2 = require("node:crypto");
var import_node_fs = require("node:fs");
var import_promises = require("node:fs/promises");
var import_node_https = require("node:https");
var import_node_os = require("node:os");
var import_node_path = require("node:path");
var import_node_stream = require("node:stream");
var import_promises2 = require("node:stream/promises");

// src/protocol.ts
var import_node_crypto = require("node:crypto");
var repositoryIdPattern = /^[1-9][0-9]{0,19}$/;
var prPattern = /^[1-9][0-9]{0,9}$/;
var shaPattern = /^[a-f0-9]{40}$/;
var uploadPattern = /^[1-9][0-9]{0,19}-[1-9][0-9]{0,8}$/;
var aliasPattern = /^[a-z0-9](?:[a-z0-9-]{0,14}[a-z0-9])?$/;
var maxArchive = 100 * 1024 ** 2;
function validatePublication(publication, repositoryId) {
  const { pr, sha, upload, digest, build, artifact, alias } = publication;
  if (!repositoryIdPattern.test(repositoryId) || !prPattern.test(pr) || !shaPattern.test(sha) || !uploadPattern.test(upload) || !repositoryIdPattern.test(build) || !repositoryIdPattern.test(artifact) || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new Error("Invalid publication metadata");
  }
  if (alias !== void 0 && (!aliasPattern.test(alias) || /^pr-[0-9]+$/.test(alias))) {
    throw new Error("Preview alias must be 1\u201316 lowercase letters, digits or hyphens, start and end with a letter or digit, and not use pr-<number>");
  }
}
function audience(origin, method, repositoryId, publication) {
  const { pr, sha, upload, digest, build, artifact, alias } = publication;
  let fingerprint = (0, import_node_crypto.createHash)("sha256").update([repositoryId, pr, sha, upload, digest, build, artifact].join("/")).digest("hex");
  if (method === "POST" && alias !== void 0) {
    fingerprint = (0, import_node_crypto.createHash)("sha256").update(`${fingerprint}/${alias}`).digest("hex");
  }
  return `${origin}/preview/v2/${method.toLowerCase()}/${fingerprint}`;
}

// src/index.ts
function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}
async function json(endpoint, token, service) {
  const response = await fetch(endpoint, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(2e4)
  });
  if (!response.ok) throw new Error(`${service} returned HTTP ${response.status}`);
  return await response.json();
}
async function identifyPr(run, repository) {
  if (run.event !== "pull_request" || run.conclusion !== "success" || !run.head_repository || !Number.isSafeInteger(run.head_repository.id)) {
    throw new Error("Expected a successful pull request build");
  }
  const base = `${required("GITHUB_API_URL")}/repos/${repository}`;
  const token = required("INPUT_GITHUB-TOKEN");
  const lookup = (path) => json(new URL(base + path), token, "GitHub PR lookup");
  let candidates = run.pull_requests ?? [];
  if (!candidates.length) {
    const params = new URLSearchParams({ state: "open", head: `${run.head_repository.owner.login}:${run.head_branch}`, per_page: "100" });
    candidates = (await lookup(`/pulls?${params}`)).filter(({ head: head2 }) => head2.sha === run.head_sha);
  }
  const numbers = [...new Set(candidates.map(({ number: number2 }) => number2))];
  const [number] = numbers;
  if (numbers.length !== 1 || !Number.isSafeInteger(number) || !prPattern.test(String(number))) {
    throw new Error("GitHub did not associate this build with exactly one PR");
  }
  const { state, head } = await lookup(`/pulls/${number}`);
  if (state !== "open" || head.sha !== run.head_sha || head.repo?.id !== run.head_repository.id || head.ref !== run.head_branch) {
    throw new Error("This build no longer matches the head of an open PR");
  }
  return String(number);
}
async function fetchArtifact(repository, build, destination) {
  const base = `${required("GITHUB_API_URL")}/repos/${repository}/actions`;
  const token = required("INPUT_GITHUB-TOKEN");
  const { artifacts, total_count } = await json(
    new URL(`${base}/runs/${build}/artifacts?name=preview-site&per_page=2`),
    token,
    "GitHub artifact lookup"
  );
  const [artifact] = artifacts;
  if (total_count !== 1 || artifacts.length !== 1 || artifact.name !== "preview-site" || artifact.expired !== false || !Number.isSafeInteger(artifact.id) || artifact.id <= 0 || !/^sha256:[a-f0-9]{64}$/.test(artifact.digest) || !Number.isSafeInteger(artifact.size_in_bytes) || artifact.size_in_bytes <= 0 || artifact.size_in_bytes > maxArchive) {
    throw new Error("Expected exactly one unexpired preview-site artifact with a GitHub SHA-256 digest");
  }
  const signal = AbortSignal.timeout(18e4);
  let response = await fetch(`${base}/artifacts/${artifact.id}/zip`, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "manual",
    signal
  });
  if (response.status === 302) {
    const next = new URL(response.headers.get("location") ?? "");
    await response.body?.cancel();
    if (next.protocol !== "https:" || next.username || next.password) throw new Error("Invalid GitHub artifact download URL");
    response = await fetch(next, { redirect: "error", signal });
  }
  if (!response.ok || !response.body) throw new Error("Unable to download the GitHub artifact");
  const hash = (0, import_node_crypto2.createHash)("sha256");
  let size = 0;
  const limit = new import_node_stream.Transform({
    transform(chunk, _encoding, done) {
      size += chunk.length;
      if (size > artifact.size_in_bytes) return done(new Error("Artifact exceeds the GitHub size"));
      hash.update(chunk);
      done(null, chunk);
    }
  });
  await (0, import_promises2.pipeline)(response.body, limit, (0, import_node_fs.createWriteStream)(destination, { flags: "wx", mode: 384 }));
  const digest = hash.digest("hex");
  if (size !== artifact.size_in_bytes || artifact.digest !== `sha256:${digest}`) throw new Error("GitHub artifact digest or size mismatch");
  return { artifact: String(artifact.id), size, digest };
}
async function send(origin, method, repositoryId, publication, path, body, size) {
  const oidc = new URL(required("ACTIONS_ID_TOKEN_REQUEST_URL"));
  oidc.searchParams.set("audience", audience(origin.origin, method, repositoryId, publication));
  const { value } = await json(oidc, required("ACTIONS_ID_TOKEN_REQUEST_TOKEN"), "GitHub OIDC");
  if (!value || typeof value !== "string") throw new Error("GitHub did not return an OIDC token");
  const headers = {
    Authorization: `Bearer ${value}`,
    "Content-Length": size,
    "Content-Type": method === "PUT" ? "application/zip" : "application/json",
    ...method === "PUT" ? { "X-Preview-Digest": publication.digest, "X-Preview-Build": publication.build, "X-Preview-Artifact": publication.artifact } : {}
  };
  return new Promise((resolveResponse, reject) => {
    const outgoing = (0, import_node_https.request)(new URL(path, origin), { method, headers, signal: AbortSignal.timeout(18e4) });
    outgoing.once("error", reject);
    outgoing.once("response", async (response) => {
      const status = response.statusCode ?? 0;
      try {
        if (status < 200 || status >= 300) throw new Error(`${method} returned HTTP ${status}`);
        let length = 0;
        const chunks = [];
        for await (const chunk of response) {
          length += chunk.length;
          if (length > 2048) throw new Error("Publisher returned an oversized response");
          chunks.push(chunk);
        }
        resolveResponse(Buffer.concat(chunks).toString("utf8"));
      } catch (error) {
        response.destroy();
        reject(error);
      }
    });
    if (Buffer.isBuffer(body)) outgoing.end(body);
    else {
      const stream = (0, import_node_fs.createReadStream)(body);
      stream.once("error", (error) => outgoing.destroy(error));
      outgoing.once("close", () => stream.destroy());
      stream.pipe(outgoing);
    }
  });
}
async function main() {
  const origin = new URL(required("INPUT_UPLOAD-URL"));
  if (origin.protocol !== "https:" || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
    throw new Error("upload-url must be an HTTPS origin");
  }
  const repositoryId = required("GITHUB_REPOSITORY_ID");
  const repository = required("GITHUB_REPOSITORY");
  if (!repositoryIdPattern.test(repositoryId) || !/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error("GitHub returned invalid repository metadata");
  }
  const { workflow_run: run } = JSON.parse(await (0, import_promises.readFile)(required("GITHUB_EVENT_PATH"), "utf8"));
  if (!Number.isSafeInteger(run?.id) || run.id <= 0) throw new Error("GitHub returned an invalid build run ID");
  const build = String(run.id);
  const pr = await identifyPr(run, repository);
  const upload = `${required("GITHUB_RUN_ID")}-${required("GITHUB_RUN_ATTEMPT")}`;
  const alias = process.env.INPUT_ALIAS || void 0;
  const temp = await (0, import_promises.mkdtemp)((0, import_node_path.join)((0, import_node_os.tmpdir)(), "prbeacon-upload-"));
  try {
    const path = (0, import_node_path.join)(temp, "preview.zip");
    const { size, digest, artifact } = await fetchArtifact(repository, build, path);
    const publication = { pr, sha: run.head_sha, upload, digest, alias, build, artifact };
    validatePublication(publication, repositoryId);
    await send(origin, "PUT", repositoryId, publication, `/incoming/${repositoryId}/${pr}/${publication.sha}/${upload}.zip`, path, size);
    const manifest = Buffer.from(JSON.stringify(publication));
    const { url } = JSON.parse(await send(origin, "POST", repositoryId, publication, `/publish/${repositoryId}`, manifest, manifest.length));
    if (typeof url !== "string" || !/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?\/?$/.test(url)) {
      throw new Error("Publisher returned an invalid preview URL");
    }
    await (0, import_promises.appendFile)(required("GITHUB_OUTPUT"), `url=${url}
sha=${publication.sha}
pr=${pr}
`);
  } finally {
    await (0, import_promises.rm)(temp, { recursive: true, force: true });
  }
}
main().catch((error) => {
  const message = error instanceof Error ? error.message : "Preview upload failed";
  console.error(message.replace(/[\r\n]+/g, " "));
  process.exitCode = 1;
});
