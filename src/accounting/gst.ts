import { round2 } from '../common/money';

export const GST_MODES = ['NONE', 'INCLUDED', 'ADDED'] as const;
export type GstMode = (typeof GST_MODES)[number];

/** Splits GST into its heads. The last half absorbs rounding. */
export function gstHeads(tax: number, interState: boolean) {
  if (interState) return { cgst: 0, sgst: 0, igst: round2(tax) };
  const cgst = round2(tax / 2);
  return { cgst, sgst: round2(tax - cgst), igst: 0 };
}

/** GST on a bill whose items add up to `subtotal`. */
export function billGst(subtotal: number, mode: GstMode, rate: number) {
  if (mode === 'NONE' || rate <= 0) return { net: round2(subtotal), tax: 0, total: round2(subtotal) };
  if (mode === 'ADDED') {
    const tax = round2((subtotal * rate) / 100);
    return { net: round2(subtotal), tax, total: round2(subtotal + tax) };
  }
  const net = round2((subtotal * 100) / (100 + rate));
  return { net, tax: round2(subtotal - net), total: round2(subtotal) };
}

export interface Heads {
  cgst: number;
  sgst: number;
  igst: number;
}

/**
 * What is left to pay in cash after input credit (rule 88A): IGST credit goes first, against IGST and then against
 * CGST and SGST in any order; after it, CGST and SGST credit each cover their own tax and then IGST, never each other.
 */
export function setOff(liability: Heads, credit: Heads) {
  const due = { ...liability };
  const left = { ...credit };
  const used = { cgst: 0, sgst: 0, igst: 0 };
  const use = (from: keyof Heads, to: keyof Heads, most = Number.POSITIVE_INFINITY) => {
    const amount = round2(Math.max(0, Math.min(left[from], due[to], most)));
    left[from] = round2(left[from] - amount);
    due[to] = round2(due[to] - amount);
    used[from] = round2(used[from] + amount);
  };
  use('igst', 'igst');
  // Spare IGST credit first covers what CGST and SGST credit cannot, so the least is paid in cash.
  use('igst', 'cgst', Math.max(0, due.cgst - left.cgst));
  use('igst', 'sgst', Math.max(0, due.sgst - left.sgst));
  use('igst', 'cgst');
  use('igst', 'sgst');
  use('cgst', 'cgst');
  use('sgst', 'sgst');
  use('cgst', 'igst');
  use('sgst', 'igst');
  return { used, cash: due, carried: left, total: round2(due.cgst + due.sgst + due.igst) };
}

/** GST state codes: the first two digits of a GSTIN. */
export const STATES: Record<string, string> = {
  '01': 'Jammu and Kashmir',
  '02': 'Himachal Pradesh',
  '03': 'Punjab',
  '04': 'Chandigarh',
  '05': 'Uttarakhand',
  '06': 'Haryana',
  '07': 'Delhi',
  '08': 'Rajasthan',
  '09': 'Uttar Pradesh',
  '10': 'Bihar',
  '11': 'Sikkim',
  '12': 'Arunachal Pradesh',
  '13': 'Nagaland',
  '14': 'Manipur',
  '15': 'Mizoram',
  '16': 'Tripura',
  '17': 'Meghalaya',
  '18': 'Assam',
  '19': 'West Bengal',
  '20': 'Jharkhand',
  '21': 'Odisha',
  '22': 'Chhattisgarh',
  '23': 'Madhya Pradesh',
  '24': 'Gujarat',
  '26': 'Dadra and Nagar Haveli and Daman and Diu',
  '27': 'Maharashtra',
  '29': 'Karnataka',
  '30': 'Goa',
  '31': 'Lakshadweep',
  '32': 'Kerala',
  '33': 'Tamil Nadu',
  '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands',
  '36': 'Telangana',
  '37': 'Andhra Pradesh',
  '38': 'Ladakh',
};

/** "24-Gujarat", as the GST portal writes a place of supply. Unknown names are returned as typed. */
export function placeOfSupply(name: string | null | undefined, gstin?: string | null) {
  const wanted = name?.trim().toLowerCase().replace(/&/g, 'and');
  const code = Object.keys(STATES).find((c) => STATES[c].toLowerCase() === wanted) ?? (wanted ? undefined : gstin?.slice(0, 2));
  return code && STATES[code] ? `${code}-${STATES[code]}` : (name?.trim() ?? '');
}
