const {manifestStatus, verificationAlerts} = require('../scripts/snapshot-status');
const {RESOURCES} = require('../constants/govResources');

test('all 18 copies use verification time, including unchanged government files', () => {
  const now = Date.parse('2026-12-23T12:00:00Z');
  const day = 86400000;
  const copies = Object.keys(RESOURCES).map(name => ({name, state: 'available',
    downloadedAt: '2026-10-22T00:00:00Z', sourceCheckedAt: new Date(now - 3 * day).toISOString()}));
  expect(verificationAlerts(copies, true, now)).toEqual([]);
  copies[0].sourceCheckedAt = new Date(now - 3 * day - 1).toISOString();
  expect(verificationAlerts(copies, true, now)).toEqual(['PRIVATE']);
  copies[0].sourceCheckedAt = new Date(now - 9 * day).toISOString();
  expect(verificationAlerts(copies, false, now)).toEqual([]);
  copies[0].sourceCheckedAt = new Date(now - 9 * day - 1).toISOString();
  copies[1].state = 'unavailable';
  copies[2].sourceCheckedAt = new Date(now + 1).toISOString();
  copies.find(r => r.name === 'HEAVY').sourceCheckedAt = null;
  copies.pop();
  expect(verificationAlerts(copies, false, now)).toEqual(
    ['PRIVATE', 'INACTIVE_PRIVATE', 'MODEL_INFO', 'HEAVY', 'RECALL_HISTORY']);
});

test('public report keeps only safe metadata and validates the snapshot', () => {
  const resource = RESOURCES.PRIVATE;
  const manifest = {version: '123e4567-e89b-12d3-a456-426614174000',
    shardCount: 128, count: 4_000_000, downloadedAt: '2026-10-02T10:00:00Z',
    sourceLastModified: '2026-10-02T03:00:00Z', sourceCheckedAt: '2026-10-02T11:00:00Z',
    secret: 'not-for-the-report'};
  const report = manifestStatus('PRIVATE', resource, manifest);
  expect(report).toMatchObject({name: 'PRIVATE', count: 4_000_000, state: 'available'});
  expect(report).not.toHaveProperty('secret');
  expect(report).not.toHaveProperty('version');
  expect(manifestStatus('PRIVATE', resource, {...manifest, sourceCheckedAt: undefined})
    .sourceCheckedAt).toBe(manifest.downloadedAt);
  expect(() => manifestStatus('PRIVATE', resource, {...manifest, count: 1})).toThrow();
  expect(() => manifestStatus('PRIVATE', resource, {...manifest, shardCount: 64})).toThrow();
});
