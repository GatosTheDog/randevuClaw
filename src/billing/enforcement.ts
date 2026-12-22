// Phase 8: Enforcement pre-check layer (ENFC-01/02/03).
//
// Quick task 261222-g4h (Phase 0 deletion, brief 12a, R3): the 'block' and
// 'flag' enforcement_policy modes are deleted — a live-production audit
// confirmed 'allow' on all 4 businesses and no client ever blocked. This
// function never refuses a booking anymore; it only computes whether the
// client has a valid/capacity membership and, when they don't, whether the
// owner should be alerted (the always-on unbilled-booking alert from quick
// 260813-ji5, now unconditional since there is no other policy left).
//
// Must be called INSIDE a withBusinessContext transaction so that
// getActiveMembershipForDeduction's SELECT FOR UPDATE lock is held until the
// surrounding transaction commits (SESS-01 / T-08-01 race guard).

import { ActiveMembershipForDeduction, getActiveMembershipForDeduction } from './queries';

export interface MembershipForBookingResult {
  /**
   * true whenever the booking proceeds WITHOUT a valid/capacity membership
   * (quick 260813-ji5: always-on unbilled-booking alert — the owner should
   * be notified whenever this happens, since there is no longer any policy
   * that would refuse the booking outright).
   */
  shouldAlert: boolean;
  /** null when no valid membership or exhausted pack */
  membership: ActiveMembershipForDeduction | null;
}

/**
 * Looks up the client's active membership for a booking and returns a
 * discriminated MembershipForBookingResult.
 *
 * Capacity rule (CR-04): sessionsRemaining === 0 is treated as no valid
 * membership (exhausted pack triggers the same alert path as absent
 * membership).
 */
export async function getMembershipForBooking(
  businessId: number,
  clientPhone: string
): Promise<MembershipForBookingResult> {
  const membership = await getActiveMembershipForDeduction(businessId, clientPhone);

  // CR-04: null membership OR exhausted pack (sessionsRemaining === 0) triggers the alert
  const hasCapacity =
    membership !== null &&
    (membership.sessionsRemaining === null || membership.sessionsRemaining > 0);

  if (!hasCapacity) {
    return { membership: null, shouldAlert: true };
  }

  // Client has a valid membership with remaining capacity
  return { membership, shouldAlert: false };
}
