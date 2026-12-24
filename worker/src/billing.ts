/*
 * Prepaid balance: what an account has in credit minus what its requests cost.
 *
 * No Stripe integration yet. A deposit is recorded as a credit by hand (or
 * via a Stripe Payment Link shown from Settings), and billing stays off until
 * Settings.billingActive is on — before that, charges are tracked but nothing
 * is owed. Once on, a balance can go to −$5; at or past that line new requests
 * wait for a deposit.
 */
export const BALANCE_FLOOR_CENTS = 500;

/** Credits minus charges. Both in cents; the result can be negative. */
export function balanceCents(creditsCents: number, chargesCents: number): number {
  return Math.round(creditsCents) - Math.round(chargesCents);
}

/** Billing is live and the balance has reached the floor: a deposit is needed. */
export function balanceDue(balance: number, billingActive: boolean): boolean {
  return billingActive === true && balance <= -BALANCE_FLOOR_CENTS;
}
