import { integer, MapFault } from '../format/binary.js';
import type { FrozenPermitBook, Permit, PermitBook, PermitKind, PermitUsage } from '../format/permits.js';
import type { FrozenChart } from '../format/trails.js';
import { shortest, shortestExcluding, routeMap, trailPrice, type Hop, type Route, type RouteMap } from './routes.js';
import type { State } from './plan.js';

/**
 * Permit ledger: several signed permit archives merged with the same
 * de-duplication and conflict rules as the works overlays.
 */
export interface LedgerPermit extends Permit {
  source: string;
  fingerprint: string;
}

export interface LedgerUsage extends PermitUsage {
  source: string;
}

export interface Ledger {
  edition: string | null;
  permits: Map<string, LedgerPermit>;
  usages: LedgerUsage[];
  sources: string[];
}

export function emptyLedger(): Ledger {
  return { edition: null, permits: new Map(), usages: [], sources: [] };
}

function stable(value: unknown): string {
  if (value && typeof value === 'object') {
    if (Array.isArray(value)) {
      return `[${value.map(stable).join(',')}]`;
    }
    return `{${Object.keys(value as Record<string, unknown>).sort()
      .map(key => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function mergePermitBooks(
  chart: Pick<FrozenChart, 'edition' | 'trails'> | undefined,
  books: FrozenPermitBook[],
): Ledger {
  integer(books.length, 'permit documents', 0, 32);
  const ledger = emptyLedger();
  const names = new Map<string, string>();
  const permitText = new Map<string, string>();
  const usageText = new Set<string>();
  const sourceSet = new Set<string>();
  let edition: string | null = null;

  for (const doc of books) {
    if (chart && doc.edition !== chart.edition) {
      throw new MapFault('conflict', `permit file ${doc.name} belongs to another chart`);
    }
    if (!chart) {
      if (edition === null) {
        edition = doc.edition;
      } else if (edition !== doc.edition) {
        throw new MapFault('conflict', 'permit archives belong to different chart editions');
      }
    }
    const prior = names.get(doc.name);
    if (prior) {
      if (prior !== doc.fingerprint) {
        throw new MapFault('conflict', `permit file ${doc.name} has two different versions`);
      }
      continue;
    }
    names.set(doc.name, doc.fingerprint);
    sourceSet.add(doc.fingerprint);

    for (const row of doc.permits) {
      if (chart) {
        const trail = chart.trails.find(item => item.id === row.trail);
        if (!trail) {
          throw new MapFault('unknown', `permit ${row.id} references unknown trail ${row.trail}`);
        }
        const endpoints = new Set([trail.from, trail.to]);
        if (!endpoints.has(row.from) || !endpoints.has(row.to) || row.from === row.to) {
          throw new MapFault('contract', `permit ${row.id} direction does not match trail ${row.trail}`);
        }
        if (trail.oneway && !(row.from === trail.from && row.to === trail.to)) {
          throw new MapFault('contract', `permit ${row.id} reverses the one-way trail ${row.trail}`);
        }
      }
      const text = stable(row);
      const old = permitText.get(row.id);
      if (old) {
        if (old !== text) {
          throw new MapFault('conflict', `two descriptions of permit ${row.id}`);
        }
        continue;
      }
      permitText.set(row.id, text);
      ledger.permits.set(row.id, { ...row, source: doc.name, fingerprint: doc.fingerprint });
    }

    for (const row of doc.usages) {
      const key = stable(row);
      if (usageText.has(key)) {
        continue;
      }
      usageText.add(key);
      ledger.usages.push({ ...row, source: doc.name });
    }
  }

  for (const row of ledger.usages) {
    if (!ledger.permits.has(row.permit)) {
      throw new MapFault('contract', `usage record references unknown permit ${row.permit}`);
    }
  }
  ledger.sources = [...sourceSet].sort();
  ledger.edition = edition ?? (chart ? chart.edition : null);
  return ledger;
}

export type PermitState = 'available' | 'not-started' | 'expired' | 'used';

export interface UsedBy {
  inspector: string;
  minute: number;
  slip: string;
}

export interface PermitStatus {
  id: string;
  kind: PermitKind;
  trail: string;
  from: string;
  to: string;
  start: number;
  until: number;
  uses: number;
  used: number;
  remaining: number;
  state: PermitState;
  /** All blocking codes that apply at the observation minute. */
  codes: string[];
  usedBy: UsedBy[];
}

export function statusOf(permit: Permit, usages: readonly PermitUsage[], minute: number): PermitStatus {
  const rows = usages.filter(row => row.permit === permit.id);
  const used = rows.length;
  const remaining = Math.max(0, permit.uses - used);
  const codes: string[] = [];
  let state: PermitState;
  if (minute < permit.start) {
    state = 'not-started';
    codes.push('not-started');
  } else if (minute >= permit.until) {
    state = 'expired';
    codes.push('expired');
  } else {
    state = 'available';
  }
  if (used >= permit.uses) {
    codes.push('used');
    if (state === 'available') {
      state = 'used';
    }
  }
  return {
    id: permit.id, kind: permit.kind, trail: permit.trail, from: permit.from, to: permit.to,
    start: permit.start, until: permit.until, uses: permit.uses, used, remaining, state, codes,
    usedBy: rows.map(row => ({ inspector: row.inspector, minute: row.minute, slip: row.slip })),
  };
}

export type BlockerCode =
  | 'expired' | 'not-started' | 'used' | 'wrong-direction'
  | 'closed' | 'width' | 'slope' | 'surface' | 'bridge' | 'unknown-trail' | 'reused';

export interface CrossingBlocker {
  permit?: string;
  code: BlockerCode;
  detail: string;
  orders?: string[];
  usedBy?: UsedBy[];
}

export interface CrossingDecision {
  trail: string;
  from: string;
  to: string;
  minute: number;
  allowed: boolean;
  /** Deterministically chosen valid permit (earliest expiry, then id). */
  permit: LedgerPermit | null;
  candidates: PermitStatus[];
  statuses: PermitStatus[];
  /** Blockers for the requested orientation itself. */
  blockers: CrossingBlocker[];
  /** Permits that point the opposite way (diagnostic for the reverse leg). */
  opposite: CrossingBlocker[];
}

function candidateOrder(left: PermitStatus, right: PermitStatus): number {
  return left.until - right.until || left.id.localeCompare(right.id);
}

/**
 * Decide whether one exact directed crossing of a controlled trail may be
 * recommended at `minute`. Viewing only: this never mutates the ledger.
 */
export function decideCrossing(
  net: RouteMap | undefined,
  ledger: Ledger,
  trailId: string,
  from: string,
  to: string,
  minute: number,
): CrossingDecision {
  const rows = [...ledger.permits.values()].filter(permit => permit.trail === trailId);
  const statuses = rows.map(permit => statusOf(permit, ledger.usages, minute));
  const blockers: CrossingBlocker[] = [];
  const opposite: CrossingBlocker[] = [];
  const candidates: PermitStatus[] = [];

  for (const status of statuses) {
    const permit = ledger.permits.get(status.id)!;
    const directionOk = permit.from === from && permit.to === to;
    if (!directionOk) {
      opposite.push({
        permit: status.id, code: 'wrong-direction',
        detail: `permit ${status.id} authorizes ${permit.from}->${permit.to} but the crossing is ${from}->${to}`,
      });
      continue;
    }
    if (status.codes.length) {
      for (const code of status.codes) {
        blockers.push({
          permit: status.id, code: code as BlockerCode,
          detail: describeBlocker(code, status),
          ...(code === 'used' ? { usedBy: status.usedBy } : {}),
        });
      }
      continue;
    }
    candidates.push(status);
  }
  candidates.sort(candidateOrder);

  let physicallyBlocked = false;
  if (net) {
    const entry = net.considered.get(trailId);
    if (!entry) {
      throw new MapFault('unknown', `trail ${trailId} is outside this chart`);
    }
    for (const reason of entry.reason) {
      // A `closed` order is the coarse time-window record that the retained
      // single-person channel refines: a valid channel permit overrides it.
      // Physical/profile limits still apply to the crossing.
      if (reason.type === 'closed') {
        continue;
      }
      physicallyBlocked = true;
      blockers.push({ code: reason.type, detail: reason.detail, orders: reason.orders });
    }
  }

  const chosenStatus = candidates[0] ?? null;
  const allowed = !physicallyBlocked && chosenStatus !== null;
  if (!allowed && candidates.length === 0) {
    blockers.push(...opposite);
  }
  return {
    trail: trailId, from, to, minute, allowed,
    permit: allowed ? ledger.permits.get(chosenStatus!.id) ?? null : null,
    candidates, statuses, blockers, opposite,
  };
}

function describeBlocker(code: string, status: PermitStatus): string {
  switch (code) {
    case 'expired':
      return `permit ${status.id} expired at minute ${status.until}`;
    case 'not-started':
      return `permit ${status.id} is not valid until minute ${status.start}`;
    case 'used': {
      const who = status.usedBy.map(row => `${row.inspector}@${row.minute}`).join(', ');
      return `permit ${status.id} was already consumed by another inspection (${who || 'usage record'})`;
    }
    default:
      return `permit ${status.id} is not usable (${code})`;
  }
}

export interface PermitBacking {
  key: string;
  decision: CrossingDecision;
}

export interface PermitMap {
  map: RouteMap;
  backing: Map<string, CrossingDecision>;
  channelIds: string[];
}

export function crossingKey(trail: string, from: string, to: string): string {
  return `${trail}|${from}>${to}`;
}

/**
 * Build a routing map in which every permit-controlled channel edge is removed
 * from the ordinary evidence graph and re-added only for a direction that has
 * a currently valid, unused permit. All other edges keep their works/profile
 * filtering.
 */
export function buildPermitMap(net: RouteMap, ledger: Ledger, minute: number): PermitMap {
  const channelIds = [...new Set([...ledger.permits.values()].map(permit => permit.trail))]
    .sort((a, b) => a.localeCompare(b));
  const channelSet = new Set(channelIds);
  const adjacency = new Map<string, Hop[]>();
  for (const [vertex, hops] of net.adjacency) {
    adjacency.set(vertex, hops.filter(hop => !channelSet.has(hop.trail.id)).map(hop => ({ ...hop })));
  }
  for (const id of net.chart.vertices.map(v => v.id)) {
    if (!adjacency.has(id)) {
      adjacency.set(id, []);
    }
  }
  const backing = new Map<string, CrossingDecision>();
  for (const trailId of channelIds) {
    const trail = net.chart.trails.find(item => item.id === trailId);
    if (!trail) {
      throw new MapFault('unknown', `permit channel trail ${trailId} is outside this chart`);
    }
    const orientations: Array<[string, string]> = [[trail.from, trail.to]];
    if (!trail.oneway) {
      orientations.push([trail.to, trail.from]);
    }
    for (const [from, to] of orientations) {
      const decision = decideCrossing(net, ledger, trailId, from, to, minute);
      backing.set(crossingKey(trailId, from, to), decision);
      if (decision.allowed && decision.permit) {
        const cost = trailPrice(trail);
        adjacency.get(from)!.push({ from, to, trail, cost });
      }
    }
  }
  return { map: { ...net, adjacency }, backing, channelIds };
}

export interface ChannelCrossingView {
  trail: string;
  from: string;
  to: string;
  distance: number;
  permitId: string | null;
  permitKind: PermitKind | null;
  candidates: { id: string; kind: PermitKind; until: number; remaining: number }[];
  blockers: CrossingBlocker[];
}

export interface LegPlan {
  from: string;
  to: string;
  recommended: Route | null;
  basis: 'permit-channel' | 'detour' | 'plain' | 'blocked';
  crossings: ChannelCrossingView[];
  detour: Route | null;
  channelRoute: Route | null;
  detourDistance: number | null;
  directDistance: number | null;
  detourExtra: number | null;
  blockers: CrossingBlocker[];
  permitIds: string[];
}

export interface LedgerSummaryRow {
  id: string;
  kind: PermitKind;
  trail: string;
  direction: string;
  start: number;
  until: number;
  uses: number;
  used: number;
  remaining: number;
  state: PermitState;
  usedBy: UsedBy[];
}

export interface LedgerSummary {
  sources: string[];
  permits: LedgerSummaryRow[];
  permitCount: number;
  remainingTotal: number;
  usedTotal: number;
}

export function ledgerSummary(ledger: Ledger, minute: number): LedgerSummary {
  const rows = [...ledger.permits.values()]
    .map(permit => statusOf(permit, ledger.usages, minute))
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(status => ({
      id: status.id, kind: status.kind, trail: status.trail,
      direction: `${status.from}->${status.to}`, start: status.start, until: status.until,
      uses: status.uses, used: status.used, remaining: status.remaining, state: status.state,
      usedBy: status.usedBy,
    }));
  return {
    sources: ledger.sources, permits: rows, permitCount: rows.length,
    remainingTotal: rows.reduce((sum, row) => sum + row.remaining, 0),
    usedTotal: rows.reduce((sum, row) => sum + row.used, 0),
  };
}

interface AssignmentState {
  usedPermits: Set<string>;
}

function assignCrossing(
  decision: CrossingDecision | undefined,
  assignment: AssignmentState,
): { permitId: string | null; blockers: CrossingBlocker[] } {
  if (!decision) {
    return { permitId: null, blockers: [{ code: 'unknown-trail', detail: 'no permit decision for channel crossing' }] };
  }
  const free = decision.candidates.find(status => !assignment.usedPermits.has(status.id));
  if (!free) {
    const reused = decision.permit ? assignment.usedPermits.has(decision.permit.id) : false;
    return {
      permitId: null,
      blockers: [
        ...decision.blockers,
        { code: 'reused', detail: reused
          ? `every valid permit for ${decision.from}->${decision.to} is already assigned to another crossing of this inspection`
          : `no unused permit covers ${decision.from}->${decision.to}` },
      ],
    };
  }
  assignment.usedPermits.add(free.id);
  return { permitId: free.id, blockers: decision.blockers };
}

function buildLeg(
  net: RouteMap,
  physical: RouteMap,
  permitMap: PermitMap,
  from: string,
  to: string,
  assignment: AssignmentState,
): LegPlan {
  const channelSet = new Set(permitMap.channelIds);
  const channelRoute = shortest(permitMap.map, from, to);
  const detour = shortestExcluding(net, from, to, permitMap.channelIds);
  // Nominal line through the controlled channel on the unchanged topology,
  // ignoring the current works closure, for the detour-extra estimate.
  const baseline = shortest(physical, from, to);

  const channelSteps = (channelRoute?.steps ?? []).filter(step => channelSet.has(step.trail));
  const crossings: ChannelCrossingView[] = [];
  const permitIds: string[] = [];
  const blockers: CrossingBlocker[] = [];
  let assignmentOk = channelSteps.length > 0;

  for (const step of channelSteps) {
    const decision = permitMap.backing.get(crossingKey(step.trail, step.from, step.to));
    const assigned = assignCrossing(decision, assignment);
    if (!assigned.permitId) {
      assignmentOk = false;
    } else {
      permitIds.push(assigned.permitId);
    }
    blockers.push(...assigned.blockers);
    const status = decision?.statuses.find(item => item.id === assigned.permitId)
      ?? decision?.candidates[0];
    crossings.push({
      trail: step.trail, from: step.from, to: step.to, distance: step.distance,
      permitId: assigned.permitId,
      permitKind: status?.kind ?? null,
      candidates: (decision?.candidates ?? []).map(item => ({
        id: item.id, kind: item.kind, until: item.until, remaining: item.remaining,
      })),
      blockers: assigned.blockers,
    });
  }

  const directDistance = baseline?.distance ?? channelRoute?.distance ?? null;
  const detourExtra = detour && directDistance !== null ? detour.distance - directDistance : null;

  let recommended: Route | null;
  let basis: LegPlan['basis'];
  if (channelSteps.length > 0 && assignmentOk && channelRoute) {
    recommended = channelRoute;
    basis = 'permit-channel';
  } else if (detour) {
    recommended = detour;
    basis = 'detour';
  } else if (channelRoute) {
    recommended = channelRoute;
    basis = 'plain';
  } else {
    recommended = null;
    basis = 'blocked';
  }

  // Aggregate the directional blockers for every controlled orientation that
  // the journey might have wanted, so the caller can explain a missing channel.
  if (crossings.length === 0) {
    for (const trailId of permitMap.channelIds) {
      const trail = net.chart.trails.find(item => item.id === trailId);
      if (!trail) {
        continue;
      }
      const orientations: Array<[string, string]> = [[trail.from, trail.to]];
      if (!trail.oneway) {
        orientations.push([trail.to, trail.from]);
      }
      for (const [a, b] of orientations) {
        const decision = permitMap.backing.get(crossingKey(trailId, a, b));
        if (decision && !decision.allowed) {
          blockers.push(...decision.blockers);
        }
      }
    }
  }

  return {
    from, to, recommended, basis, crossings, detour, channelRoute,
    detourDistance: detour?.distance ?? null, directDistance, detourExtra,
    blockers: dedupeBlockers(blockers), permitIds,
  };
}

function dedupeBlockers(rows: CrossingBlocker[]): CrossingBlocker[] {
  const seen = new Set<string>();
  const result: CrossingBlocker[] = [];
  for (const row of rows) {
    const key = `${row.permit ?? ''}|${row.code}|${row.detail}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(row);
  }
  return result;
}

