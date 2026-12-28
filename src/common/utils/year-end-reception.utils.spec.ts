import {
  getYearEndReceptionDeadline,
  isYearEndReceptionAllowed,
} from './year-end-reception.utils';

const d = (y: number, m: number, day: number) => new Date(y, m - 1, day);

describe('year-end reception exception', () => {
  it.each([
    [d(2026, 12, 24), d(2026, 12, 28)],
    [d(2026, 12, 31), d(2027, 1, 4)],
    [d(2027, 12, 24), d(2027, 12, 27)],
  ])('deadline of %s', (operation, deadline) => {
    expect(getYearEndReceptionDeadline(operation)).toEqual(deadline);
  });

  it('only applies to Dec 24 and Dec 31', () => {
    for (const day of [d(2026, 12, 23), d(2026, 12, 25), d(2026, 12, 26), d(2027, 1, 1), d(2026, 11, 24)]) {
      expect(getYearEndReceptionDeadline(day)).toBeNull();
    }
  });

  it('is open through the deadline and closed afterwards', () => {
    expect(isYearEndReceptionAllowed(d(2026, 12, 24), d(2026, 12, 28))).toBe(true);
    expect(isYearEndReceptionAllowed(d(2026, 12, 24), d(2026, 12, 29))).toBe(false);
    expect(isYearEndReceptionAllowed(d(2026, 12, 31), d(2027, 1, 4))).toBe(true);
    expect(isYearEndReceptionAllowed(d(2026, 12, 31), d(2027, 1, 5))).toBe(false);
    expect(isYearEndReceptionAllowed(d(2026, 12, 31), d(2026, 12, 28))).toBe(false);
  });
});
