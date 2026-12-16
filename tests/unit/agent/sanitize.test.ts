import { describe, expect, test } from 'vitest';
import { scrubPrices } from '../../../src/lib/agent/sanitize';

describe('scrubPrices', () => {
  test('masks rupee amounts so prices never reach the visitor', () => {
    expect(scrubPrices('these go for ₹ 29,990 these days')).not.toContain('29,990');
    expect(scrubPrices('around Rs.1500 usually')).not.toContain('1500');
    expect(scrubPrices('INR 1,00,000 retail')).not.toContain('1,00,000');
  });

  test('leaves ordinary text untouched (no false positives)', () => {
    const text = 'the Sony XM6 has a 30-hour battery and cuts noise up to 43dB';
    expect(scrubPrices(text)).toBe(text);
    const text2 = 'rated 4.5 out of 5 by 12,000 shoppers';
    expect(scrubPrices(text2)).toBe(text2);
  });

  test('keeps the rest of the sentence readable', () => {
    const out = scrubPrices('usually ₹ 25,000 but worth it');
    expect(out).toContain('usually');
    expect(out).toContain('but worth it');
  });
});