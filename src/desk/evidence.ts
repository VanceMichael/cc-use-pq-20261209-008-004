import { hash, identifier, MapFault } from '../format/binary.js';
import { explainTrail, inspectWalk, type Review } from './review.js';
import {
  buildPermitMap,
  decideCrossing,
  emptyLedger,
  evaluateWalkClaims,
  verifyPassClaims,
  type Ledger,
  type WalkClaim,
} from '../network/permits.js';

export interface WalkSlip {
  source:string;
  chart:string;
  profile:string;
  works:string[];
  minute:number;
  origin:string;
  trails:string[];
  distance:number;
  end:string;
  /** Fingerprints of the signed permit archives used when the walk was verified. */
  permits:string[];
  /** One backed permit consumption per permit-channel crossing in the walk. */
  passes:WalkClaim[];
  checksum:string;
}

function tuple(value:Omit<WalkSlip,'checksum'>) {
  return [value.source,value.chart,value.profile,value.works,value.minute,value.origin,
    value.trails,value.distance,value.end,value.permits,value.passes];
}

export function markInspection(
  review:Review,
  origin:string,
  trailIds:string[],
  ledger:Ledger = emptyLedger(),
):WalkSlip {
  const active = ledger.permits.size>0 ? ledger : emptyLedger();
  const augmented = active.permits.size>0
    ? buildPermitMap(review.net, active, review.minute).map
    : review.net;
  const observation=inspectWalk(augmented,origin,trailIds);
  if (!observation.valid || !observation.destination) {
    const offending=observation.offending;
    const isChannel = offending !== undefined &&
      [...active.permits.values()].some(permit=>permit.trail===offending);
    if (isChannel && offending) {
      const current=observation.visited[observation.visited.length-1]!;
      const trail=review.net.chart.trails.find(row=>row.id===offending);
      const other=trail ? (trail.from===current ? trail.to : trail.from) : undefined;
      if (trail && other) {
        const decision=decideCrossing(review.net,active,offending,current,other,review.minute);
        const allBlockers=[...decision.blockers,...decision.opposite];
        const detail=allBlockers.map(row=>row.detail).join('；') || 'no valid permit';
        throw new MapFault('conflict',`walk could not be verified: channel ${offending} ${current}->${other} is not usable: ${detail}`);
      }
    }
    throw new MapFault('conflict',`walk could not be verified: ${observation.cause}`);
  }
  const passes = active.permits.size>0
    ? evaluateWalkClaims(review.net,active,review.minute,trailIds,observation.visited)
    : [];
  const slip={ source:review.stamp,chart:review.net.chart.fingerprint,profile:review.net.profile.name,
    works:review.workSources,minute:review.minute,origin,trails:[...trailIds],distance:observation.distance,
    end:observation.destination,permits:active.sources,passes };
  return {...slip,checksum:hash(JSON.stringify(tuple(slip))).toString('hex')};
}

export function markWalk(review:Review, origin:string, trailIds:string[]):WalkSlip {
  return markInspection(review,origin,trailIds);
}

function slipFields(receipt:unknown):WalkSlip {
  if (!receipt || typeof receipt!=='object' || Array.isArray(receipt)) {
    throw new MapFault('contract','walk slip must be an object');
  }
  const value=receipt as Partial<WalkSlip>;
  if (typeof value.checksum!=='string' || typeof value.source!=='string' || !Array.isArray(value.trails)) {
    throw new MapFault('contract','walk slip lacks evidence fields');
  }
  return {
    ...(value as WalkSlip),
    works: Array.isArray(value.works) ? value.works : [],
    permits: Array.isArray(value.permits) ? value.permits : [],
    passes: Array.isArray(value.passes) ? value.passes : [],
  };
}

export function validateSlip(review:Review, receipt:unknown, ledger?:Ledger) {
  const value=slipFields(receipt);
  const digest=hash(JSON.stringify(tuple(value))).toString('hex');
  if (value.checksum!==digest) {
    return {ok:false,reason:'slip checksum differs'};
  }
  if (value.source!==review.stamp) {
    return {ok:false,reason:'slip has different source inputs'};
  }
  const active = ledger && ledger.permits.size>0 ? ledger : emptyLedger();
  const evidenceMatches = JSON.stringify([...value.permits].sort()) ===
    JSON.stringify([...active.sources].sort());
  if (value.passes.length>0 && !evidenceMatches) {
    return {ok:false,reason:'slip has different permit evidence'};
  }
  let permitCheck:ReturnType<typeof verifyPassClaims> | null=null;
  if (value.passes.length>0) {
    permitCheck=verifyPassClaims(review.net,active,value);
    if (!permitCheck.ok) {
      return {
        ok:false,
        reason:`permit re-check failed: ${permitCheck.checks.filter(check=>!check.ok).map(check=>check.detail).join('；')}`,
        checkedTrails:value.trails.length,distance:value.distance,permits:permitCheck,
      };
    }
  }
  const correct=markInspection(review,value.origin,value.trails,active);
  const ok=correct.checksum===digest;
  return {ok, reason:ok ? null : 'walk result differs',
    checkedTrails:correct.trails.length, distance:correct.distance, permits:permitCheck};
}

export function closureNotice(review:Review,trailIds:string[]) {
  if (new Set(trailIds).size!==trailIds.length) {
    throw new MapFault('conflict','a trail may appear once in the notice');
  }
  const entries=trailIds.map(value=>explainTrail(review,identifier(value,'trail')));
  return {source:review.stamp,minute:review.minute,entries,available:entries.filter(row=>row.countsAsOpen).length,
    restricted:entries.filter(row=>!row.countsAsOpen).length};
}
