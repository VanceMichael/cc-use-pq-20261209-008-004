import { caption, identifier, integer, MapFault, readEnvelope, strictUtf8, writeEnvelope, Writer } from './binary.js';
import { MAX_TIME } from './trails.js';

export const MAX_PERMITS = 512;
export const MAX_USAGES = 4096;
export const MAX_HOLDER = 60;
export const MAX_NOTE = 150;
export const MAX_SLIP_REF = 80;

export type PermitKind = 'release' | 'regular';

/**
 * One directional release credential for the retained single-person
 * inspection channel. `from`/`to` are the entry and exit vertices of the
 * controlled trail, so a permit can only ever authorize one directed crossing.
 */
export interface Permit {
  id: string;
  trail: string;
  from: string;
  to: string;
  start: number;
  until: number;
  kind: PermitKind;
  /** Number of actual crossings this credential may back (usually 1). */
  uses: number;
  holder: string;
  note: string;
}

/** A recorded actual consumption of a permit. Viewing routes never writes one. */
export interface PermitUsage {
  permit: string;
  inspector: string;
  minute: number;
  /** Optional link to a verified walk slip checksum. */
  slip: string;
  note: string;
}

export interface PermitBook {
  edition: string;
  name: string;
  permits: Permit[];
  usages: PermitUsage[];
}

export type FrozenPermitBook = PermitBook & { fingerprint: string };

function record(value: unknown, title: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new MapFault('contract', `${title} must be an object`);
  }
  return value as Record<string, unknown>;
}

function optionalCaption(value: unknown, title: string, max: number): string {
  if (value === undefined || value === '') {
    return '';
  }
  return caption(value, title, max);
}

function permit(value: unknown): Permit {
  const v = record(value, 'permit');
  const start = integer(v.start, 'permit start', 0, MAX_TIME - 1);
  const until = integer(v.until, 'permit end', start + 1, MAX_TIME);
  const kind = v.kind;
  if (kind !== 'release' && kind !== 'regular') {
    throw new MapFault('contract', 'unknown permit kind');
  }
  const uses = integer(v.uses ?? 1, 'permit uses', 1, 64);
  return {
    id: identifier(v.id, 'permit id'),
    trail: identifier(v.trail, 'permit trail'),
    from: identifier(v.from, 'permit direction start'),
    to: identifier(v.to, 'permit direction end'),
    start,
    until,
    kind,
    uses,
    holder: caption(v.holder, 'permit holder', MAX_HOLDER),
    note: optionalCaption(v.note, 'permit note', MAX_NOTE),
  };
}

function usage(value: unknown): PermitUsage {
  const v = record(value, 'permit usage');
  return {
    permit: identifier(v.permit, 'usage permit'),
    inspector: caption(v.inspector, 'usage inspector', MAX_HOLDER),
    minute: integer(v.minute, 'usage minute', 0, MAX_TIME - 1),
    slip: optionalCaption(v.slip, 'usage slip reference', MAX_SLIP_REF),
    note: optionalCaption(v.note, 'usage note', MAX_NOTE),
  };
}

function usageKey(row: PermitUsage): string {
  return `${row.minute}|${row.permit}|${row.inspector}|${row.slip}|${row.note}`;
}

export function parsePermitBook(input: unknown): PermitBook {
  const fields = record(input, 'permit book');
  if (!Array.isArray(fields.permits)) {
    throw new MapFault('contract', 'permits must be a list');
  }
  if (!Array.isArray(fields.usages ?? [])) {
    throw new MapFault('contract', 'usages must be a list');
  }
  integer(fields.permits.length, 'number of permits', 0, MAX_PERMITS);
  integer((fields.usages as unknown[]).length, 'number of usages', 0, MAX_USAGES);
  const permits = (fields.permits as unknown[]).map(permit);
  const usages = (fields.usages as unknown[]).map(usage);
  if (new Set(permits.map(row => row.id)).size !== permits.length) {
    throw new MapFault('conflict', 'a permit appears more than once');
  }
  const known = new Set(permits.map(row => row.id));
  for (const row of usages) {
    if (!known.has(row.permit)) {
      throw new MapFault('contract', `usage record references unknown permit ${row.permit}`);
    }
  }
  permits.sort((a, b) => a.id.localeCompare(b.id));
  usages.sort((a, b) => usageKey(a).localeCompare(usageKey(b)));
  return {
    edition: identifier(fields.edition, 'chart edition'),
    name: identifier(fields.name, 'permit archive name'),
    permits,
    usages,
  };
}

