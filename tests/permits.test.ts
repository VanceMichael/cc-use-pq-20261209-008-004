import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import {
  chartFile, workFile, ranger, permits, permitFile,
  handoverRecord, staleHandoverRecord, historyPermits, historyPermitFile,
} from '../examples/fixtures.js';
import { decodeChart } from '../src/format/trails.js';
import {
  decodePermits, encodePermits, parsePermitBook, type PermitBook,
} from '../src/format/permits.js';
import { assemble, inspectWalk } from '../src/desk/review.js';
import { markInspection, validateSlip } from '../src/desk/evidence.js';
import {
  mergePermitBooks, planPassage, reconcileHandover, statusOf,
  decideCrossing, evaluateWalkClaims, verifyPassClaims, buildPermitMap,
} from '../src/network/permits.js';

const chartBytes = chartFile();
const worksBytes = workFile();
const chartFrozen = decodeChart(chartBytes);

function view(minute: number) {
  return assemble(chartBytes, [worksBytes], ranger, minute);
}

function ledgerFor(book: PermitBook) {
  return mergePermitBooks(chartFrozen, [decodePermits(encodePermits(book))]);
}

const mainLedger = () => mergePermitBooks(chartFrozen, [decodePermits(permitFile())]);

test('permit archive codec preserves every field and rejects any truncated prefix', () => {
  const bytes = permitFile();
  const decoded = decodePermits(bytes);
  const { fingerprint, ...rest } = decoded;
  assert.equal(fingerprint, bytes.subarray(-32).toString('hex'));
  assert.deepEqual(rest, parsePermitBook(permits));
  assert.deepEqual(encodePermits(rest), bytes);
  for (let length = 0; length < bytes.length; length += 1) {
    assert.throws(() => decodePermits(bytes.subarray(0, length)), e => (e as { kind?: string }).kind === 'format');
  }
  assert.throws(() => decodePermits(workFile()), /file identifier/);
  const tampered = Buffer.from(bytes);
  tampered[bytes.length - 1] ^= 1;
  assert.throws(() => decodePermits(tampered), /checksum/);
});

test('permit ingestion rejects duplicate identities, unknown usage links and bad windows', () => {
  assert.throws(() => encodePermits({ ...permits, permits: [permits.permits[0], permits.permits[0]] }),
    /appears more than once/);
  assert.throws(() => encodePermits({
    ...permits, usages: [{ permit: 'ghost', inspector: 'x', minute: 1, slip: '', note: '' }],
  }), /unknown permit/);
  assert.throws(() => encodePermits({
    ...permits, permits: [{ ...permits.permits[0], start: 20, until: 20 }],
  }), /permit end/);
  assert.throws(() => encodePermits({ ...permits, permits: [{ ...permits.permits[0], kind: 'odd' }] }),
    /unknown permit kind/);
  const repeated = mergePermitBooks(chartFrozen, [decodePermits(permitFile()), decodePermits(permitFile())]);
  assert.equal(repeated.sources.length, 1);
  const conflicting = encodePermits({
    ...permits,
    permits: permits.permits.map(row => row.id === 'out-release' ? { ...row, until: 21 } : row),
  });
  assert.throws(
    () => mergePermitBooks(chartFrozen, [decodePermits(permitFile()), decodePermits(conflicting)]),
    /two different versions/,
  );
  const otherEdition = encodePermits({ ...permits, edition: 'bay-v2' });
  assert.throws(
    () => mergePermitBooks(chartFrozen, [decodePermits(otherEdition)]),
    /another chart/,
  );
});

