const {gunzipSync} = require('node:zlib');
const {Readable} = require('node:stream');
const {mkdtemp, readFile, rm} = require('node:fs/promises');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {RESOURCES, lookupKey} = require('../constants/govResources');
const {SHARD_COUNT, shardNumber, manifestKey} = require('../utils/govSnapshotLayout');
const {
  buildSnapshot, normalizeRow, downloadUrl, publishSnapshot,
  selectedResources, reserveSpace, syncResource,
} = require('../scripts/sync-gov-resources');
const VERSION = '123e4567-e89b-12d3-a456-426614174000';
const UPDATED_AT = '2026-09-25T00:00:00Z';

test('rejects an upload before exceeding the free-storage safety budget', () => {
  const storage = {usedBytes: 7_900_000_000};
  expect(() => reserveSpace(storage, 200_000_000)).toThrow('8 GB');
  expect(storage.usedBytes).toBe(7_900_000_000);
  reserveSpace(storage, 10_000_000);
  expect(storage.usedBytes).toBe(7_910_000_000);
});

test('refreshes current status daily and large/reference datasets on Sunday', () => {
  const monday = selectedResources({scheduled: true, date: new Date('2026-09-28T03:17:00Z')});
  expect(monday.map(([name]) => name)).toContain('MISSING_RECALL');
  expect(monday.map(([name]) => name)).toContain('PUBLIC');
  expect(monday.map(([name]) => name)).not.toContain('HISTORY_2');
  expect(selectedResources()).toHaveLength(18);
  expect(selectedResources({scheduled: true, date: new Date('2026-09-27T03:17:00Z')})).toHaveLength(18);
  expect(selectedResources({resourceName: 'PUBLIC'})).toEqual([['PUBLIC', RESOURCES.PUBLIC]]);
  expect(selectedResources({resourceName: 'BUS'})).toEqual([['BUS', RESOURCES.BUS]]);
  expect(() => selectedResources({resourceName: 'typo'})).toThrow('Unknown resource');
});

test('builds public-vehicle shards with numeric plate keys and unchanged cancellation evidence', async () => {
  const resource = RESOURCES.PUBLIC;
  expect(resource).toMatchObject({id: 'cf29862d-ca25-4691-84f6-1be60dcb4a1e',
    encoding: 'utf-8', delimiter: '|', shardCount: 64, minRows: 50_000, minSourceBytes: 1_000_000});
  const directory = await mkdtemp(join(tmpdir(), 'gov-public-test-'));
  try {
    const csv = Buffer.from('mispar_rechev|sug_rechev_cd|sug_rechev_nm|shnat_yitzur|' +
      'mispar_mekomot|mispar_mekomot_leyd_nahag|degem_nm|bitul_cd|bitul_nm|bitul_dt|tokef_dt\n' +
      '03147426|121|מונית|2026|3|1|RX450|0|לא מבוטל||2027-09-14\n' +
      '07705769|11|אוטובוס|2015|50|0|BUS|1|מבוטל|2026-10-01|\n');
    const built = await buildSnapshot(resource, Readable.from([csv]), directory, {minRows: 2});
    expect(built).toMatchObject({count: 2, bytes: csv.length});
    for (const [plate, expected] of [
      [3147426, {sug_rechev_cd: 121, sug_rechev_nm: 'מונית', shnat_yitzur: 2026,
        mispar_mekomot: 3, mispar_mekomot_leyd_nahag: 1, bitul_cd: '0',
        bitul_dt: '', tokef_dt: '2027-09-14'}],
      [7705769, {sug_rechev_nm: 'אוטובוס', bitul_cd: '1', bitul_nm: 'מבוטל',
        bitul_dt: '2026-10-01', tokef_dt: ''}],
    ]) {
      const key = lookupKey(resource, {mispar_rechev: plate});
      expect(key).toBe(lookupKey(resource, {mispar_rechev: String(plate).padStart(8, '0')}));
      const rows = gunzipSync(await readFile(built.paths[shardNumber(key, resource.shardCount)]))
        .toString('utf8').trim().split('\n').map(JSON.parse);
      expect(rows.find((row) => row.mispar_rechev === plate)).toMatchObject(expected);
    }
  } finally { await rm(directory, {recursive: true, force: true}); }
});

test('uses exact padded plate keys and handles codes with leading zeroes', () => {
  expect(lookupKey(RESOURCES.DISABLED_CARD, {'MISPAR RECHEV': '00050096'}))
    .toBe(lookupKey(RESOURCES.DISABLED_CARD, {'MISPAR RECHEV': 50096}));
  expect(lookupKey(RESOURCES.MODEL_INFO, {
    degem_nm: 'MODEL', degem_cd: '00179', shnat_yitzur: '2021', sug_degem: 'P',
  })).toBe(lookupKey(RESOURCES.MODEL_INFO, {
    degem_nm: 'MODEL', degem_cd: 179, shnat_yitzur: 2021, sug_degem: 'P',
  }));
  expect(lookupKey(RESOURCES.MOTORCYCLE, {mispar_rechev: 'not-a-plate'})).toBeNull();
});

