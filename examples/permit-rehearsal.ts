import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import {
  chartFile, workFile, ranger, permits, permitFile,
  handoverRecord, staleHandoverRecord, historyPermitFile,
} from './fixtures.js';

const home = await mkdtemp(join(tmpdir(), 'pq-permit-rehearsal-'));
const files = Object.fromEntries(
  ['chart', 'works', 'profile', 'permits-json', 'permits', 'record', 'stale', 'history',
    'walk', 'slip', 'used-out', 'used-both', 'bad', 'record-out'].map(name => [name, join(home, name)]),
) as Record<string, string>;

interface RunResult { status: number; json: any; stdout: string; stderr: string }

function run(args: string[]): RunResult {
  const result = spawnSync(process.execPath, ['dist/src/main.js', ...args], { encoding: 'utf8', timeout: 8000 });
  if (result.error) {
    throw result.error;
  }
  let json: any = null;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    json = null;
  }
  return { status: result.status ?? -1, json, stdout: result.stdout, stderr: result.stderr };
}

try {
  await writeFile(files.chart, chartFile());
  await writeFile(files.works, workFile());
  await writeFile(files.profile, JSON.stringify(ranger));
  await writeFile(files['permits-json'], JSON.stringify(permits));
  await writeFile(files.permits, permitFile());
  await writeFile(files.record, JSON.stringify(handoverRecord));
  await writeFile(files.stale, JSON.stringify(staleHandoverRecord));
  await writeFile(files.history, historyPermitFile());
  await writeFile(files.walk, JSON.stringify({ origin: 'west', trails: ['ramp', 'bridge'] }));
  await writeFile(files.bad, permitFile().subarray(0, -5));

  // 1. The shift decision at minute 14: only the fork -> east end is released.
  const decision = run(['pass', files.chart, files.profile, '14', 'west', 'east', files.works, files.permits]);
  assert.equal(decision.status, 0, decision.stderr);
  assert.deepEqual(decision.json.outbound.permitIds, ['out-release']);
  assert.equal(decision.json.outbound.recommended.distance, 200);
  assert.equal(decision.json.returning.basis, 'detour');
  assert.equal(decision.json.returning.recommended.distance, 450);
  assert.equal(decision.json.returning.detourExtra, 250);
  assert.equal(decision.json.distinctPermits, true);
  const open = decision.json.directions.find((d: any) => d.from === 'fork' && d.to === 'east');
  const closed = decision.json.directions.find((d: any) => d.from === 'east' && d.to === 'fork');
  assert.equal(open.allowed, true);
  assert.equal(closed.allowed, false);
  assert.ok(closed.blockers.some((b: any) => b.code === 'expired'));
  assert.ok(closed.blockers.some((b: any) => b.code === 'used'));

  // Viewing must not consume anything: the archive bytes are unchanged.
  assert.deepEqual(await readFile(files.permits), permitFile());

  // 2. Handover re-read agrees with the record; the stale record is caught.
  const handover = run(['handover', files.record, files.permits]);
  assert.equal(handover.status, 0);
  assert.equal(handover.json.matched, true);
  const stale = run(['handover', files.stale, files.permits]);
  assert.equal(stale.status, 2);
  assert.equal(stale.json.matched, false);
  assert.equal(stale.json.entries.find((e: any) => e.id === 'back-release').actual, 0);

  // 3. A corrupted archive must never produce a passage recommendation.
  const corrupted = run(['pass', files.chart, files.profile, '14', 'west', 'east', files.works, files.bad]);
  assert.equal(corrupted.status, 1);
  assert.equal(corrupted.json.kind, 'format');

  // 4. Actual consumption is recorded explicitly; the one regular pass is then
  //    the only fork -> east credential left, and after it is spent the
  //    outbound also has to take the 450 m detour.
  const useOut = run(['use', files.permits, 'out-release', 'ranger-05', '14', '-', files['used-out']]);
  assert.equal(useOut.status, 0, useOut.stderr);
  const afterOut = run(['pass', files.chart, files.profile, '14', 'west', 'east', files.works, files['used-out']]);
  assert.deepEqual(afterOut.json.outbound.permitIds, ['regular-pass']);
  const useRegular = run(['use', files['used-out'], 'regular-pass', 'ranger-05', '14', '-', files['used-both']]);
  assert.equal(useRegular.status, 0, useRegular.stderr);
  const afterBoth = run(['pass', files.chart, files.profile, '14', 'west', 'east', files.works, files['used-both']]);
  assert.equal(afterBoth.json.outbound.basis, 'detour');
  assert.equal(afterBoth.json.outbound.recommended.distance, 450);
  const expiredUse = run(['use', files.permits, 'back-release', 'ranger-05', '15']);
  assert.equal(expiredUse.status, 1);
  assert.equal(expiredUse.json.kind, 'conflict');

  // 5. A previously verified inspection is re-checkable against the permits
  //    that were actually in force at its observation minute.
  const marked = run(['mark', files.chart, files.profile, '11', files.walk, files.slip, files.works, files.history]);
  assert.equal(marked.status, 0, marked.stderr);
  const receipt = JSON.parse(await readFile(files.slip, 'utf8'));
  assert.equal(receipt.passes[0].permit, 'hist-out');
  const checked = run(['check', files.chart, files.profile, '11', files.slip, files.works, files.history]);
  assert.equal(checked.status, 0, checked.stdout);
  assert.equal(checked.json.ok, true);
  assert.equal(checked.json.permits.ok, true);
  const noPermits = run(['check', files.chart, files.profile, '11', files.slip, files.works]);
  assert.equal(noPermits.status, 2);
  assert.match(noPermits.json.reason, /different permit evidence/);

  console.log(JSON.stringify({
    now: { allowed: 'fork->east via out-release', blocked: 'east->fork (expired + used by ranger-02 + wrong-direction)' },
    outbound: { line: decision.json.conclusion.outbound.route, distance: 200, permit: 'out-release' },
    returning: { line: decision.json.conclusion.returning.route, distance: 450, detourExtra: 250 },
    handover: { matched: handover.json.matched, staleDetected: !stale.json.matched },
    corruption: corrupted.json.kind,
    consumption: {
      afterOutUsesRegular: afterOut.json.outbound.permitIds[0],
      afterBothDetour: afterBoth.json.outbound.recommended?.distance ?? null,
    },
    historicalRecheck: checked.json.ok,
  }, null, 2));
} finally {
  await rm(home, { recursive: true, force: true });
}
