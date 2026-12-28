import type { Prisma } from '../generated/prisma/client';
import type { Party } from './posting';

export const partyKey = (p: Party | null) => (p ? `${p.type}:${p.id}` : '');

/** Names of customers, suppliers, staff and affiliates, by `partyKey`. */
export async function nameParties(db: Prisma.TransactionClient, parties: Party[]) {
  const ids = (type: Party['type']) => [...new Set(parties.filter((p) => p.type === type).map((p) => p.id))];
  const select = { id: true, name: true } as const;
  const find = {
    CUSTOMER: (id: string[]) => db.customer.findMany({ where: { id: { in: id } }, select }),
    SUPPLIER: (id: string[]) => db.supplier.findMany({ where: { id: { in: id } }, select }),
    EMPLOYEE: (id: string[]) => db.employee.findMany({ where: { id: { in: id } }, select }),
    AFFILIATE: (id: string[]) => db.affiliate.findMany({ where: { id: { in: id } }, select }),
  };
  const out = new Map<string, string>();
  for (const type of ['CUSTOMER', 'SUPPLIER', 'EMPLOYEE', 'AFFILIATE'] as const) {
    const wanted = ids(type);
    if (wanted.length) for (const r of await find[type](wanted)) out.set(`${type}:${r.id}`, r.name);
  }
  return out;
}
