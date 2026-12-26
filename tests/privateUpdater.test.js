const {gunzipSync} = require('node:zlib');
const {Readable} = require('node:stream');
const {mkdtemp, readFile, rm} = require('node:fs/promises');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {MANIFEST_KEY, SHARD_COUNT, shardNumber} = require('../utils/privateSnapshotLayout');
const {buildSnapshot, downloadUrl, publishSnapshot} = require('../scripts/sync-private-vehicles');

test('builds readable shards from the government Windows-1255 pipe CSV', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'private-snapshot-test-'));
  try {
    const source = Buffer.concat([
      Buffer.from('mispar_rechev|tozeret_nm|shnat_yitzur\r\n"16269501"|"'),
      Buffer.from([0xee, 0xe9, 0xf6, 0xe5, 0xe1, 0xe9, 0xf9, 0xe9]),
      Buffer.from('"|"2017"\r\n"1821052"|"TEST"|"2020"\r\n'),
    ]);
    const built = await buildSnapshot(Readable.from([source]), directory, {minRows: 2});
    expect(built).toMatchObject({count: 2, bytes: source.length});
    const number = shardNumber('16269501');
    const lines = gunzipSync(await readFile(built.paths[number]))
      .toString('utf8').trim().split('\n').map(JSON.parse);
    expect(lines).toContainEqual(expect.objectContaining({
      _id: 16269501,
      mispar_rechev: '16269501',
      tozeret_nm: 'מיצובישי',
      shnat_yitzur: 2017,
    }));
    const keys = [];
    const client = {send: jest.fn(async (command) => {
      keys.push(command.input.Key);
      if (command.input.Body?.pipe) {
        for await (const _chunk of command.input.Body) { /* consume upload */ }
      }
      return {};
    })};
    const manifest = await publishSnapshot(client, 'bucket', built, {
      hash: 'a'.repeat(32),
      last_modified: '2026-09-25T00:00:00Z',
    }, null);
    expect(keys).toHaveLength(SHARD_COUNT + 1);
    expect(keys.at(-1)).toBe(MANIFEST_KEY);
    expect(manifest.sourceCheckedAt).toBe(manifest.downloadedAt);

    let uploads = 0;
    let cleanup;
    const failingClient = {send: jest.fn(async (command) => {
      if (command.constructor.name === 'DeleteObjectsCommand') {
        cleanup = command.input.Delete.Objects;
        return {};
      }
      uploads += 1;
      if (uploads === 3) {
        command.input.Body.destroy();
        throw new Error('upload failed');
      }
      for await (const _chunk of command.input.Body) { /* consume upload */ }
      return {};
    })};
    await expect(publishSnapshot(failingClient, 'bucket', built, {
      hash: 'a'.repeat(32),
      last_modified: '2026-09-25T00:00:00Z',
    }, null)).rejects.toThrow('upload failed');
    expect(cleanup).toHaveLength(2);
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
});

test('rewrites only the official download host', () => {
  const official = 'https://e.data.gov.il/dataset/a/resource/' +
    '053cea08-09bc-40ec-8f7a-156f0677aff3/download/file.csv';
  expect(downloadUrl({url: official})).toContain('https://data.gov.il/');
  expect(() => downloadUrl({url: 'https://example.com/file.csv'})).toThrow();
});

describe('file count', () => {
  const load = (count) => {
    jest.resetModules();
    if (count === undefined) delete process.env.PRIVATE_SHARD_COUNT;
    else process.env.PRIVATE_SHARD_COUNT = count;
    return {layout: require('../utils/privateSnapshotLayout'),
      resources: require('../constants/govResources').RESOURCES,
      updater: require('../scripts/sync-private-vehicles')};
  };
  afterEach(() => load(undefined));

  test('stays 128 unless the run asks for another count', () => {
    const {layout, resources} = load(undefined);
    expect(layout.SHARD_COUNT).toBe(128);
    expect(resources.PRIVATE.shardCount).toBe(128);
    expect(layout.shardNumber('01821999')).toBe(103);
  });

  test('997 files spread the whole plate, like the backend reader', () => {
    const {layout, resources} = load('997');
    expect(resources.PRIVATE.shardCount).toBe(997);
    expect(layout.shardNumber('01821999')).toBe(480);
    expect(layout.shardNumber('1821052')).toBe(530);
    expect(layout.shardKey('v', 7)).toBe('private-vehicles/versions/v/007.jsonl.gz');
  });

  test.each(['0', '1001', '12.5', 'many'])('rejects %s', (count) => {
    expect(() => load(count)).toThrow('PRIVATE_SHARD_COUNT');
  });

  test('an unchanged source is rebuilt when only the file count changed', async () => {
    const metadata = {hash: 'a'.repeat(32), size: 5, last_modified: '2026-09-25T00:00:00Z'};
    const previous = {sourceHash: metadata.hash, sourceBytes: 5,
      sourceLastModified: metadata.last_modified, shardCount: 128};
    expect(load(undefined).updater.isUnchanged(previous, metadata)).toBe(true);
    const {updater} = load('997');
    expect(updater.isUnchanged(previous, metadata)).toBe(false);
    expect(updater.isUnchanged({...previous, shardCount: 997}, metadata)).toBe(true);
    expect(updater.isUnchanged(null, metadata)).toBe(false);
  });

  test('cleanup covers an old version with more files', async () => {
    const client = {send: jest.fn(async () => ({}))};
    await load(undefined).updater.deleteOldSnapshot(client, 'bucket', 'old');
    const keys = client.send.mock.calls[0][0].input.Delete.Objects.map(({Key}) => Key);
    expect(keys).toHaveLength(1000);
    expect(keys.at(-1)).toBe('private-vehicles/versions/old/999.jsonl.gz');
  });
});