test('decodes legacy Hebrew and comma-delimited bus files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gov-formats-test-'));
  try {
    const bytes = Buffer.concat([
      Buffer.from('mispar_tzama|sug_tzama_nm\n1003|'), Buffer.from([0xee, 0xec, 0xe2, 0xe6, 0xe4]), Buffer.from('\n'),
    ]);
    const built = await buildSnapshot(RESOURCES.EQUIPMENT, Readable.from([bytes]), directory, {minRows: 1});
    const number = shardNumber(lookupKey(RESOURCES.EQUIPMENT, {mispar_tzama: 1003}));
    expect(gunzipSync(await readFile(built.paths[number])).toString('utf8')).toContain('מלגזה');
    const csv = Buffer.from('bus_license_id,operator_nm,SeatsNum\n03177039,"אגד, תחבורה",59\n');
    const buses = await buildSnapshot(RESOURCES.BUS, Readable.from([csv]), directory, {minRows: 1});
    const busShard = shardNumber(lookupKey(RESOURCES.BUS, {bus_license_id: 3177039}));
    expect(JSON.parse(gunzipSync(await readFile(buses.paths[busShard])).toString('utf8')))
      .toMatchObject({bus_license_id: 3177039, operator_nm: 'אגד, תחבורה', SeatsNum: 59});
  } finally { await rm(directory, {recursive: true, force: true}); }
});

test('keeps the HEAVY unknown H fuel label without guessing a numeric fuel code', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gov-heavy-fuel-'));
  try {
    const resource = {...RESOURCES.HEAVY, encoding: 'utf-8', shardCount: 1};
    const csv = Buffer.from('mispar_rechev|sug_delek_cd|sug_delek_nm\n' +
      '100001|H|לא ידוע קוד H\n100002|2|סולר\n100003||\n');
    const built = await buildSnapshot(resource, Readable.from([csv]), directory, {minRows: 3});
    expect(built).toMatchObject({count: 3, unknownHeavyFuelCodes: 1});
    const rows = gunzipSync(await readFile(built.paths[0])).toString().trim().split('\n').map(JSON.parse);
    expect(rows[0]).toMatchObject({mispar_rechev: 100001, sug_delek_cd: null, sug_delek_nm: 'לא ידוע קוד H'});
    expect(rows[1].sug_delek_cd).toBe(2);
    expect(rows[2].sug_delek_cd).toBeNull();
  } finally { await rm(directory, {recursive: true, force: true}); }
});

test('rejects other malformed values even for datasets sharing HEAVY numeric fields', () => {
  const row = {mispar_rechev: '100001', sug_delek_cd: 'H', sug_delek_nm: 'לא ידוע קוד H'};
  for (const resource of [RESOURCES.INACTIVE_CARS, RESOURCES.MOTORCYCLE]) {
    expect(() => normalizeRow(resource, row, 1)).toThrow('Invalid numeric sug_delek_cd');
  }
  for (const change of [{sug_delek_cd: 'X'}, {sug_delek_nm: 'סולר'}, {sug_delek_nm: undefined}]) {
    expect(() => normalizeRow(RESOURCES.HEAVY, {...row, ...change}, 1)).toThrow('Invalid numeric sug_delek_cd');
  }
  expect(() => normalizeRow(RESOURCES.HEAVY, {...row, shnat_yitzur: 'H'}, 1))
    .toThrow('Invalid numeric shnat_yitzur');
});

test('keeps heavy-vehicle tire inches with malformed source quotes without losing columns', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gov-heavy-quotes-test-'));
  try {
    const csv = Buffer.from('mispar_rechev|zmig_ahori|mispar_manoa|sranim\n' +
      '"04808315"|"155+13""|""|"243"\n');
    const resource = {...RESOURCES.HEAVY, encoding: 'utf-8'};
    const built = await buildSnapshot(resource, Readable.from([csv]), directory, {minRows: 1});
    const number = shardNumber(lookupKey(resource, {mispar_rechev: 4808315}));
    expect(JSON.parse(gunzipSync(await readFile(built.paths[number])).toString('utf8')))
      .toMatchObject({mispar_rechev: 4808315, zmig_ahori: '155+13"', mispar_manoa: '', sranim: '243'});
  } finally { await rm(directory, {recursive: true, force: true}); }
});

