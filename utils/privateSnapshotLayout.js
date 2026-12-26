const PREFIX = 'private-vehicles';
// File names have three digits, and R2 deletes at most 1,000 files per request.
const MAX_SHARD_COUNT = 1000;
const ORIGINAL_SHARD_COUNT = 128;
const SHARD_COUNT = Number(process.env.PRIVATE_SHARD_COUNT || ORIGINAL_SHARD_COUNT);
if (!Number.isInteger(SHARD_COUNT) || SHARD_COUNT < 1 || SHARD_COUNT > MAX_SHARD_COUNT) {
  throw new Error('PRIVATE_SHARD_COUNT must be a whole number from 1 to 1000');
}
const MANIFEST_KEY = `${PREFIX}/current.json`;

function shardNumber(plateNumber) {
  const plate = String(plateNumber).padStart(8, '0');
  if (!/^\d{8}$/.test(plate)) throw new Error('Invalid plate number');
  // The last digits of real plates are very uneven, so new layouts spread the whole plate.
  // 128 keeps the original rule because published snapshots use it.
  return SHARD_COUNT === ORIGINAL_SHARD_COUNT
    ? Number(plate.slice(-3)) % SHARD_COUNT : Number(plate) % SHARD_COUNT;
}

function shardKey(version, number) {
  return `${PREFIX}/versions/${version}/${String(number).padStart(3, '0')}.jsonl.gz`;
}

module.exports = {MANIFEST_KEY, MAX_SHARD_COUNT, SHARD_COUNT, shardNumber, shardKey};
