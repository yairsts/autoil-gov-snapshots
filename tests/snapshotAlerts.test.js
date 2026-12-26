const {readFileSync} = require('node:fs');
const {runInNewContext} = require('node:vm');
const workflow = readFileSync('.github/workflows/snapshot-alerts.yml', 'utf8');
const [report, deliver] = [...workflow.matchAll(/node <<'NODE'\n([\s\S]+?)\n +NODE/g)].map(m => m[1]);
const repo = 'example/snapshots';
const run = {id: 123, path: '.github/workflows/refresh.yml', head_repository: {full_name: repo},
  head_branch: 'main', event: 'schedule', conclusion: 'failure', run_attempt: 2};

function message(event, ...responses) {
  return messageAt(Date.now(), event, ...responses);
}

function messageAt(now, event, ...responses) {
  let output = '';
  const fs = {readFileSync: () => JSON.stringify(event), appendFileSync: (_, value) => { output += value; }};
  const execFileSync = () => JSON.stringify(responses.shift());
  const process = {env: {GITHUB_REPOSITORY: repo}, exit: () => { throw Error('silent'); }};
  const clock = class extends Date { static now() { return new Date(now).getTime(); } };
  runInNewContext(report, {Date: clock, process, require: name => name === 'node:fs' ? fs : {execFileSync}});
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

const production = {schedule: '17 4,10,16,22 * * *'};
const weekly = {schedule: '43 8 * * 0'};
const runs = (created_at, conclusion = 'success') => ({workflow_runs: [{created_at, conclusion}]});

test.each([
  ['2026-12-24T11:30:00Z', '2026-12-24T06:08:00Z'],
  ['2026-12-25T11:34:00Z', '2026-12-25T06:03:00Z'],
  ['2026-12-25T10:17:00Z', '2026-12-25T05:57:00Z'],
  ['2026-12-25T10:17:00Z', '2026-12-25T06:23:00Z'],
  ['2026-12-26T10:59:33Z', '2026-12-26T05:55:30Z'],
  ['2026-12-26T10:59:33Z', '2026-12-26T05:47:00Z'],
])('accepts a scheduled refresh for %s created at %s', (now, createdAt) => {
  expect(() => messageAt(now, production, runs(createdAt))).toThrow('silent');
});

test('a missing, skipped, or too-early run still triggers the scheduled warning', () => {
  const now = '2026-12-25T11:34:00Z';
  for (const response of [
    {workflow_runs: []},
    runs('2026-12-25T06:03:00Z', 'skipped'),
    runs('2026-12-25T05:46:59Z'),
    runs('2026-12-25T05:55:30Z', 'skipped'),
    runs('2026-12-25T00:17:00Z'),
  ]) {
    expect(messageAt(now, production, response)).toContain('scheduled refresh missing or skipped for 2026-12-25T06:17:00.000Z');
  }
});

test('selects the correct slot if the watchdog starts early or late', () => {
  expect(() => messageAt('2026-12-25T09:58:00Z', production,
    runs('2026-12-25T06:03:00Z'))).toThrow('silent');
  expect(messageAt('2026-12-25T09:58:00Z', production,
    runs('2026-12-25T00:17:00Z'))).toContain('2026-12-25T06:17:00.000Z');
  expect(messageAt('2026-12-25T15:56:00Z', production,
    {workflow_runs: []})).toContain('2026-12-25T06:17:00.000Z');
});

test('the wider refresh window does not advance the watchdog slot boundary', () => {
  const priorSlot = runs('2026-12-26T00:17:00Z');
  expect(() => messageAt('2026-12-26T09:56:59Z', production, priorSlot)).toThrow('silent');
  expect(messageAt('2026-12-26T09:57:00Z', production, priorSlot))
    .toContain('scheduled refresh missing or skipped for 2026-12-26T06:17:00.000Z');
  expect(() => messageAt('2026-12-26T09:57:00Z', production,
    runs('2026-12-26T05:55:30Z'))).toThrow('silent');
});

test('allows a refresh created in the prior UTC day for the midnight slot', () => {
  const now = '2026-12-25T04:00:00Z';
  expect(() => messageAt(now, production, runs('2026-12-24T23:47:00Z'))).toThrow('silent');
  expect(messageAt(now, production, runs('2026-12-24T23:46:59Z'))).toContain('2026-12-25T00:17:00.000Z');
  expect(messageAt(now, production, runs('2026-12-24T18:17:00Z'))).toContain('2026-12-25T00:17:00.000Z');
});

test('weekly Dev + Stage watchdog retains its separate schedule and skipped warning', () => {
  const now = '2026-12-27T08:43:00Z';
  expect(() => messageAt(now, weekly, runs('2026-12-27T04:25:00Z'))).toThrow('silent');
  expect(messageAt(now, weekly, {workflow_runs: []})).toContain('Dev + Stage* - scheduled refresh missing or skipped for 2026-12-27T04:43:00.000Z');
  expect(messageAt(now, weekly, runs('2026-12-27T04:25:00Z', 'skipped'))).toContain('Dev + Stage');
  expect(messageAt(now, weekly, runs('2026-12-27T04:22:59Z'))).toContain('Dev + Stage');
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
