import type { SaleSource } from '../generated/prisma/client';

/**
 * Where an order came from. Staff entries made before sources existed (ERP, MANUAL) count as offline.
 */
export const SOURCE_GROUPS = {
  DESKTOP_APP: ['DESKTOP_APP'],
  WEBSITE: ['WEBSITE'],
  VIDEO_CALL: ['VIDEO_CALL'],
  PHONE: ['PHONE'],
  OFFLINE: ['OFFLINE', 'ERP', 'MANUAL'],
} as const satisfies Record<string, SaleSource[]>;
export type SourceGroup = keyof typeof SOURCE_GROUPS;
export const SOURCE_KEYS = Object.keys(SOURCE_GROUPS) as [SourceGroup, ...SourceGroup[]];

export const sourceGroup = (s: SaleSource): SourceGroup =>
  SOURCE_KEYS.find((k) => (SOURCE_GROUPS[k] as readonly SaleSource[]).includes(s)) ?? 'OFFLINE';
