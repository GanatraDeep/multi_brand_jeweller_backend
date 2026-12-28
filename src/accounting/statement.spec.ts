import { describe, expect, it } from 'vitest';
import { parseAmount, parseDay, readStatement } from './statement';

const read = (csv: string, name = 'statement.csv') => readStatement(Buffer.from(csv), name);

describe('Bank statements', () => {
  it('reads amounts and dates the way Indian banks write them', () => {
    expect(['1,23,456.50', '₹ 500', '(250.00)', '75.00 Dr', '75 Cr', '-20', '', 'abc'].map(parseAmount)).toEqual([
      123456.5,
      500,
      -250,
      -75,
      75,
      -20,
      null,
      null,
    ]);
    expect(['05/12/2026', '05-12-26', '5 Dec 2026', '05-Dec-26', '2026-12-05', '31/02/2026', '12/25/2026', 'Total'].map(parseDay)).toEqual([
      '2026-12-05',
      '2026-12-05',
      '2026-12-05',
      '2026-12-05',
      '2026-12-05',
      null,
      null,
      null,
    ]);
  });

  it('finds the headings after the account details, with separate debit and credit columns', async () => {
    const r = await read(
      [
        'HDFC BANK Ltd,,,,,,',
        'Account No,50100012345678,,,,,',
        'Date,Narration,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance',
        '01/12/26,"UPI-ASHA-9800000001",0000633812345,01/12/26,,"1,000.00","11,000.00"',
        '02/12/26,NEFT RENT,000000000000,02/12/26,400.00,,"10,600.00"',
        ',,,,,,',
        'STATEMENT SUMMARY,,,,,,',
      ].join('\n'),
    );
    expect(r.lines).toMatchObject([
      { date: '2026-12-01', amount: 1000, balance: 11000, reference: '0000633812345' },
      { date: '2026-12-02', amount: -400, balance: 10600, reference: null },
    ]);
  });

  it('reads one amount column with Dr/Cr, newest first', async () => {
    const r = await read('Txn Date,Description,Amount (INR),Dr/Cr,Balance\n03-12-2026,Charges,18,DR,82\n01-12-2026,Deposit,100,CR,100');
    expect(r.lines.map((l) => [l.date, l.amount])).toEqual([
      ['2026-12-01', 100],
      ['2026-12-03', -18],
    ]);
  });

  it('tells equal payments apart but gives the same line the same fingerprint', async () => {
    const csv = 'Date,Description,Debit,Credit\n01/12/2026,Tea,,50\n01/12/2026,Tea,,50';
    const [a, b] = [await read(csv), await read(csv)];
    expect(new Set(a.lines.map((l) => l.fingerprint)).size).toBe(2);
    expect(a.lines.map((l) => l.fingerprint)).toEqual(b.lines.map((l) => l.fingerprint));
  });

  it('explains files it cannot read', async () => {
    await expect(read('%PDF-1.7', 'a.pdf')).rejects.toThrow('.xlsx or .csv');
    await expect(read('a,b\n1,2')).rejects.toThrow('No heading row');
    await expect(read('Date,Debit,Credit\nTotal,,')).rejects.toThrow('No transactions');
  });
});
