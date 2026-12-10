# PRBeacon Action

Uploads a static GitHub pull request preview to a [PRBeacon HTTPS preview server](https://github.com/vegetables-school/prbeacon). Run it in a default-branch `workflow_run` publisher with `id-token: write` and `pull-requests: read`. Pass the downloaded artifact directory as `directory`, the preview server's HTTPS upload origin as `upload-url`, and `${{ github.token }}` as `github-token`. The artifact must contain `index.html` at its root.

Set the upload origin in the calling repository as the `PREVIEW_UPLOAD_URL` Actions variable. Pin the action to the full commit SHA. The action returns the preview URL, commit SHA, and PR number.

The optional `alias` input is a 1–16 character lowercase label for the first publication of a PR. Keep the same alias on subsequent runs. The default label is `pr-<number>`.

The action accepts only static files and directories. The upload limit is 100 MiB, with a 300 MiB expanded size and 5,000 entry limit. Preview scripts run in visitors' browsers.

The Action runs on Node 24 using the checked-in JavaScript bundle. For development, run `npm ci`, `npm run typecheck` and `npm run build` from the repository root.