test('the minute-14 decision names the open end, the distinct outbound permit and the detour', () => {
  const plan = planPassage(view(14).net, mainLedger(), 14, 'west', 'east');
  const forward = plan.directions.find(d => d.from === 'fork' && d.to === 'east')!;
  const backward = plan.directions.find(d => d.from === 'east' && d.to === 'fork')!;
  assert.equal(forward.allowed, true);
  assert.equal(forward.permitId, 'out-release');
  assert.deepEqual(forward.blockers, []);
  assert.equal(backward.allowed, false);
  assert.deepEqual(backward.blockers.map(b => b.code).sort(),
    ['expired', 'used', 'wrong-direction', 'wrong-direction']);
  assert.ok(backward.blockers.some(b => b.code === 'used' && b.usedBy?.[0]?.inspector === 'ranger-02'));

  assert.equal(plan.outbound.basis, 'permit-channel');
  assert.equal(plan.outbound.recommended?.distance, 200);
  assert.deepEqual(plan.outbound.permitIds, ['out-release']);
  assert.equal(plan.outbound.detour?.distance, 450);
  assert.equal(plan.outbound.directDistance, 200);
  assert.equal(plan.outbound.detourExtra, 250);

  assert.equal(plan.returning.basis, 'detour');
  assert.equal(plan.returning.recommended?.distance, 450);
  assert.deepEqual(plan.returning.permitIds, []);
  assert.equal(plan.returning.detourDistance, 450);
  assert.equal(plan.returning.directDistance, 200);
  assert.equal(plan.returning.detourExtra, 250);
  assert.equal(plan.distinctPermits, true);
  assert.equal(plan.ledger.remainingTotal, 2);
});

test('two independent directional permits back a true bridge round trip without reuse', () => {
  const book: PermitBook = {
    edition: 'bay-v1', name: 'round-trip',
    permits: [
      { id: 'go', trail: 'bridge', from: 'fork', to: 'east', start: 10, until: 20, kind: 'release', uses: 1, holder: 'ranger-04', note: '去' },
      { id: 'back', trail: 'bridge', from: 'east', to: 'fork', start: 10, until: 20, kind: 'release', uses: 1, holder: 'ranger-04', note: '回' },
    ],
    usages: [],
  };
  const plan = planPassage(view(14).net, ledgerFor(book), 14, 'west', 'east');
  assert.equal(plan.outbound.basis, 'permit-channel');
  assert.deepEqual(plan.outbound.permitIds, ['go']);
  assert.equal(plan.returning.basis, 'permit-channel');
  assert.deepEqual(plan.returning.permitIds, ['back']);
  assert.equal(plan.returning.recommended?.distance, 200);
  assert.equal(plan.returning.detourExtra, 250);
  assert.equal(plan.distinctPermits, true);
});

test('half-open windows, expiry and consumption state follow the observation minute', () => {
  const permit = permits.permits[1]!; // back-release [10,14), one usage at 11
  assert.equal(statusOf(permit, permits.usages, 13).state, 'used');
  assert.deepEqual(statusOf(permit, permits.usages, 13).codes, ['used']);
  assert.equal(statusOf(permit, permits.usages, 14).state, 'expired');
  assert.deepEqual(statusOf(permit, permits.usages, 14).codes.sort(), ['expired', 'used']);
  const fresh = { ...permits.permits[0]!, start: 10, until: 20, uses: 1 };
  assert.equal(statusOf(fresh, [], 9).state, 'not-started');
  assert.equal(statusOf(fresh, [], 10).state, 'available');
  assert.equal(statusOf(fresh, [], 19).state, 'available');
  assert.equal(statusOf(fresh, [], 20).state, 'expired');

  const wrongWay = decideCrossing(view(14).net, mainLedger(), 'bridge', 'east', 'fork', 12);
  assert.equal(wrongWay.allowed, false);
  assert.ok(wrongWay.blockers.some(b => b.code === 'wrong-direction'));
});

test('one permit cannot back two actual crossings in one verified walk', () => {
  // west -> fork, cross the channel fork->east, loop back via the shore detour
  // to fork, then cross the same directed channel a second time to east.
  const walk = ['ramp', 'bridge', 'board', 'bend', 'shore', 'bridge'];
  const solo: PermitBook = {
    edition: 'bay-v1', name: 'solo',
    permits: [{ id: 'solo-pass', trail: 'bridge', from: 'fork', to: 'east', start: 0, until: 1_000_000, kind: 'regular', uses: 1, holder: 'ranger-04', note: '一次' }],
    usages: [],
  };
  const ledger = ledgerFor(solo);
  const observed = inspectWalk(buildPermitMap(view(14).net, ledger, 14).map, 'west', walk);
  assert.equal(observed.valid, true);
  assert.throws(
    () => evaluateWalkClaims(view(14).net, ledger, 14, walk, observed.visited),
    /cannot consume a valid permit|already assigned|reuse/,
  );

  const pair: PermitBook = {
    edition: 'bay-v1', name: 'pair',
    permits: [
      { id: 'pa', trail: 'bridge', from: 'fork', to: 'east', start: 0, until: 1_000_000, kind: 'regular', uses: 1, holder: 'ranger-04', note: 'a' },
      { id: 'pb', trail: 'bridge', from: 'fork', to: 'east', start: 0, until: 1_000_000, kind: 'regular', uses: 1, holder: 'ranger-04', note: 'b' },
    ],
    usages: [],
  };
  const pairLedger = ledgerFor(pair);
  const pairObserved = inspectWalk(buildPermitMap(view(14).net, pairLedger, 14).map, 'west', walk);
  assert.equal(pairObserved.valid, true);
  const claims = evaluateWalkClaims(view(14).net, pairLedger, 14, walk, pairObserved.visited);
  assert.deepEqual(claims.map(c => c.permit), ['pa', 'pb']);
});

