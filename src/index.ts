import * as core from '@actions/core';
import * as github from '@actions/github';

type Octokit = ReturnType<typeof github.getOctokit>;

interface PullRequestEvent {
  action?: string;
  pull_request?: {
    number?: number;
    merged?: boolean;
    merged_at?: string | null;
  };
}

interface WorkflowRun {
  id: number;
  name: string;
  conclusion: string | null;
  pull_requests?: Array<{ number: number }>;
}

interface PullRequestInfo {
  number: number;
  merged_at: string | null;
}

interface CleanupOptions {
  deleteFailedRuns: boolean;
  failedConclusions: Set<string>;
  deleteSuccessfulRuns: boolean;
  successfulConclusions: Set<string>;
  retentionDays: number;
  maxRunsToScan: number;
  dryRun: boolean;
  pullRequestNumber?: number;
  runEvent: string;
}

function parsePositiveInteger(name: string, value: string, allowZero = false): number {
  const parsed = Number(value);
  const minimum = allowZero ? 0 : 1;
  if (!Number.isInteger(parsed) || parsed < minimum) {
    throw new Error(`Input "${name}" must be an integer greater than or equal to ${minimum}.`);
  }
  return parsed;
}

function parseListInput(name: string, fallback: string): Set<string> {
  const value = core.getInput(name) || fallback;
  return new Set(
    value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  );
}

function readOptions(): CleanupOptions {
  const pullRequestInput = core.getInput('pull-request-number');
  const maxRunsToScan = parsePositiveInteger(
    'max-runs-to-scan',
    core.getInput('max-runs-to-scan') || '1000',
  );

  if (maxRunsToScan > 1000) {
    throw new Error('Input "max-runs-to-scan" cannot exceed GitHub’s 1000-run API result limit.');
  }

  return {
    deleteFailedRuns: core.getBooleanInput('delete-failed-runs'),
    failedConclusions: parseListInput(
      'failed-conclusions',
      'failure,timed_out,startup_failure',
    ),
    deleteSuccessfulRuns: core.getBooleanInput('delete-successful-runs'),
    successfulConclusions: parseListInput('successful-conclusions', 'success'),
    retentionDays: parsePositiveInteger(
      'retention-days',
      core.getInput('retention-days') || '7',
      true,
    ),
    maxRunsToScan,
    dryRun: core.getBooleanInput('dry-run'),
    pullRequestNumber: pullRequestInput
      ? parsePositiveInteger('pull-request-number', pullRequestInput)
      : undefined,
    runEvent: core.getInput('run-event') || 'pull_request',
  };
}

function parseRepository(value: string): { owner: string; repo: string } {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(value);
  if (!match) {
    throw new Error(`Repository must use owner/name format; received "${value}".`);
  }
  return { owner: match[1], repo: match[2] };
}

function eventPullRequest(): PullRequestInfo | undefined {
  const payload = github.context.payload as PullRequestEvent;
  const pullRequest = payload.pull_request;
  if (!pullRequest?.number) return undefined;
  return {
    number: pullRequest.number,
    merged_at: pullRequest.merged_at ?? null,
  };
}

async function getPullRequest(
  octokit: Octokit,
  owner: string,
  repo: string,
  number: number,
  cache: Map<number, PullRequestInfo>,
): Promise<PullRequestInfo> {
  const cached = cache.get(number);
  if (cached) return cached;

  const response = await octokit.rest.pulls.get({ owner, repo, pull_number: number });
  const pullRequest = {
    number: response.data.number,
    merged_at: response.data.merged_at,
  };
  cache.set(number, pullRequest);
  return pullRequest;
}

function isEligible(
  run: WorkflowRun,
  mergedAt: string,
  options: CleanupOptions,
  now: number,
): boolean {
  if (!mergedAt) return false;

  if (options.deleteFailedRuns && run.conclusion && options.failedConclusions.has(run.conclusion)) {
    return true;
  }

  const retentionMs = options.retentionDays * 24 * 60 * 60 * 1000;
  const mergeTime = Date.parse(mergedAt);
  return (
    options.deleteSuccessfulRuns &&
    Boolean(run.conclusion) &&
    options.successfulConclusions.has(run.conclusion as string) &&
    Number.isFinite(mergeTime) &&
    now - mergeTime >= retentionMs
  );
}

