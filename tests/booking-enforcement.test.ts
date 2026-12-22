// covers ENFC-03 (simplified contract after quick task 261222-g4h, R3)
// Unit tests for getMembershipForBooking — the membership-lookup layer in
// src/billing/enforcement.ts. Uses jest.mock to avoid real DB calls. The
// 'block'/'flag' enforcement_policy modes were deleted (brief 12a): booking
// never refuses solely on policy anymore, so these tests only cover the
// simplified 2-field { membership, shouldAlert } contract.

// ---------------------------------------------------------------------------
// Module mocks (hoisted before imports by Jest)
// ---------------------------------------------------------------------------

jest.mock('../src/billing/queries', () => ({
  getActiveMembershipForDeduction: jest.fn(),
  // Other exports referenced transitively — mocked to avoid real DB connections
  getRecentClientsForBusiness: jest.fn(),
  deductSession: jest.fn(),
  restoreCredit: jest.fn(),
  findMembershipByBooking: jest.fn(),
  getClientName: jest.fn(),
  getClientActiveMembership: jest.fn(),
  getActiveMembershipForClient: jest.fn(),
}));

jest.mock('../src/utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

// ---------------------------------------------------------------------------
// Imports (after jest.mock hoisting)
// ---------------------------------------------------------------------------

import { getMembershipForBooking } from '../src/billing/enforcement';
import { getActiveMembershipForDeduction } from '../src/billing/queries';
import type { ActiveMembershipForDeduction } from '../src/billing/queries';

const mockedGetActiveMembership = getActiveMembershipForDeduction as jest.MockedFunction<
  typeof getActiveMembershipForDeduction
>;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('getMembershipForBooking', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('no membership sets shouldAlert:true, membership:null (always-on unbilled-booking alert)', async () => {
    mockedGetActiveMembership.mockResolvedValue(null);

    const result = await getMembershipForBooking(1, 'clientPhone');

    expect(result.shouldAlert).toBe(true);
    expect(result.membership).toBeNull();
  });

  it('exhausted membership (sessionsRemaining: 0) also sets shouldAlert:true, membership:null', async () => {
    const exhaustedMembership: ActiveMembershipForDeduction = {
      id: 2,
      sessionsRemaining: 0,
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    };
    mockedGetActiveMembership.mockResolvedValue(exhaustedMembership);

    const result = await getMembershipForBooking(1, 'clientPhone');

    expect(result.shouldAlert).toBe(true);
    expect(result.membership).toBeNull();
  });

  it('valid membership with remaining capacity returns it with shouldAlert:false', async () => {
    const fakeMembership: ActiveMembershipForDeduction = {
      id: 1,
      sessionsRemaining: 5,
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    };
    mockedGetActiveMembership.mockResolvedValue(fakeMembership);

    const result = await getMembershipForBooking(1, 'clientPhone');

    expect(result.membership).toEqual(fakeMembership);
    expect(result.shouldAlert).toBe(false);
  });

  it('unlimited membership (sessionsRemaining: null) returns it with shouldAlert:false', async () => {
    const unlimitedMembership: ActiveMembershipForDeduction = {
      id: 3,
      sessionsRemaining: null,
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    };
    mockedGetActiveMembership.mockResolvedValue(unlimitedMembership);

    const result = await getMembershipForBooking(1, 'clientPhone');

    expect(result.membership).toEqual(unlimitedMembership);
    expect(result.shouldAlert).toBe(false);
  });
});
