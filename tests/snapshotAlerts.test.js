const {readFileSync} = require('node:fs');
const {runInNewContext} = require('node:vm');
const workflow = readFileSync('.github/workflows/snapshot-alerts.yml', 'utf8');
const [report, deliver] = [...workflow.matchAll(/node <<'NODE'\n([\s\S]+?)\n +NODE/g)].map(m => m[1]);
const repo = 'example/snapshots';
const run = {id: 123, path: '.github/workflows/refresh.yml', head_repository: {full_name: repo},
  head_branch: 'main', event: 'schedule', conclusion: 'failure', run_attempt: 2};

function message(event, ...responses) {
  let output = '';
  const fs = {readFileSync: () => JSON.stringify(event), appendFileSync: (_, value) => { output += value; }};
  const execFileSync = () => JSON.stringify(responses.shift());
  const process = {env: {GITHUB_REPOSITORY: repo}, exit: () => { throw Error('silent'); }};
  runInNewContext(report, {process, require: name => name === 'node:fs' ? fs : {execFileSync}});
  return output;
}

test('only the final step can read the Slack secret and no external action runs', () => {
  expect(workflow).not.toMatch(/uses:|R2_|contents: write/);
  expect(workflow).toContain('environment: snapshot-alerts');
  expect(workflow.split('- name: Send to Slack')[0]).not.toContain('secrets.');
  expect(workflow).toContain('["success","skipped","neutral"]');
  for (const file of ['refresh.yml', 'refresh-nonprod.yml']) {
    const name = readFileSync('.github/workflows/' + file, 'utf8').split('\n')[0].slice(6);
    expect(workflow).toContain("'" + name + "'");
  }
});

test('reports each dataset once and never forwards arbitrary annotations', () => {
  const result = message({workflow_run: run}, {jobs: [{id: 1}]}, [
    {message: 'Snapshot refresh failed: HEAVY'}, {message: 'Snapshot verification failed: HEAVY'},
    {message: 'Snapshot refresh failed: STATISTIC'}, {message: 'untrusted @channel'},
  ]);
  expect(result).toContain('Production* - government refresh failure - HEAVY, STATISTIC');
  expect(result).toContain('runs/123/attempts/2');
  expect(result).not.toContain('untrusted');
});

test('rejects forks, unrelated workflows and successful runs, labels manual replays', () => {
  for (const change of [{head_repository: {full_name: 'fork/repo'}}, {event: 'pull_request'},
    {path: '.github/workflows/test.yml'}, {conclusion: 'success'}, {head_branch: 'other'}]) {
    expect(() => message({workflow_run: {...run, ...change}})).toThrow('Expected an unsuccessful');
  }
  const result = message({inputs: {failed_run: '123'}},
    {...run, path: '.github/workflows/refresh-nonprod.yml', conclusion: 'cancelled'}, {jobs: []});
  expect(result).toContain('TEST');
  expect(result).toContain('Dev + Stage');
});

test('reports missing and skipped schedules and stays silent after a run', () => {
  const event = {schedule: '43 8 * * 0'};
  const created_at = '2099-01-01T00:00:00Z';
  expect(message(event, {workflow_runs: []})).toContain('Dev + Stage');
  expect(message({schedule: '17 4,10,16,22 * * *'},
    {workflow_runs: [{created_at, conclusion: 'skipped'}]})).toContain('Production');
  expect(() => message(event, {workflow_runs: [{created_at}]})).toThrow('silent');
});

test('posts only to Slack and retries a transient failure', async () => {
  const fetch = jest.fn().mockRejectedValueOnce(Error('timeout'))
    .mockResolvedValueOnce({ok: true, text: async () => 'ok'});
  const env = {WEBHOOK: 'https://hooks.slack.com/services/example', MESSAGE: 'test'};
  await runInNewContext(deliver, {process: {env}, fetch, AbortSignal});
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledWith(env.WEBHOOK, expect.objectContaining({redirect: 'error'}));
  env.WEBHOOK = 'https://example.org';
  expect(() => runInNewContext(deliver, {process: {env}, fetch, AbortSignal})).toThrow('Check Slack secret');
});
