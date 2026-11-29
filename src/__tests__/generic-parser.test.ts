import { describe, expect, test } from 'bun:test';
import { parseGenericCSV, parseGenericCSVDetailed } from '../tools/import/parsers/generic.js';

describe('parseGenericCSV', () => {
  describe('column auto-detection', () => {
    test('detects "Date", "Description", "Amount" headers', () => {
      const csv = [
        'Date,Description,Amount',
        '2026-02-15,GROCERY STORE,-50.00',
        '2026-02-18,GAS STATION,-30.00',
      ].join('\n');

      const txns = parseGenericCSV(csv);
      expect(txns).toHaveLength(2);
      expect(txns[0].bank).toBe('generic');
    });

    test('detects "Transaction Date", "Merchant", "Transaction Amount"', () => {
      const csv = [
        'Transaction Date,Merchant,Transaction Amount',
        '02/15/2026,STORE,-25.00',
      ].join('\n');

      const txns = parseGenericCSV(csv);
      expect(txns).toHaveLength(1);
      expect(txns[0].description).toBe('STORE');
    });

    test('throws when missing date column', () => {
      const csv = 'Name,Amount\nFoo,-10\n';
      expect(() => parseGenericCSV(csv)).toThrow('date column');
    });

    test('throws when missing description column', () => {
      const csv = 'Date,Value\n2026-01-01,10\n';
      expect(() => parseGenericCSV(csv)).toThrow('description column');
    });

    test('throws when missing amount/debit/credit column', () => {
      const csv = 'Date,Description\n2026-01-01,Test\n';
      expect(() => parseGenericCSV(csv)).toThrow('amount');
    });
  });

  describe('report-style preamble stripping', () => {
    test('strips a Quicken-style title + "Report Created" preamble before the header row', () => {
      const csv = [
        'All Transactions',
        'Report Created: 2026-08-29 11:52:17 -0400',
        '',
        'Date,Payee,Category,Amount',
        '2026-02-15,GROCERY STORE,Food,-50.00',
        '2026-02-18,GAS STATION,Auto,-30.00',
      ].join('\n');

      const txns = parseGenericCSV(csv);
      expect(txns).toHaveLength(2);
      expect(txns[0].description).toBe('GROCERY STORE');
    });

    test('still throws the column-detection error when no real header row exists', () => {
      const csv = ['All Transactions', 'Report Created: 2026-08-29 11:52:17 -0400'].join('\n');
      expect(() => parseGenericCSV(csv)).toThrow('date column');
    });

    test('handles the real Quicken "Transaction Report" shape: BOM, filter-criteria preamble, and a "Payee/Security" column', () => {
      const csv =
        '﻿' +
        [
          'All Transactions Report Created: 2026-08-29 11:52:17 -0400',
          ',',
          'Filter Criteria:,Spending',
          ',This Year',
          ',All Accounts',
          ',All Accounts',
          ',',
          ',Scheduled,Split,Date,Payee/Security,Business,Client,Billable,Category,Amount,Account',
          ',,,2026-02-15,GROCERY STORE,,,,Food,-50.00,Checking',
          ',,,2026-02-18,GAS STATION,,,,Auto,-30.00,Checking',
        ].join('\n');

      const txns = parseGenericCSV(csv);
      expect(txns).toHaveLength(2);
      expect(txns[0].description).toBe('GROCERY STORE');
      expect(txns[0].date).toBe('2026-02-15');
    });
  });

  describe('per-row account name (multi-account combined exports)', () => {
    test('captures an "Account" column into account_name', () => {
      const csv = [
        'Date,Payee,Amount,Account',
        '2026-02-15,GROCERY STORE,-50.00,Checking',
        '2026-02-18,CREDIT PAYMENT,-30.00,Credit Card',
      ].join('\n');

      const txns = parseGenericCSV(csv);
      expect(txns).toHaveLength(2);
      expect(txns[0].account_name).toBe('Checking');
      expect(txns[1].account_name).toBe('Credit Card');
    });

    test('leaves account_name undefined when there is no Account column', () => {
      const csv = 'Date,Description,Amount\n2026-02-15,TEST,-10\n';
      const txns = parseGenericCSV(csv);
      expect(txns[0].account_name).toBeUndefined();
    });
  });

  describe('sign convention detection', () => {
    test('negates when >60% of amounts are positive (bank uses positive=expense)', () => {
      const csv = [
        'Date,Description,Amount',
        '2026-02-01,STORE A,50.00',
        '2026-02-02,STORE B,30.00',
        '2026-02-03,STORE C,20.00',
        '2026-02-04,STORE D,10.00',
      ].join('\n');

      const txns = parseGenericCSV(csv);
      // All positive -> should negate to our convention (negative = expense)
      expect(txns.every((t) => t.amount < 0)).toBe(true);
    });

    test('keeps sign when most amounts already negative', () => {
      const csv = [
        'Date,Description,Amount',
        '2026-02-01,STORE A,-50.00',
        '2026-02-02,STORE B,-30.00',
        '2026-02-03,STORE C,-20.00',
        '2026-02-04,INCOME,500.00',
      ].join('\n');

      const txns = parseGenericCSV(csv);
      const store = txns.find((t) => t.description === 'STORE A');
      expect(store?.amount).toBe(-50.00);
    });

    // @invariant NN-07
    test('keeps signs of a signed file that is mostly deposits (savings account)', () => {
      const csv = [
        'Date,Description,Amount',
        '2026-02-01,FAKE TRANSFER FEE (dummy),-5.00',
        '2026-02-02,FAKE DEPOSIT ONE (dummy),400.00',
        '2026-02-03,FAKE DEPOSIT TWO (dummy),250.00',
        '2026-02-04,FAKE INTEREST (dummy),1.25',
      ].join('\n');

      const txns = parseGenericCSV(csv);
      // A negative row proves the file is already signed, so it must not be flipped
      expect(txns.find((t) => t.description === 'FAKE TRANSFER FEE (dummy)')?.amount).toBe(-5.00);
      expect(txns.find((t) => t.description === 'FAKE DEPOSIT ONE (dummy)')?.amount).toBe(400.00);
      expect(txns.find((t) => t.description === 'FAKE INTEREST (dummy)')?.amount).toBe(1.25);
    });

    // @invariant NN-07
    test('treats accounting-parentheses amounts as signed', () => {
      const csv = [
        'Date,Description,Amount',
        '2026-02-01,FAKE FEE (dummy),(5.00)',
        '2026-02-02,FAKE DEPOSIT (dummy),400.00',
        '2026-02-03,FAKE DEPOSIT TWO (dummy),250.00',
      ].join('\n');

      const txns = parseGenericCSV(csv);
      expect(txns.find((t) => t.description === 'FAKE FEE (dummy)')?.amount).toBe(-5.00);
      expect(txns.find((t) => t.description === 'FAKE DEPOSIT (dummy)')?.amount).toBe(400.00);
    });
  });

  describe('separate debit/credit columns', () => {
    test('handles Withdrawal and Deposit columns', () => {
      // Use "Withdrawal"/"Deposit" headers which match DEBIT/CREDIT_PATTERNS
      // but NOT AMOUNT_PATTERNS, so hasSeparateDebitCredit is true
      const csv = [
        'Date,Description,Withdrawal,Deposit',
        '2026-02-01,PURCHASE,50.00,',
        '2026-02-02,REFUND,,200.00',
      ].join('\n');

      const txns = parseGenericCSV(csv);
      expect(txns).toHaveLength(2);
      expect(txns[0].amount).toBe(-50.00); // withdrawal = negative
      expect(txns[1].amount).toBe(200.00);  // deposit = positive
    });
  });

  describe('Debit/Credit headers', () => {
    // @invariant NN-07
    test('Debit and Credit columns keep credit rows (debit negative, credit positive)', () => {
      const csv = [
        'Date,Description,Debit,Credit',
        '2026-02-01,PURCHASE,50.00,',
        '2026-02-02,PAYCHECK,,1200.00',
        '2026-02-03,REFUND,,20.00',
      ].join('\n');

      const txns = parseGenericCSV(csv);
      expect(txns.map((t) => t.amount)).toEqual([-50, 1200, 20]);
    });

    test('Debit/Credit take precedence over an Amount column', () => {
      const csv = [
        'Date,Description,Amount,Debit,Credit',
        '2026-02-01,PURCHASE,50.00,50.00,',
        '2026-02-02,PAYCHECK,1200.00,,1200.00',
      ].join('\n');

      expect(parseGenericCSV(csv).map((t) => t.amount)).toEqual([-50, 1200]);
    });

    // @invariant NN-07
    test('falls back to the Amount column when split Payment/Credit cells are blank', () => {
      const csv = [
        'Date,Description,Amount,Payment,Credit',
        '2026-02-01,A,-5,,',
        '2026-02-02,B,10,,',
      ].join('\n');

      expect(parseGenericCSV(csv).map((t) => t.amount)).toEqual([-5, 10]);
    });

    test('falls back to Amount per row when Amount+Debit+Credit split cells are empty', () => {
      const csv = [
        'Date,Description,Amount,Debit,Credit',
        '2026-02-01,A,-5,,',
        '2026-02-02,B,10,,',
        '2026-02-03,C,-7,7.00,',
        '2026-02-04,D,9,,9.00',
      ].join('\n');

      expect(parseGenericCSV(csv).map((t) => t.amount)).toEqual([-5, 10, -7, 9]);
    });
  });

  describe('Debit/Credit edge cases (review findings)', () => {
    // @invariant NN-07
    test('unsigned Amount column: fallback rows are expenses (negative), not income', () => {
      // Amount repeats the debit/credit magnitude unsigned (positive = expense), so a
      // row with only an Amount must follow that convention.
      const csv = [
        'Date,Description,Amount,Debit,Credit',
        '2026-02-01,FAKE PURCHASE (dummy),50.00,50.00,',
        '2026-02-02,FAKE PAYCHECK (dummy),1200.00,,1200.00',
        '2026-02-03,FAKE AMOUNT ONLY (dummy),30.00,,',
      ].join('\n');

      expect(parseGenericCSV(csv).map((t) => t.amount)).toEqual([-50, 1200, -30]);
    });

    test('"0.00" placeholder in the unused column does not win over the real value', () => {
      const csv = [
        'Date,Description,Debit,Credit',
        '2026-02-01,FAKE PURCHASE (dummy),50.00,0.00',
        '2026-02-02,FAKE PAYCHECK (dummy),0.00,1200.00',
        '2026-02-03,FAKE REFUND (dummy),$0.00,"$20.00"',
      ].join('\n');

      expect(parseGenericCSV(csv).map((t) => t.amount)).toEqual([-50, 1200, 20]);
    });

    test('"0.00" placeholders in both split cells fall back to the Amount column', () => {
      const csv = [
        'Date,Description,Amount,Debit,Credit',
        '2026-02-01,FAKE A (dummy),-5.00,0.00,0.00',
        '2026-02-02,FAKE B (dummy),10.00,0.00,0.00',
      ].join('\n');

      expect(parseGenericCSV(csv).map((t) => t.amount)).toEqual([-5, 10]);
    });

    test('blank rows (no debit, no credit, no amount) are skipped, not emitted as zero', () => {
      const csv = [
        'Date,Description,Debit,Credit',
        '2026-02-01,FAKE PURCHASE (dummy),50.00,',
        '2026-02-02,FAKE BLANK (dummy),,',
        '2026-02-03,FAKE ZERO (dummy),0.00,0.00',
        '2026-02-04,FAKE PAYCHECK (dummy),,1200.00',
      ].join('\n');

      const txns = parseGenericCSV(csv);
      expect(txns.map((t) => t.description)).toEqual(['FAKE PURCHASE (dummy)', 'FAKE PAYCHECK (dummy)']);
      expect(txns.map((t) => t.amount)).toEqual([-50, 1200]);
    });

    test('blank rows are skipped when an Amount column exists but is empty too', () => {
      const csv = [
        'Date,Description,Amount,Debit,Credit',
        '2026-02-01,FAKE BLANK (dummy),,,',
        '2026-02-02,FAKE PURCHASE (dummy),-5.00,5.00,',
      ].join('\n');

      expect(parseGenericCSV(csv).map((t) => t.amount)).toEqual([-5]);
    });
  });

  describe('date format normalization', () => {
    test('handles YYYY-MM-DD as-is', () => {
      const csv = 'Date,Description,Amount\n2026-02-15,TEST,-10\n';
      const txns = parseGenericCSV(csv);
      expect(txns[0].date).toBe('2026-02-15');
    });

    test('converts YYYY/MM/DD', () => {
      const csv = 'Date,Description,Amount\n2026/02/15,TEST,-10\n';
      const txns = parseGenericCSV(csv);
      expect(txns[0].date).toBe('2026-02-15');
    });

    test('converts MM/DD/YYYY', () => {
      const csv = 'Date,Description,Amount\n02/15/2026,TEST,-10\n';
      const txns = parseGenericCSV(csv);
      expect(txns[0].date).toBe('2026-02-15');
    });

    test('detects DD/MM/YYYY when day > 12', () => {
      const csv = 'Date,Description,Amount\n15/02/2026,TEST,-10\n';
      const txns = parseGenericCSV(csv);
      expect(txns[0].date).toBe('2026-02-15');
    });
  });

  test('empty CSV returns empty array', () => {
    const csv = 'Date,Description,Amount\n';
    const txns = parseGenericCSV(csv);
    expect(txns).toHaveLength(0);
  });

  test('skips rows with missing date or description', () => {
    const csv = [
      'Date,Description,Amount',
      ',STORE,-10',
      '2026-01-01,,-20',
      '2026-01-02,VALID,-30',
    ].join('\n');

    const txns = parseGenericCSV(csv);
    expect(txns).toHaveLength(1);
    expect(txns[0].description).toBe('VALID');
  });

  test('parses amounts with $, thousands separators and parentheses', () => {
    const csv = [
      'Date,Description,Amount',
      '2026-01-01,Rent,"-1,234.56"',
      '2026-01-02,Coffee,-4.50',
      '2026-01-03,Paycheck,"$2,000.00"',
      '2026-01-04,Refund,(12.00)',
    ].join('\n');

    const txns = parseGenericCSV(csv);
    expect(txns.map((t) => [t.description, t.amount])).toEqual([
      ['Rent', -1234.56],
      ['Coffee', -4.5],
      ['Paycheck', 2000],
      ['Refund', -12],
    ]);
  });

  test('parses debit/credit columns with thousands separators', () => {
    const csv = [
      'Date,Description,Withdrawal,Deposit',
      '2026-01-01,Rent,"1,234.56",',
      '2026-01-02,Paycheck,,"$2,000.00"',
    ].join('\n');

    const txns = parseGenericCSV(csv);
    expect(txns.map((t) => t.amount)).toEqual([-1234.56, 2000]);
  });

  describe('non-US number and date formats (decided once per file)', () => {
    // German-style export: `;` delimiter, DD.MM.YYYY, decimal comma, `.` grouping.
    const GERMAN = [
      'Date;Description;Amount',
      '03.04.2026;Miete;-1.234,56',
      '05.04.2026;Kaffee;-4,50',
      '15.04.2026;Gehalt;2.000,00',
      '16.04.2026;Buch;-12,5',
      '17.04.2026;Laptop;-1.234',
    ].join('\n');

    test('German-style CSV: semicolons, DD.MM.YYYY, 1.234,56', () => {
      const { transactions, warnings, detected } = parseGenericCSVDetailed(GERMAN);
      expect(transactions.map((t) => [t.date, t.description, t.amount])).toEqual([
        ['2026-04-03', 'Miete', -1234.56],
        ['2026-04-05', 'Kaffee', -4.5],
        ['2026-04-15', 'Gehalt', 2000],
        ['2026-04-16', 'Buch', -12.5],
        ['2026-04-17', 'Laptop', -1234],
      ]);
      expect(warnings).toEqual([]);
      expect(detected).toEqual({ decimal: ',', decimalSource: 'detected', dateOrder: 'dmy', dateOrderSource: 'detected' });
    });

    test('decimal comma in a comma-delimited file (quoted cells), currency in any position', () => {
      const csv = [
        'Date,Description,Amount',
        '2026-04-03,Rent,"-1.234,56 €"',
        '2026-04-05,Coffee,"12,50-"',
        '2026-04-06,Refund,"EUR 1 234,00"',
      ].join('\n');
      expect(parseGenericCSV(csv).map((t) => t.amount)).toEqual([-1234.56, -12.5, 1234]);
    });

    test('UK-style CSV: DD/MM/YYYY, £1,234.56', () => {
      const csv = [
        'Date,Description,Amount',
        '03/04/2026,Rent,"-£1,234.56"',
        '05/04/2026,Coffee,-£4.50',
        '25/04/2026,Salary,"£2,000.00"',
      ].join('\n');
      const { transactions, warnings, detected } = parseGenericCSVDetailed(csv);
      expect(transactions.map((t) => [t.date, t.amount])).toEqual([
        ['2026-04-03', -1234.56],
        ['2026-04-05', -4.5],
        ['2026-04-25', 2000],
      ]);
      expect(warnings).toEqual([]);
      expect(detected.dateOrder).toBe('dmy');
      expect(detected.decimal).toBe('.');
    });

    test('one day-first row makes every row day-first, not just that row', () => {
      const csv = [
        'Date,Description,Amount',
        '03/04/2026,A,-1.00',
        '13/04/2026,B,-2.00',
        '05/04/2026,C,-3.00',
      ].join('\n');
      expect(parseGenericCSV(csv).map((t) => t.date)).toEqual(['2026-04-03', '2026-04-13', '2026-04-05']);
    });

    test('Swiss apostrophe grouping', () => {
      const csv = ['Date,Description,Amount', "2026-04-03,Miete,-1'234.56", "2026-04-04,Lohn,CHF 5'000.00"].join('\n');
      expect(parseGenericCSV(csv).map((t) => t.amount)).toEqual([-1234.56, 5000]);
    });

    test('decimal comma in debit/credit columns', () => {
      const csv = [
        'Date;Description;Debit;Credit',
        '13.04.2026;Miete;1.234,56;',
        '14.04.2026;Gehalt;;2.000,00',
      ].join('\n');
      expect(parseGenericCSV(csv).map((t) => [t.date, t.amount])).toEqual([
        ['2026-04-13', -1234.56],
        ['2026-04-14', 2000],
      ]);
    });

    test('all-ambiguous dates: month-first is kept, with a warning; dateOrder overrides', () => {
      const csv = [
        'Date,Description,Amount',
        '03/04/2026,A,-1.00',
        '05/06/2026,B,-2.00',
      ].join('\n');

      const assumed = parseGenericCSVDetailed(csv);
      expect(assumed.transactions.map((t) => t.date)).toEqual(['2026-03-04', '2026-05-06']);
      expect(assumed.detected.dateOrderSource).toBe('assumed');
      expect(assumed.warnings).toHaveLength(1);
      expect(assumed.warnings[0]).toContain('Date order is ambiguous');
      expect(assumed.warnings[0]).toContain('dateOrder');

      const dmy = parseGenericCSVDetailed(csv, { dateOrder: 'dmy' });
      expect(dmy.transactions.map((t) => t.date)).toEqual(['2026-04-03', '2026-06-05']);
      expect(dmy.warnings).toEqual([]);
      expect(dmy.detected.dateOrderSource).toBe('option');

      const mdy = parseGenericCSVDetailed(csv, { dateOrder: 'mdy' });
      expect(mdy.transactions.map((t) => t.date)).toEqual(['2026-03-04', '2026-05-06']);
      expect(mdy.warnings).toEqual([]);
    });

    test('contradictory dates fail the whole file', () => {
      const csv = [
        'Date,Description,Amount',
        '13/04/2026,A,-1.00',
        '04/13/2026,B,-2.00',
      ].join('\n');
      expect(() => parseGenericCSV(csv)).toThrow('Dates in this file are inconsistent');
    });

    test('a dateOrder override the file contradicts fails', () => {
      const csv = ['Date,Description,Amount', '13/04/2026,A,-1.00'].join('\n');
      expect(() => parseGenericCSV(csv, { dateOrder: 'mdy' })).toThrow('cannot be read that way');
    });

    test('contradictory number formats fail the whole file; decimal overrides', () => {
      const csv = [
        'Date,Description,Amount',
        '2026-04-03,A,"-1.234,56"',
        '2026-04-04,B,"-1,234.56"',
      ].join('\n');
      expect(() => parseGenericCSV(csv)).toThrow('mix number formats');

      // Forced: the row in the other format is left out and reported, never misread.
      const forced = parseGenericCSVDetailed(csv, { decimal: ',' });
      expect(forced.transactions.map((t) => t.amount)).toEqual([-1234.56]);
      expect(forced.warnings).toHaveLength(1);
      expect(forced.warnings[0]).toContain('1 row was left out');
      expect(forced.warnings[0]).toContain('-1,234.56');
    });

    test('"1.234" with nothing to settle it keeps the decimal point but warns; decimal overrides', () => {
      const csv = ['Date,Description,Amount', '2026-04-03,A,-1.234', '2026-04-04,B,-50'].join('\n');
      const assumed = parseGenericCSVDetailed(csv);
      expect(assumed.transactions.map((t) => t.amount)).toEqual([-1.234, -50]);
      expect(assumed.warnings).toHaveLength(1);
      expect(assumed.warnings[0]).toContain('Number format is ambiguous');

      const comma = parseGenericCSVDetailed(csv, { decimal: ',' });
      expect(comma.transactions.map((t) => t.amount)).toEqual([-1234, -50]);
      expect(comma.warnings).toEqual([]);
    });

    test('a numeric-looking amount that cannot be read is left out with a warning', () => {
      const csv = [
        'Date,Description,Amount',
        '2026-04-03,A,-10.00',
        '2026-04-04,B,12.34.56',
        '2026-04-05,C,',
        '2026-04-06,D,n/a',
      ].join('\n');
      const { transactions, warnings } = parseGenericCSVDetailed(csv);
      expect(transactions.map((t) => t.description)).toEqual(['A']);
      expect(warnings).toEqual(['1 row was left out because the amount could not be read ("12.34.56").']);
    });

    test('a date that cannot be read is kept as written, with a warning', () => {
      const csv = ['Date,Description,Amount', '4 Mar 2026,A,-10.00'].join('\n');
      const { transactions, warnings } = parseGenericCSVDetailed(csv);
      expect(transactions[0].date).toBe('4 Mar 2026');
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('date that could not be read');
    });
  });

  describe('US files are unchanged', () => {
    test('MM/DD/YYYY with a day over 12: month-first, no warnings', () => {
      const csv = [
        'Date,Description,Amount',
        '03/04/2026,Rent,"-1,234.56"',
        '03/15/2026,Paycheck,"$2,000.00"',
        '03/16/2026,Refund,(45.00)',
        '03/17/2026,Bonus,"1,234"',
        '3/5/2026,Coffee,-4.50',
      ].join('\n');
      const { transactions, warnings, detected } = parseGenericCSVDetailed(csv);
      expect(transactions.map((t) => [t.date, t.amount])).toEqual([
        ['2026-03-04', -1234.56],
        ['2026-03-15', 2000],
        ['2026-03-16', -45],
        ['2026-03-17', 1234],
        ['2026-03-05', -4.5],
      ]);
      expect(warnings).toEqual([]);
      expect(detected).toEqual({ decimal: '.', decimalSource: 'detected', dateOrder: 'mdy', dateOrderSource: 'detected' });
    });

    test('whole-dollar thousands ("1,234") with no decimals anywhere are thousands, silently', () => {
      const csv = ['Date,Description,Amount', '2026-03-04,Rent,"-1,234"', '2026-03-05,Coffee,-5'].join('\n');
      const { transactions, warnings } = parseGenericCSVDetailed(csv);
      expect(transactions.map((t) => t.amount)).toEqual([-1234, -5]);
      expect(warnings).toEqual([]);
    });

    test('ISO dates raise no date-order warning', () => {
      const csv = ['Date,Description,Amount', '2026-03-04,Rent,-10.00'].join('\n');
      expect(parseGenericCSVDetailed(csv).warnings).toEqual([]);
    });
  });
});
