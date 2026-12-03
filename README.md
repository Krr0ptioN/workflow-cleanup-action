# Workflow Cleanup Action

A reusable TypeScript GitHub Action that removes completed workflow runs linked
to merged pull requests. It removes configured failed runs after merge and
successful runs after a retention period measured from the PR's `merged_at`
timestamp.

Deleting a workflow run also deletes its logs and artifacts. The action never
deletes runs unless their API response links them to a merged pull request.

## Usage

```yaml
name: Cleanup merged PR runs

on:
  pull_request:
    branches: [main]
    types: [closed]
  schedule:
    - cron: '17 4 * * *'

permissions:
  actions: write
  pull-requests: read

jobs:
  cleanup:
    if: github.event_name == 'schedule' || github.event.pull_request.merged == true
    runs-on: ubuntu-latest
    steps:
      - uses: Krr0ptioN/workflow-cleanup-action@v1.0.0
        with:
          token: ${{ github.token }}
          retention-days: 7
          dry-run: false
```

The `pull_request` event removes failed runs for that merged PR. The scheduled
event sweeps completed PR workflow runs, removes failed runs for merged PRs,
and removes successful runs once the PR has been merged for at least the
configured retention period. Use `dry-run: true` to preview eligible deletions.

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `token` | Required | Token with `actions: write` and `pull-requests: read` permissions. |
| `repository` | Current repository | Target repository in `owner/name` format. |
| `pull-request-number` | Inferred from PR events | Restrict the sweep to one PR. Useful for scheduled or manually dispatched runs. |
| `run-event` | `pull_request` | Workflow run event to inspect. |
| `delete-failed-runs` | `true` | Remove matching failed runs as soon as their PR is merged. |
| `failed-conclusions` | `failure,timed_out,startup_failure` | Comma-separated conclusions treated as failures. |
| `delete-successful-runs` | `true` | Remove successful runs after their PR's retention period. |
| `successful-conclusions` | `success` | Comma-separated conclusions eligible for success retention cleanup. |
| `retention-days` | `7` | Days after merge to retain successful runs. `0` makes them immediately eligible. |
| `max-runs-to-scan` | `1000` | Maximum completed runs to inspect in one invocation. GitHub limits a run search to 1,000 results. |
| `dry-run` | `false` | Report eligible runs without deleting them. |

## Outputs

| Output | Description |
| --- | --- |
| `runs-scanned` | Completed runs inspected. |
| `runs-eligible` | Runs matching the cleanup policy. |
| `runs-deleted` | Runs successfully deleted. |
| `runs-failed-to-delete` | Eligible runs that could not be deleted. |

## Permissions and safety

The calling workflow needs `actions: write` to delete runs and `pull-requests:
read` to verify each linked PR's merge time. For cross-repository cleanup, the
token must also have access to the target repository.

The action only queries completed runs for `run-event`, then checks the run's
`pull_requests` links and confirms the PR is merged. It never deletes runs for
open or unmerged PRs. Failed conclusions are removed immediately after merge;
successful conclusions become eligible at `merged_at + retention-days`.

## Development

Requirements: Node.js 24 and npm.

```sh
npm ci
npm run check
npm run build
```

The committed `dist/index.js` bundles the runtime dependencies so workflows do
not need to install packages when the action runs. Source code is in `src/`.

Releases use semantic version tags such as `v1.0.0`. For supply-chain
reproducibility, consumers can pin `uses:` to the full commit SHA for a release.

## License

MIT. See [LICENSE](LICENSE).
