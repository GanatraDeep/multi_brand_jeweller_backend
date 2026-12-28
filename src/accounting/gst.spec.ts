import { describe, expect, it } from 'vitest';
import { billGst, gstHeads, placeOfSupply, setOff } from './gst';

describe('GST', () => {
  it('works out GST inside a price or on top of it', () => {
    expect(billGst(1030, 'INCLUDED', 3)).toEqual({ net: 1000, tax: 30, total: 1030 });
    expect(billGst(1000, 'ADDED', 3)).toEqual({ net: 1000, tax: 30, total: 1030 });
    expect(billGst(1000, 'NONE', 3)).toEqual({ net: 1000, tax: 0, total: 1000 });
  });

  it('splits into two halves that add up, or IGST', () => {
    expect(gstHeads(10.01, false)).toEqual({ cgst: 5.01, sgst: 5, igst: 0 });
    expect(gstHeads(10.01, true)).toEqual({ cgst: 0, sgst: 0, igst: 10.01 });
  });

  it('uses IGST credit first and never CGST credit against SGST', () => {
    const r = setOff({ igst: 100, cgst: 200, sgst: 200 }, { igst: 250, cgst: 150, sgst: 0 });
    // 100 of IGST credit covers IGST; the other 150 covers what CGST and SGST credit cannot, so ₹100 is left either way.
    expect(r.cash).toEqual({ igst: 0, cgst: 0, sgst: 100 });
    expect(r.used).toEqual({ igst: 250, cgst: 150, sgst: 0 });
    const spare = setOff({ igst: 0, cgst: 0, sgst: 100 }, { igst: 0, cgst: 500, sgst: 0 });
    expect(spare).toMatchObject({ total: 100, carried: { cgst: 500 } });
    expect(setOff({ igst: 80, cgst: 10, sgst: 10 }, { igst: 0, cgst: 50, sgst: 50 })).toMatchObject({
      total: 0,
      carried: { cgst: 0, sgst: 0 },
    });
  });

  it('writes the place of supply like the portal', () => {
    expect(placeOfSupply('gujarat')).toBe('24-Gujarat');
    expect(placeOfSupply(null, '27ABCDE1234F1Z5')).toBe('27-Maharashtra');
    expect(placeOfSupply('Dubai')).toBe('Dubai');
  });
});
