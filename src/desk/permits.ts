import { hash, MapFault, MAX_FILE, strictUtf8 } from '../format/binary.js';
import { decodeChart } from '../format/trails.js';
import { decodeWorks } from '../format/works.js';
import { decodePermits, encodePermits, type PermitUsage } from '../format/permits.js';
import { bounded, fromJson, replace } from './files.js';
import { assembleFrozen, type Review } from './review.js';
import {
  mergePermitBooks,
  planPassage,
  reconcileHandover,
  registerUsage,
  type HandoverReport,
  type Ledger,
  type PassagePlan,
} from '../network/permits.js';

export interface PassContext {
  review: Review;
  ledger: Ledger;
  permitCount: number;
}

function magic(bytes: Buffer): string {
  return bytes.subarray(0, 4).toString('ascii');
}

/**
 * Load a chart, a profile and any number of packed evidence files. Evidence
 * files are recognised by their envelope magic, so works (LKBW) and permit
 * archives (LKPM) may be passed in any order alongside one another.
 */
export async function loadPassContext(
  chartPath: string,
  profilePath: string,
  minute: number,
  evidencePaths: readonly string[],
): Promise<PassContext> {
  const chartBytes = await bounded(chartPath, MAX_FILE);
  const profile = await fromJson(profilePath, 16_384);
  const chart = decodeChart(chartBytes);
  const works = [];
  const books = [];
  for (const path of evidencePaths) {
    const bytes = await bounded(path, MAX_FILE);
    const tag = magic(bytes);
    if (tag === 'LKBW') {
      works.push(decodeWorks(bytes));
    } else if (tag === 'LKPM') {
      books.push(decodePermits(bytes));
    } else {
      throw new MapFault('contract', `evidence file ${path} is not a packed works or permit archive`);
    }
  }
  const review = assembleFrozen(chart, works, profile, minute);
  const ledger = mergePermitBooks(chart, books);
  return { review, ledger, permitCount: books.length };
}

function routeChain(route: PassagePlan['outbound']['recommended']): string {
  if (!route) {
    return '无路';
  }
  const parts = [route.from];
  for (const step of route.steps) {
    parts.push(step.to);
  }
  return parts.join(' → ');
}

/**
 * Headline answer for the shift questions: which end of the channel is open
 * now, the feasible outbound/return lines, the distinct permit assignment and
 * the expected detour distance. The report is pure planning.
 */
export function passageReport(review: Review, ledger: Ledger, from: string, to: string) {
  const plan: PassagePlan = planPassage(review.net, ledger, review.minute, from, to);
  const openDirections = plan.directions.filter(direction => direction.allowed);
  const blockedDirections = plan.directions.filter(direction => !direction.allowed);
  const outbound = plan.outbound;
  const returning = plan.returning;

  const returnVia = returning.basis === 'permit-channel' ? 'permit-channel'
    : returning.basis === 'detour' ? 'detour'
      : returning.basis === 'plain' ? 'plain' : 'blocked';

  const allowedEnds = [...new Set(openDirections.map(direction => direction.from))].sort();
  const conclusion = {
    minute: review.minute,
    allowedEnds,
    allowedDirections: openDirections.map(direction =>
      `${direction.from}→${direction.to}（许可 ${direction.permitId}，${direction.permitKind}）`),
    blockedDirections: blockedDirections.map(direction =>
      `${direction.from}→${direction.to}：${direction.blockers.map(b => b.detail).join('；') || '无有效许可'}`),
    outbound: {
      basis: outbound.basis,
      route: routeChain(outbound.recommended),
      distance: outbound.recommended?.distance ?? null,
      permits: outbound.permitIds,
    },
    returning: {
      basis: returnVia,
      route: routeChain(returning.recommended),
      distance: returning.recommended?.distance ?? null,
      permits: returning.permitIds,
      detourDistance: returning.detourDistance,
      directDistance: returning.directDistance,
      detourExtra: returning.detourExtra,
    },
    distinctPermits: plan.distinctPermits,
    remainingPermits: plan.ledger.remainingTotal,
  };

  return {
    source: review.stamp,
    profile: review.net.profile.name,
    chart: review.net.chart.fingerprint,
    works: review.workSources,
    permits: ledger.sources,
    ...plan,
    conclusion,
  };
}

export async function handoverFromArgs(paths: readonly string[]): Promise<HandoverReport> {
  const permitBytes: Buffer[] = [];
  let record: unknown;
  let recordPath = '';
  for (const path of paths) {
    const bytes = await bounded(path, MAX_FILE);
    if (magic(bytes) === 'LKPM') {
      permitBytes.push(bytes);
    } else {
      const words = strictUtf8(bytes, 'handover record');
      try {
        record = JSON.parse(words) as unknown;
      } catch {
        throw new MapFault('format', 'handover record is not valid JSON');
      }
      recordPath = path;
    }
  }
  if (record === undefined) {
    throw new MapFault('contract', 'handover requires a duty record JSON file');
  }
  if (!permitBytes.length) {
    throw new MapFault('contract', 'handover requires at least one packed permit archive');
  }
  const books = permitBytes.map(decodePermits);
  const ledger = mergePermitBooks(undefined, books);
  const report = reconcileHandover(ledger, record);
  return { ...report, recordPath };
}

/**
 * Accept both the record-first grammar `handover RECORD PERMITS...` and the
 * project-wide uniform grammar `handover CHART PROFILE MINUTE RECORD PERMITS...`
 * (the chart/profile/minute prefix is ignored for reconciliation, which only
 * needs the signed permit archives and the duty record).
 */
export async function handoverCli(args: readonly string[]): Promise<HandoverReport> {
  if (args.length >= 4 && /^\d+$/.test(args[2] ?? '')) {
    const chartLike = await bounded(args[0]!, MAX_FILE).catch(() => null);
    if (chartLike !== null) {
      return handoverFromArgs([args[3]!, ...args.slice(4)]);
    }
  }
  return handoverFromArgs(args);
}

export interface UsageReceipt {
  path: string;
  archive: string;
  permit: string;
  inspector: string;
  minute: number;
  usages: number;
  bytes: number;
  checksum: string;
}

/**
 * Record one actual permit consumption by appending a usage row and atomically
 * rewriting the signed permit archive. This is the only action that consumes
 * a permit; route/view commands never call it.
 */
export async function recordUsage(
  bookPath: string,
  permitId: string,
  inspector: string,
  minute: number,
  slip = '',
  note = '',
  outPath?: string,
): Promise<UsageReceipt> {
  const bytes = await bounded(bookPath, MAX_FILE);
  const book = decodePermits(bytes);
  const usage: PermitUsage = { permit: permitId, inspector, minute, slip, note };
  const updated = registerUsage(book, usage);
  const encoded = encodePermits(updated);
  const target = outPath ?? bookPath;
  await replace(target, encoded);
  return {
    path: target, archive: book.name, permit: permitId, inspector, minute,
    usages: updated.usages.length, bytes: encoded.length,
    checksum: hash(encoded).toString('hex'),
  };
}