export interface DirectionStatus {
  trail: string;
  from: string;
  to: string;
  distance: number;
  allowed: boolean;
  permitId: string | null;
  permitKind: PermitKind | null;
  state: PermitState | null;
  blockers: CrossingBlocker[];
}

export interface PassagePlan {
  minute: number;
  from: string;
  to: string;
  directions: DirectionStatus[];
  outbound: LegPlan;
  returning: LegPlan;
  ledger: LedgerSummary;
  distinctPermits: boolean;
  warnings: string[];
}

/**
 * Answer the shift questions for one inspection journey FROM->TO that must
 * also return TO->FROM: which channel end is currently open, which return
 * line is actually feasible, and the detour distance when the channel cannot
 * be used. Pure planning: no permit or ledger state is modified.
 */
export function planPassage(
  net: RouteMap,
  ledger: Ledger,
  minute: number,
  from: string,
  to: string,
): PassagePlan {
  const permitMap = buildPermitMap(net, ledger, minute);
  const openStates = new Map<string, State>(net.chart.trails.map(trail => [
    trail.id, { trail, width: trail.width, closed: false, orders: [] },
  ]));
  const physical = routeMap(net.chart, openStates, net.profile);
  const summary = ledgerSummary(ledger, minute);
  const stateById = new Map(summary.permits.map(row => [row.id, row.state]));
  const assignment: AssignmentState = { usedPermits: new Set() };
  const outbound = buildLeg(net, physical, permitMap, from, to, assignment);
  const returning = buildLeg(net, physical, permitMap, to, from, assignment);

  const directions: DirectionStatus[] = [];
  for (const trailId of permitMap.channelIds) {
    const trail = net.chart.trails.find(item => item.id === trailId)!;
    const orientations: Array<[string, string]> = [[trail.from, trail.to]];
    if (!trail.oneway) {
      orientations.push([trail.to, trail.from]);
    }
    for (const [a, b] of orientations) {
      const decision = permitMap.backing.get(crossingKey(trailId, a, b))!;
      directions.push({
        trail: trailId, from: a, to: b, distance: trail.distance,
        allowed: decision.allowed,
        permitId: decision.permit?.id ?? null,
        permitKind: decision.permit?.kind ?? null,
        state: decision.permit ? stateById.get(decision.permit.id) ?? null : null,
        blockers: dedupeBlockers(decision.blockers),
      });
    }
  }

  const allAssigned = [...outbound.permitIds, ...returning.permitIds];
  const distinctPermits = new Set(allAssigned).size === allAssigned.length;
  const warnings: string[] = [];
  if (!distinctPermits) {
    warnings.push('the planned round trip would reuse one permit for two actual crossings');
  }
  if (outbound.basis === 'blocked') {
    warnings.push(`no feasible outbound line from ${from} to ${to} at minute ${minute}`);
  }
  if (returning.basis === 'blocked') {
    warnings.push(`no feasible return line from ${to} to ${from} at minute ${minute}`);
  }

  return {
    minute, from, to, directions, outbound, returning,
    ledger: summary, distinctPermits, warnings,
  };
}