/** Singular-convention alias for callers that name the document `Permits`. */
export const parsePermits = parsePermitBook;

function putOptionalTitle(writer: Writer, value: string, max: number): void {
  const bytes = Buffer.from(captionLength(value, max), 'utf8');
  writer.u8(bytes.length);
  writer.put(bytes);
}

function captionLength(value: string, max: number): string {
  if (value.length === 0) {
    return '';
  }
  return caption(value, 'optional caption', max);
}

function putPermit(row: Permit): Buffer {
  const w = new Writer();
  w.id(row.id, 'permit');
  w.id(row.trail, 'trail');
  w.id(row.from, 'direction start');
  w.id(row.to, 'direction end');
  w.u32(row.start);
  w.u32(row.until);
  w.u8(Number(row.kind === 'regular'));
  w.u8(row.uses);
  w.title(row.holder, 'permit holder', MAX_HOLDER);
  putOptionalTitle(w, row.note, MAX_NOTE);
  return w.bytes();
}

function putUsage(row: PermitUsage): Buffer {
  const w = new Writer();
  w.id(row.permit, 'usage permit');
  w.title(row.inspector, 'usage inspector', MAX_HOLDER);
  w.u32(row.minute);
  putOptionalTitle(w, row.slip, MAX_SLIP_REF);
  putOptionalTitle(w, row.note, MAX_NOTE);
  return w.bytes();
}

export function encodePermits(input: unknown): Buffer {
  const parsed = parsePermitBook(input);
  const output = new Writer();
  output.id(parsed.edition, 'chart edition');
  output.id(parsed.name, 'permit archive name');
  output.u16(parsed.permits.length);
  output.u16(parsed.usages.length);
  for (const row of parsed.permits) {
    const frame = putPermit(row);
    output.u16(frame.length);
    output.put(frame);
  }
  for (const row of parsed.usages) {
    const frame = putUsage(row);
    output.u16(frame.length);
    output.put(frame);
  }
  return writeEnvelope('LKPM', output.bytes());
}

function readOptionalTitle(reader: { u8(): number; slice(size: number): Buffer }, title: string, max: number): string {
  const size = integer(reader.u8(), `${title} size`, 0, max);
  return strictUtf8(reader.slice(size), title);
}

export function decodePermits(bytes: Buffer): FrozenPermitBook {
  const { body, fingerprint } = readEnvelope(bytes, 'LKPM');
  const edition = body.id('chart edition');
  const name = body.id('permit archive name');
  const permitCount = integer(body.u16(), 'number of permits', 0, MAX_PERMITS);
  const usageCount = integer(body.u16(), 'number of usages', 0, MAX_USAGES);
  const permits: Permit[] = [];
  for (let index = 0; index < permitCount; index += 1) {
    const source = body.section(integer(body.u16(), 'permit section size', 21, 340));
    const id = source.id('permit');
    const trail = source.id('trail');
    const from = source.id('direction start');
    const to = source.id('direction end');
    const start = source.u32();
    const until = source.u32();
    const kindRaw = integer(source.u8(), 'permit kind', 0, 1);
    const uses = integer(source.u8(), 'permit uses', 1, 64);
    const holder = source.title('permit holder', MAX_HOLDER);
    const note = readOptionalTitle(source, 'permit note', MAX_NOTE);
    source.end();
    permits.push(permit({ id, trail, from, to, start, until, kind: kindRaw ? 'regular' : 'release', uses, holder, note }));
  }
  const usages: PermitUsage[] = [];
  for (let index = 0; index < usageCount; index += 1) {
    const source = body.section(integer(body.u16(), 'usage section size', 10, 340));
    const permitId = source.id('usage permit');
    const inspector = source.title('usage inspector', MAX_HOLDER);
    const minute = source.u32();
    const slip = readOptionalTitle(source, 'usage slip reference', MAX_SLIP_REF);
    const note = readOptionalTitle(source, 'usage note', MAX_NOTE);
    source.end();
    usages.push(usage({ permit: permitId, inspector, minute, slip, note }));
  }
  body.end();
  return { ...parsePermitBook({ edition, name, permits, usages }), fingerprint };
}