async function listCompletedPullRequestRuns(
  octokit: Octokit,
  owner: string,
  repo: string,
  runEvent: string,
  maxRunsToScan: number,
): Promise<WorkflowRun[]> {
  const allRuns = await octokit.paginate(octokit.rest.actions.listWorkflowRunsForRepo, {
    owner,
    repo,
    event: runEvent,
    status: 'completed',
    per_page: 100,
  });
  return allRuns.slice(0, maxRunsToScan) as WorkflowRun[];
}

async function run(): Promise<void> {
  const token = core.getInput('token', { required: true });
  const repository = core.getInput('repository') || github.context.repo;
  const { owner, repo } =
    typeof repository === 'string' ? parseRepository(repository) : repository;
  const options = readOptions();
  const contextPullRequest = eventPullRequest();

  if (
    options.pullRequestNumber &&
    contextPullRequest &&
    options.pullRequestNumber !== contextPullRequest.number
  ) {
    throw new Error('Input pull-request-number does not match the pull_request event payload.');
  }

  if (github.context.eventName === 'pull_request' && !contextPullRequest?.merged_at) {
    core.info('The pull request was not merged; no workflow runs will be removed.');
    core.setOutput('runs-scanned', '0');
    core.setOutput('runs-eligible', '0');
    core.setOutput('runs-deleted', '0');
    core.setOutput('runs-failed-to-delete', '0');
    return;
  }

  const octokit = github.getOctokit(token);
  const explicitPullRequestNumber = options.pullRequestNumber ?? contextPullRequest?.number;
  const pullRequestCache = new Map<number, PullRequestInfo>();
  if (contextPullRequest) pullRequestCache.set(contextPullRequest.number, contextPullRequest);

  const listedRuns = await listCompletedPullRequestRuns(
    octokit,
    owner,
    repo,
    options.runEvent,
    options.maxRunsToScan,
  );
  const runs = listedRuns.filter((run) =>
    explicitPullRequestNumber
      ? run.pull_requests?.some((pullRequest) => pullRequest.number === explicitPullRequestNumber)
      : Boolean(run.pull_requests?.length),
  );

  const now = Date.now();
  const eligibleRuns: WorkflowRun[] = [];
  for (const run of runs) {
    const linkedPullRequests = options.pullRequestNumber
      ? [options.pullRequestNumber]
      : contextPullRequest
        ? [contextPullRequest.number]
        : (run.pull_requests ?? []).map((pullRequest) => pullRequest.number);

    for (const pullRequestNumber of linkedPullRequests) {
      const pullRequest = await getPullRequest(
        octokit,
        owner,
        repo,
        pullRequestNumber,
        pullRequestCache,
      );
      if (isEligible(run, pullRequest.merged_at ?? '', options, now)) {
        eligibleRuns.push(run);
        break;
      }
    }
  }

  core.setOutput('runs-scanned', String(runs.length));
  core.setOutput('runs-eligible', String(eligibleRuns.length));
  core.setOutput('dry-run', String(options.dryRun));

  if (listedRuns.length >= options.maxRunsToScan) {
    core.warning(
      `Reached max-runs-to-scan (${options.maxRunsToScan}); older runs may require a later invocation.`,
    );
  }

  if (options.dryRun) {
    for (const run of eligibleRuns) {
      core.info(`[dry-run] Would delete ${run.conclusion} run ${run.id} (${run.name}).`);
    }
    core.setOutput('runs-deleted', '0');
    core.setOutput('runs-failed-to-delete', '0');
    return;
  }

  let deleted = 0;
  let failed = 0;
  for (const run of eligibleRuns) {
    try {
      await octokit.rest.actions.deleteWorkflowRun({ owner, repo, run_id: run.id });
      deleted += 1;
      core.info(`Deleted ${run.conclusion} workflow run ${run.id} (${run.name}).`);
    } catch (error) {
      failed += 1;
      core.error(
        `Could not delete workflow run ${run.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  core.setOutput('runs-deleted', String(deleted));
  core.setOutput('runs-failed-to-delete', String(failed));
  if (failed > 0) {
    throw new Error(`Failed to delete ${failed} of ${eligibleRuns.length} eligible workflow run(s).`);
  }
}

run().catch((error: unknown) => {
  core.setFailed(error instanceof Error ? error.message : String(error));
});