export interface WalkClaim {
  permit: string;
  trail: string;
  from: string;
  to: string;
  minute: number;
}

/**
 * Attach one distinct valid permit to every permit-channel step of a manually
 * verified walk. Throws when a channel crossing has no usable permit or when
 * one permit would back more than one actual crossing.
 */
export function evaluateWalkClaims(
  net: RouteMap,
  ledger: Ledger,
  minute: number,
  trailIds: readonly string[],
  visited: readonly string[],
): WalkClaim[] {
  const permitMap = buildPermitMap(net, ledger, minute);
  const claims: WalkClaim[] = [];
  const used = new Set<string>();
  for (let index = 0; index < trailIds.length; index += 1) {
    const trailId = trailIds[index]!;
    if (!permitMap.channelIds.includes(trailId)) {
      continue;
    }
    const from = visited[index]!;
    const to = visited[index + 1]!;
    const decision = permitMap.backing.get(crossingKey(trailId, from, to));
    const assigned = assignCrossing(decision, { usedPermits: used });
    if (!assigned.permitId) {
      const detail = assigned.blockers.map(row => row.detail).join('; ') || 'no valid permit';
      throw new MapFault('conflict', `walk crossing ${from}->${to} on ${trailId} cannot consume a valid permit: ${detail}`);
    }
    claims.push({ permit: assigned.permitId, trail: trailId, from, to, minute });
  }
  return claims;
}