test('handover reconciliation matches the archive or reports every remaining-count dispute', () => {
  const ledger = mainLedger();
  const ok = reconcileHandover(ledger, handoverRecord);
  assert.equal(ok.matched, true);
  assert.deepEqual(ok.entries.filter(e => !e.match).map(e => e.id), []);
  const stale = reconcileHandover(ledger, staleHandoverRecord);
  assert.equal(stale.matched, false);
  const dispute = stale.entries.find(e => e.id === 'back-release')!;
  assert.deepEqual([dispute.recorded, dispute.actual, dispute.match], [1, 0, false]);
  const unknown = reconcileHandover(ledger, { at: 14, remaining: { 'out-release': 1, 'back-release': 0, 'regular-pass': 1, 'ghost': 1 } });
  assert.deepEqual(unknown.unknownInRecord, ['ghost']);
  const missing = reconcileHandover(ledger, { at: 14, remaining: { 'out-release': 1 } });
  assert.deepEqual(missing.missingInRecord.sort(), ['back-release', 'regular-pass']);
  assert.throws(() => reconcileHandover(ledger, { remaining: { 'BAD': 1 } }), /lower-case identifier/);
});

test('verified slips bind permit claims and re-check them at the slip minute', () => {
  const review = view(11);
  const ledger = ledgerFor(historyPermits);
  const slip = markInspection(review, 'west', ['ramp', 'bridge'], ledger);
  assert.equal(slip.distance, 200);
  assert.deepEqual(slip.passes.map(c => c.permit), ['hist-out']);
  assert.equal(validateSlip(review, slip, ledger).ok, true);
  const withoutArchive = validateSlip(review, slip, mergePermitBooks(chartFrozen, []));
  assert.equal(withoutArchive.ok, false);
  assert.match(withoutArchive.reason ?? '', /different permit evidence/);

  const claim = slip.passes[0]!;
  const expiredBook: PermitBook = {
    ...historyPermits,
    permits: [{ ...historyPermits.permits[0]!, start: 0, until: 10 }],
  };
  const expired = verifyPassClaims(review.net, ledgerFor(expiredBook), { ...slip, checksum: 'other' });
  assert.equal(expired.ok, false);
  assert.deepEqual(expired.checks[0]!.codes, ['expired']);

  const stolenBook: PermitBook = {
    ...historyPermits,
    usages: [{ permit: 'hist-out', inspector: 'other-inspector', minute: 10, slip: '', note: '别人已用' }],
  };
  const stolen = verifyPassClaims(review.net, ledgerFor(stolenBook), slip);
  assert.equal(stolen.ok, false);
  assert.ok(stolen.checks[0]!.codes.includes('used-by-other'));

  const linkedBook: PermitBook = {
    ...historyPermits,
    usages: [{ permit: 'hist-out', inspector: 'ranger-04', minute: 11, slip: slip.checksum, note: '本单消耗' }],
  };
  const linked = verifyPassClaims(review.net, ledgerFor(linkedBook), slip);
  assert.equal(linked.ok, true);
});

async function cliWorkspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pq-permit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = Object.fromEntries(
    ['map', 'works', 'ranger', 'permits-json', 'permits', 'record', 'record-bad', 'history', 'walk', 'slip', 'bad'].map(
      name => [name, join(root, name)],
    ),
  ) as Record<string, string>;
  await writeFile(paths.map, chartBytes);
  await writeFile(paths.works, worksBytes);
  await writeFile(paths.ranger, JSON.stringify(ranger));
  await writeFile(paths['permits-json'], JSON.stringify(permits));
  await writeFile(paths.record, JSON.stringify(handoverRecord));
  await writeFile(paths['record-bad'], JSON.stringify(staleHandoverRecord));
  await writeFile(paths.history, historyPermitFile());
  await writeFile(paths.walk, JSON.stringify({ origin: 'west', trails: ['ramp', 'bridge'] }));
  await writeFile(paths.bad, permitFile().subarray(0, -5));
  return paths;
}