test('still rejects genuinely missing columns and settles failed shard streams', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gov-invalid-stream-test-'));
  try {
    const resource = {...RESOURCES.HEAVY, encoding: 'utf-8'};
    const invalid = Buffer.from('mispar_rechev|zmig_ahori|sranim\n"4808315"|"R13"|"243"\n"4808316"|"R13"\n');
    await expect(buildSnapshot(resource, Readable.from([invalid]), directory, {minRows: 1}))
      .rejects.toThrow('Invalid Record Length');
    const valid = Buffer.from('mispar_rechev|zmig_ahori|sranim\n"4808315"|"R13|SPECIAL"|"243"\n');
    const built = await buildSnapshot(resource, Readable.from([valid]), directory, {minRows: 1});
    const number = shardNumber(lookupKey(resource, {mispar_rechev: 4808315}));
    expect(JSON.parse(gunzipSync(await readFile(built.paths[number])).toString('utf8')))
      .toMatchObject({zmig_ahori: 'R13|SPECIAL', sranim: '243'});
  } finally { await rm(directory, {recursive: true, force: true}); }
});

test('repairs an unclosed escaped quote even when the value contains a pipe', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gov-pipe-quote-test-'));
  try {
    const resource = {...RESOURCES.INACTIVE_CARS, encoding: 'utf-8'};
    const csv = Buffer.from('mispar_rechev|degem_manoa|hanaa_cd\n"00968214"|"|""|"1"\n');
    const built = await buildSnapshot(resource, Readable.from([csv]), directory, {minRows: 1});
    const number = shardNumber(lookupKey(resource, {mispar_rechev: 968214}), resource.shardCount);
    expect(JSON.parse(gunzipSync(await readFile(built.paths[number])).toString('utf8')))
      .toMatchObject({mispar_rechev: 968214, degem_manoa: '|"', hanaa_cd: '1'});
  } finally { await rm(directory, {recursive: true, force: true}); }
});

test('normalizes numeric fields without changing text or prices', () => {
  const row = {
    tozeret_cd: '928', degem_cd: '1000', degem_nm: 'TWINGO',
    shnat_yitzur: '1996', sug_degem: 'P', mehir: '54950',
    shem_yevuan: 'קרסו מוטורס בע"מ',
  };
  expect(normalizeRow(RESOURCES.PRICE_LIST, row, 7)).toEqual({
    _id: 7,
    tozeret_cd: 928,
    degem_cd: 1000,
    degem_nm: 'TWINGO',
    shnat_yitzur: 1996,
    sug_degem: 'P',
    mehir: 54950,
    shem_yevuan: 'קרסו מוטורס בע"מ',
  });
  expect(() => normalizeRow(RESOURCES.PRICE_LIST, {...row, mehir: 'oops'}, 8))
    .toThrow('Invalid numeric mehir');
});

test('builds UTF-8 shards with the exact lookup keys used by the reader', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gov-pilot-test-'));
  try {
    const csv = Buffer.from(
      '"tozeret_cd"|"degem_nm"|"degem_cd"|"shnat_yitzur"|"sug_degem"|"mehir"\n' +
      '"928"|"רנו"|"1000"|"1996"|"P"|"54950"\n' +
      '"928"|"רנו"|"1000"|"1996"|"P"|"55950"\n',
    );
    const built = await buildSnapshot(
      RESOURCES.PRICE_LIST,
      Readable.from([csv.subarray(0, 85), csv.subarray(85)]),
      directory,
      {minRows: 2},
    );
    expect(built).toMatchObject({count: 2, bytes: csv.length});
    const key = lookupKey(RESOURCES.PRICE_LIST, {
      tozeret_cd: '928', degem_nm: 'רנו', degem_cd: '1000',
      shnat_yitzur: '1996', sug_degem: 'P',
    });
    const lines = gunzipSync(await readFile(built.paths[shardNumber(key)]))
      .toString('utf8').trim().split('\n').map(JSON.parse);
    expect(lines).toEqual([
      expect.objectContaining({_id: 1, mehir: 54950}),
      expect.objectContaining({_id: 2, mehir: 55950}),
    ]);
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
});

test.each([{sourceBytes: 9264494}, {sourceLastModified: '2026-09-24T00:00:00Z'}])(
  'downloads a changed source even when the registry repeats the hash (%j)', async change => {
    const resource = RESOURCES.STATISTIC;
    const metadata = {id: resource.id, hash: 'a'.repeat(32), size: 9275816, last_modified: UPDATED_AT,
      url: `https://data.gov.il/resource/${resource.id}/download/data.csv`};
    const previous = {resourceId: resource.id, version: VERSION, shardCount: resource.shardCount,
      count: 103877, sourceHash: metadata.hash, sourceBytes: metadata.size,
      sourceLastModified: new Date(UPDATED_AT).toISOString(), ...change};
    const fetchMock = jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce({ok: true, json: async () => ({success: true, result: metadata})})
      .mockResolvedValueOnce({ok: false, status: 503});
    const client = {send: jest.fn().mockResolvedValue({Body: {
      transformToByteArray: async () => Buffer.from(JSON.stringify(previous)),
    }})};
    try {
      await expect(syncResource(resource, {client, bucket: 'bucket'})).rejects.toThrow('Download failed');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(client.send).toHaveBeenCalledTimes(1);
    } finally { fetchMock.mockRestore(); }
  });