export interface ClaimCheck {
  permit: string;
  ok: boolean;
  codes: string[];
  detail: string;
}

export interface SlipLike {
  minute: number;
  checksum: string;
  passes: WalkClaim[];
}

/**
 * Re-check a previously verified inspection against the permit archives as
 * supplied. Window and direction are evaluated at the slip's own minute, so
 * historical inspections are judged by the permits actually in force then.
 * A consumption recorded by another inspection invalidates the claim; a usage
 * row linked to this slip's checksum is its own recorded consumption.
 */
export function verifyPassClaims(
  net: RouteMap,
  ledger: Ledger,
  slip: SlipLike,
): { ok: boolean; checks: ClaimCheck[] } {
  const checks: ClaimCheck[] = [];
  for (const claim of slip.passes) {
    const codes: string[] = [];
    const permit = ledger.permits.get(claim.permit);
    if (!permit) {
      checks.push({
        permit: claim.permit, ok: false, codes: ['missing-permit'],
        detail: `permit ${claim.permit} is absent from the supplied permit archives`,
      });
      continue;
    }
    if (permit.trail !== claim.trail || permit.from !== claim.from || permit.to !== claim.to) {
      codes.push('wrong-direction');
    }
    if (claim.minute < permit.start) {
      codes.push('not-started');
    } else if (claim.minute >= permit.until) {
      codes.push('expired');
    }
    const trail = net.chart.trails.find(item => item.id === permit.trail);
    if (trail?.oneway && !(permit.from === trail.from && permit.to === trail.to)) {
      codes.push('wrong-direction');
    }
    const usages = ledger.usages.filter(row => row.permit === permit.id);
    const linked = usages.filter(row => row.slip && row.slip === slip.checksum);
    if (linked.length === 0 && usages.length > 0) {
      codes.push('used-by-other');
    }
    const detail = codes.length
      ? codes.map(code => describeClaimCode(code, permit, usages)).join('; ')
      : linked.length
        ? `permit ${permit.id} valid at minute ${claim.minute} and its consumption is linked to this slip`
        : `permit ${permit.id} was valid for ${claim.from}->${claim.to} at minute ${claim.minute}`;
    checks.push({ permit: permit.id, ok: codes.length === 0, codes, detail });
  }
  return { ok: checks.every(check => check.ok), checks };
}

