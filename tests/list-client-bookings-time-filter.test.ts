// 261222-ewx (Part 1): Postgres-free unit tests for listClientBookings'
// new excludePastToday parameter. Same db-chain-mock style as
// tests/calendar-agenda-reminder-queries.test.ts — listClientBookings calls
// getConn() internally, which resolves to the mocked `db` whenever no
// withBusinessContext transaction is open, exactly as in that precedent file.

import { listClientBookings } from '../src/database/queries';
import { db } from '../src/database/db';

jest.mock('../src/database/db', () => ({
  db: {
    select: jest.fn(),
  },
}));

interface SelectChain {
  from: jest.Mock;
  where: jest.Mock;
  orderBy: jest.Mock;
}

function makeSelectChain(result: unknown[]): SelectChain {
  const chain = {} as SelectChain;
  chain.from = jest.fn().mockReturnValue(chain);
  chain.where = jest.fn().mockReturnValue(chain);
  chain.orderBy = jest.fn().mockResolvedValue(result);
  return chain;
}

const mockedDb = db as unknown as { select: jest.Mock };

function row(id: number, calendarDate: string, calendarTime: string) {
  return {
    id,
    businessId: 1,
    clientPhone: '30111',
    bookingStatus: 'confirmed',
    calendarDate,
    calendarTime,
  };
}

describe('listClientBookings excludePastToday (261222-ewx Part 1)', () => {
  // 2026-07-09T15:00:00Z = 18:00 Athens (UTC+3, summer DST)
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-07-09T15:00:00Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  it('with no 3rd argument, returns every matching row unfiltered (regression guard)', async () => {
    const rows = [row(1, '2026-07-09', '10:00'), row(2, '2026-07-09', '20:00')];
    mockedDb.select.mockReturnValueOnce(makeSelectChain(rows));

    const result = await listClientBookings(1, '30111');

    expect(result).toEqual(rows);
  });

  it('excludePastToday=true drops a row from today whose time already passed, keeps one still ahead', async () => {
    const pastToday = row(1, '2026-07-09', '10:00'); // already passed (now is 18:00 Athens)
    const futureToday = row(2, '2026-07-09', '20:00'); // still ahead
    mockedDb.select.mockReturnValueOnce(makeSelectChain([pastToday, futureToday]));

    const result = await listClientBookings(1, '30111', true);

    expect(result).toEqual([futureToday]);
  });

  it('excludePastToday=true drops a row from an earlier past date entirely, keeps a future-date row', async () => {
    const earlierPastDate = row(1, '2026-07-01', '10:00');
    const futureDate = row(2, '2026-07-15', '10:00');
    mockedDb.select.mockReturnValueOnce(makeSelectChain([earlierPastDate, futureDate]));

    const result = await listClientBookings(1, '30111', true);

    expect(result).toEqual([futureDate]);
  });
});
