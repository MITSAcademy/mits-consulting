/**
 * Checkout price guards.
 *
 * On 8 Oct course 1086 was set to $1 in the Hub to test PayGlocal live and was
 * never reset; a real buyer was charged $1 for a course the website showed at
 * $450. These tests fail the build if a test price is committed again.
 *
 *   Run:  npx jest checkoutPrices
 */

import catalog from '../lib/courseCatalog.data.json';
import { catalogSize, courseLengthAtPurchase, findCourse, isTestPrice, testPricedCourses, MIN_CHARGE_MINOR } from '../lib/courseCatalog';
import { billingCountryForDial, normalisePhone } from '../lib/buyerDetails';

describe('course catalog prices', () => {
  it('has no course priced below the checkout floor', () => {
    expect(testPricedCourses().map((c) => `${c.id} ${c.title}: ${c.amount}`)).toEqual([]);
  });

  it('charges the advertised $550 for AI Ethics & Responsible AI', () => {
    expect(findCourse(1086)?.amount).toBe(55000);
  });

  // Owner's rule, 12 Dec 2026: every course costs $450 to $650 USD, in steps of $50.
  it('keeps every fee between $450 and $650 USD', () => {
    expect(catalogSize()).toBe((catalog as { id: number }[]).length);
    const outside = (catalog as { id: number; amount: number; currency: string }[]).filter(
      (c) => c.currency !== 'USD' || c.amount < 45000 || c.amount > 65000 || c.amount % 5000 !== 0,
    );
    expect(outside.map((c) => `${c.id}: ${c.amount} ${c.currency}`)).toEqual([]);
  });

  it('treats anything under $5 as a test price', () => {
    expect(isTestPrice({ id: 1, title: 't', amount: 100, currency: 'USD' })).toBe(true);
    expect(isTestPrice({ id: 1, title: 't', amount: MIN_CHARGE_MINOR, currency: 'USD' })).toBe(false);
  });
});

describe('course length on certificates', () => {
  const before = new Date('2026-12-01T00:00:00Z');
  const after = new Date('2026-12-20T00:00:00Z');

  it('keeps the old length for learners who paid before the change', () => {
    expect(courseLengthAtPurchase(1001, before)).toBe('6 Months (180 hrs)');
    expect(courseLengthAtPurchase(1003, before)).toBe('6 Weeks (42 hrs)');
  });

  it('keeps a length for courses that have since left the catalog', () => {
    expect(findCourse(1080)).toBeUndefined();
    expect(courseLengthAtPurchase(1080, before)).toBe('8 Weeks (60 hrs)');
  });

  it('uses the current length for later purchases', () => {
    expect(courseLengthAtPurchase(1001, after)).toBe('8 Weeks (60 hrs)');
    expect(courseLengthAtPurchase(1001, null)).toBe('8 Weeks (60 hrs)');
  });
});

describe('billing country', () => {
  it('maps the buyer dial code instead of always sending India', () => {
    expect(billingCountryForDial(normalisePhone('+1 4165550123').countryCode)).toBe('US');
    expect(billingCountryForDial(normalisePhone('+91 9876543210').countryCode)).toBe('IN');
    expect(billingCountryForDial(normalisePhone('+44 7700900123').countryCode)).toBe('GB');
    expect(billingCountryForDial(null)).toBeNull();
  });
});