function cli(args: string[], expected = 0) {
  const result = spawnSync(process.execPath, ['dist/src/main.js', ...args], { encoding: 'utf8', timeout: 8000 });
  if (result.error) {
    throw result.error;
  }
  assert.equal(result.status, expected, result.stdout + '\n' + result.stderr);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

test('CLI packs and reads permit archives and exposes the new commands in help', async t => {
  const w = await cliWorkspace(t);
  const help = cli(['--help']);
  const commands = help.commands as string[];
  assert.ok(commands.some(line => line.startsWith('pack-permits ')));
  assert.ok(commands.some(line => line.startsWith('permits ')));
  assert.ok(commands.some(line => line.startsWith('pass ')));
  assert.ok(commands.some(line => line.startsWith('handover ')));
  const packed = cli(['pack-permits', w['permits-json'], w.permits]);
  assert.equal(packed.bytes, permitFile().length);
  assert.deepEqual(await readFile(w.permits), permitFile());
  const read = cli(['permits', w.permits]);
  assert.equal((read.permits as unknown[]).length, 3);
});

test('CLI pass answers direction, outbound permit and detour and rejects corrupt archives', async t => {
  const w = await cliWorkspace(t);
  cli(['pack-permits', w['permits-json'], w.permits]);
  const report = cli(['pass', w.map, w.ranger, '14', 'west', 'east', w.works, w.permits]) as unknown as {
    conclusion: { allowedDirections: string[]; returning: { distance: number; detourExtra: number } };
    outbound: { permitIds: string[] };
    returning: { basis: string };
  };
  assert.match(report.conclusion.allowedDirections[0]!, /out-release/);
  assert.deepEqual(report.outbound.permitIds, ['out-release']);
  assert.equal(report.conclusion.returning.distance, 450);
  assert.equal(report.conclusion.returning.detourExtra, 250);
  assert.equal(report.returning.basis, 'detour');

  const alias = cli(['permit-route', w.map, w.ranger, '14', 'west', 'east', w.permits, w.works]);
  assert.equal((alias as { minute: number }).minute, 14);

  const corrupt = cli(['pass', w.map, w.ranger, '14', 'west', 'east', w.works, w.bad], 1);
  assert.equal(corrupt.kind, 'format');
});

test('CLI handover reconciles records regardless of argument order and flags disputes', async t => {
  const w = await cliWorkspace(t);
  cli(['pack-permits', w['permits-json'], w.permits]);
  const ok = cli(['handover', w.record, w.permits]) as unknown as { matched: boolean };
  assert.equal(ok.matched, true);
  const reversed = cli(['handover', w.permits, w.record]) as unknown as { matched: boolean };
  assert.equal(reversed.matched, true);
  const uniform = cli(['handover', w.map, w.ranger, '14', w.record, w.permits]) as unknown as { matched: boolean };
  assert.equal(uniform.matched, true);
  const stale = cli(['handover', w['record-bad'], w.permits], 2) as unknown as { matched: boolean };
  assert.equal(stale.matched, false);
});

test('CLI mark and check re-verify a permit-backed historical inspection', async t => {
  const w = await cliWorkspace(t);
  const marked = cli(['mark', w.map, w.ranger, '11', w.walk, w.slip, w.works, w.history]);
  assert.equal(marked.permits, 1);
  const receipt = JSON.parse(await readFile(w.slip, 'utf8')) as { checksum: string; passes: unknown[] };
  assert.equal(receipt.passes.length, 1);
  const checked = cli(['check', w.map, w.ranger, '11', w.slip, w.works, w.history]) as unknown as {
    ok: boolean; permits: { ok: boolean };
  };
  assert.equal(checked.ok, true);
  assert.equal(checked.permits.ok, true);
  const missing = cli(['check', w.map, w.ranger, '11', w.slip, w.works], 2) as unknown as { ok: boolean; reason: string };
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /different permit evidence/);
});