test('unchanged source refreshes only verification metadata without downloading or replacing shards', async () => {
  const resource = RESOURCES.PRICE_LIST;
  const sourceHash = 'a'.repeat(32);
  const previous = {resourceId: resource.id, version: VERSION, shardCount: resource.shardCount,
    layoutVersion: resource.layoutVersion, count: resource.minRows, sourceHash,
    downloadedAt: UPDATED_AT, sourceLastModified: new Date(UPDATED_AT).toISOString(),
    sourceBytes: resource.minSourceBytes};
  const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({ok: true,
    json: async () => ({success: true, result: {id: resource.id, hash: sourceHash,
      size: resource.minSourceBytes, last_modified: UPDATED_AT}})});
  const client = {send: jest.fn(async (command) => command.input.Body ? {} : {Body: {
    transformToByteArray: async () => Buffer.from(JSON.stringify(previous)),
  }})};
  try {
    await syncResource(resource, {client, bucket: 'bucket'});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(client.send).toHaveBeenCalledTimes(2);
    const written = JSON.parse(client.send.mock.calls[1][0].input.Body);
    expect(written).toMatchObject({version: VERSION, downloadedAt: UPDATED_AT,
      sourceLastModified: '2026-09-25T00:00:00.000Z'});
    expect(Number.isFinite(Date.parse(written.sourceCheckedAt))).toBe(true);
  } finally { fetchMock.mockRestore(); }
});

test('only official resource download URLs are accepted', () => {
  const resource = RESOURCES.PRICE_LIST;
  const official = `https://e.data.gov.il/dataset/x/resource/${resource.id}/download/a.csv`;
  expect(downloadUrl(resource, {url: official})).toContain('https://data.gov.il/');
  expect(() => downloadUrl(resource, {url: 'https://example.com/a.csv'})).toThrow();
});

test('HEAVY saves the prior manifest before switching versions and stops if the backup fails', async () => {
  const resource = {...RESOURCES.HEAVY, shardCount: 0};
  const previous = {version: VERSION, count: 400000};
  const metadata = {last_modified: UPDATED_AT};
  const client = {send: jest.fn().mockResolvedValue({})};
  await publishSnapshot(client, 'bucket', resource, {}, metadata, previous);
  const [backup, current] = client.send.mock.calls.map(([command]) => command.input);
  expect(backup.Key).toBe(`gov-resources/${resource.id}/previous.json`);
  expect(JSON.parse(backup.Body)).toEqual(previous);
  expect(current.Key).toBe(manifestKey(resource));
  expect(JSON.parse(current.Body).previousVersion).toBe(VERSION);
  client.send.mockClear().mockRejectedValueOnce(new Error('backup failed'));
  await expect(publishSnapshot(client, 'bucket', resource, {}, metadata, previous)).rejects.toThrow('backup failed');
  expect(client.send).toHaveBeenCalledTimes(1);
});

test('publishes the manifest last and cleans an interrupted upload', async () => {
  const resource = RESOURCES.PRICE_LIST;
  const directory = await mkdtemp(join(tmpdir(), 'gov-pilot-publish-test-'));
  try {
    const csv = Buffer.from(
      'tozeret_cd|degem_nm|degem_cd|shnat_yitzur|sug_degem|mehir\n' +
      '928|TWINGO|1000|1996|P|54950\n',
    );
    const built = await buildSnapshot(
      resource, Readable.from([csv]), directory, {minRows: 1},
    );
    const keys = [];
    const client = {send: jest.fn(async (command) => {
      keys.push(command.input.Key);
      if (command.input.Body?.pipe) {
        for await (const _chunk of command.input.Body) { /* consume upload */ }
      }
      return {};
    })};
    const published = await publishSnapshot(client, 'bucket', resource, built, {
      hash: 'a'.repeat(32), last_modified: UPDATED_AT.slice(0, -1),
    }, null);
    expect(published.sourceLastModified).toBe('2026-09-25T00:00:00.000Z');
    expect(keys).toHaveLength(SHARD_COUNT + 1);
    expect(keys.at(-1)).toBe(manifestKey(resource));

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
    await expect(publishSnapshot(failingClient, 'bucket', resource, built, {
      hash: 'a'.repeat(32), last_modified: UPDATED_AT,
    }, null)).rejects.toThrow('upload failed');
    expect(cleanup).toHaveLength(2);
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
});