function describeClaimCode(code: string, permit: Permit, usages: PermitUsage[]): string {
  switch (code) {
    case 'expired':
      return `permit ${permit.id} expired at minute ${permit.until}`;
    case 'not-started':
      return `permit ${permit.id} starts at minute ${permit.start}`;
    case 'wrong-direction':
      return `permit ${permit.id} direction ${permit.from}->${permit.to} does not match the recorded crossing`;
    case 'used-by-other': {
      const who = usages.map(row => `${row.inspector}@${row.minute}`).join(', ');
      return `permit ${permit.id} was consumed by another inspection (${who})`;
    }
    default:
      return `permit ${permit.id} failed ${code}`;
  }
}

export interface HandoverEntry {
  id: string;
  recorded: number | null;
  actual: number;
  match: boolean;
  state: PermitState;
}

export interface HandoverReport {
  at: number | null;
  name: string | null;
  recordedBy: string | null;
  recordPath?: string;
  matched: boolean;
  entries: HandoverEntry[];
  missingInRecord: string[];
  unknownInRecord: string[];
  summary: LedgerSummary;
}

/**
 * Compare the permit remaining counts re-derived from the signed archive with
 * the duty officer's handover record.
 */
export function reconcileHandover(ledger: Ledger, record: unknown): HandoverReport {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new MapFault('contract', 'handover record must be an object');
  }
  const row = record as Record<string, unknown>;
  let at: number | null = null;
  if (row.at !== undefined) {
    at = integer(row.at, 'handover minute', 0, 999_999);
  }
  const name = typeof row.name === 'string' ? row.name : null;
  const recordedBy = typeof row.recordedBy === 'string' ? row.recordedBy : null;

  const recorded = new Map<string, number>();
  if (row.remaining !== undefined) {
    if (!row.remaining || typeof row.remaining !== 'object' || Array.isArray(row.remaining)) {
      throw new MapFault('contract', 'handover remaining must be an object of permit counts');
    }
    for (const [id, value] of Object.entries(row.remaining as Record<string, unknown>)) {
      recorded.set(identifierSafe(id), integer(value, `remaining for ${id}`, 0, 64));
    }
  }
  if (row.entries !== undefined) {
    if (!Array.isArray(row.entries)) {
      throw new MapFault('contract', 'handover entries must be a list');
    }
    for (const item of row.entries as unknown[]) {
      if (!item || typeof item !== 'object') {
        throw new MapFault('contract', 'handover entry must be an object');
      }
      const entry = item as Record<string, unknown>;
      recorded.set(identifierSafe(entry.id), integer(entry.remaining, 'handover remaining', 0, 64));
    }
  }

  const minute = at ?? 0;
  const summary = ledgerSummary(ledger, minute);
  const entries: HandoverEntry[] = summary.permits.map(permit => {
    const value = recorded.get(permit.id) ?? null;
    return {
      id: permit.id, recorded: value, actual: permit.remaining,
      match: value !== null && value === permit.remaining, state: permit.state,
    };
  });
  const known = new Set(summary.permits.map(permit => permit.id));
  const missingInRecord = entries.filter(entry => entry.recorded === null).map(entry => entry.id);
  const unknownInRecord = [...recorded.keys()].filter(id => !known.has(id)).sort();
  const mismatches = entries.filter(entry => entry.recorded !== null && !entry.match);
  return {
    at, name, recordedBy,
    matched: missingInRecord.length === 0 && unknownInRecord.length === 0 && mismatches.length === 0,
    entries, missingInRecord, unknownInRecord, summary,
  };
}

function identifierSafe(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{0,23}$/.test(value)) {
    throw new MapFault('contract', 'handover permit id is not a valid lower-case identifier');
  }
  return value;
}

/** Validate and append one actual consumption, returning the new book. */
export function registerUsage(book: FrozenPermitBook, usage: PermitUsage): PermitBook {
  const permit = book.permits.find(row => row.id === usage.permit);
  if (!permit) {
    throw new MapFault('contract', `usage references unknown permit ${usage.permit}`);
  }
  if (usage.minute < permit.start || usage.minute >= permit.until) {
    throw new MapFault('conflict',
      `permit ${permit.id} is ${usage.minute < permit.start ? 'not yet valid' : 'expired'} at minute ${usage.minute}`);
  }
  const used = book.usages.filter(row => row.permit === permit.id).length;
  if (used >= permit.uses) {
    const who = book.usages.filter(row => row.permit === permit.id).map(row => row.inspector).join(', ');
    throw new MapFault('conflict', `permit ${permit.id} already consumed by ${who || 'a prior inspection'}`);
  }
  const next: PermitBook = { ...book, usages: [...book.usages, usage] };
  return next;
}
