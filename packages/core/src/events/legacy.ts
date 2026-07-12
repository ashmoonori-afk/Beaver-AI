import { z } from 'zod';

import type { EventRow } from '../workspace/dao/events.js';

export const LEGACY_EVENT_SPEC_VERSION = 'beaver.event/legacy-v0' as const;

export const LegacyEventEnvelopeSchema = z
  .object({
    specVersion: z.literal(LEGACY_EVENT_SPEC_VERSION),
    id: z.number().int().positive(),
    runId: z.string().min(1),
    occurredAt: z.string(),
    source: z.string().min(1),
    type: z.string().min(1),
    payload: z.unknown().nullable(),
  })
  .strict();
export type LegacyEventEnvelope = z.infer<typeof LegacyEventEnvelopeSchema>;

export function readLegacyEvent(row: EventRow): LegacyEventEnvelope {
  if (row.spec_version !== LEGACY_EVENT_SPEC_VERSION) {
    throw new Error(`readLegacyEvent: unsupported spec version '${row.spec_version}'`);
  }
  let payload: unknown = null;
  if (row.payload_json !== null) {
    try {
      payload = JSON.parse(row.payload_json) as unknown;
    } catch {
      throw new Error(`readLegacyEvent: malformed payload_json for event ${row.id}`);
    }
  }
  return LegacyEventEnvelopeSchema.parse({
    specVersion: row.spec_version,
    id: row.id,
    runId: row.run_id,
    occurredAt: row.ts,
    source: row.source,
    type: row.type,
    payload,
  });
}
