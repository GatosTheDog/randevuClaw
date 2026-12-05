// Quick task 261205-i3x (Task 1) integration tests against a REAL Postgres
// connection — mirrors tests/calendar-queries.test.ts's setup exactly.
//
// Precondition: a local Postgres database (default randevuclaw_test) with the
// current schema and migration 0017 applied:
//   DATABASE_URL=postgresql://manolis@localhost:5432/randevuclaw_test npx drizzle-kit push
//   DATABASE_URL=postgresql://manolis@localhost:5432/randevuclaw_test \
//     npm run db:apply-sql -- migrations/0017_client_name_manual_override.sql
//
// Covers:
//   - insertClientBusinessRelationship: a subsequent call with a DIFFERENT
//     clientName does NOT change the stored clientName when nameManuallySet
//     is already true (and nameManuallySet stays true).
//   - insertClientBusinessRelationship: a subsequent call with a different
//     clientName DOES overwrite it when nameManuallySet is still false
//     (existing D-04 behavior unchanged).
//   - updateClientRelationshipName writes both clientName and nameManuallySet
//     exactly as passed.

const TEST_DATABASE_URL =
  process.env.BOOKING_QUERIES_TEST_DATABASE_URL ??
  'postgresql://manolis@localhost:5432/randevuclaw_test';

const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;

process.env.DATABASE_URL = TEST_DATABASE_URL;
jest.resetModules();

/* eslint-disable @typescript-eslint/no-var-requires */
const schema = require('../src/database/schema');
const { db, pool } = require('../src/database/db');
const queries = require('../src/database/queries');
/* eslint-enable @typescript-eslint/no-var-requires */

const { eq } = require('drizzle-orm');

const RUN_ID = `test-client-name-manual-override-${Date.now()}`;

let businessId: number;

beforeAll(async () => {
  const [business] = await db
    .insert(schema.businesses)
    .values({ name: 'Client Name Manual Override Test Biz', slug: RUN_ID })
    .returning();
  businessId = business.id;
});

afterAll(async () => {
  await db
    .delete(schema.clientBusinessRelationships)
    .where(eq(schema.clientBusinessRelationships.businessId, businessId));
  await db.delete(schema.businesses).where(eq(schema.businesses.id, businessId));
  await pool.end();
  process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

describe('name_manually_set upsert preservation (quick task 261205-i3x)', () => {
  it('Test 1: a manually-set name survives a subsequent auto-upsert with a different Telegram name', async () => {
    const senderPhone = `${RUN_ID}-manual`;

    await queries.insertClientBusinessRelationship(businessId, senderPhone, 'Telegram Name');
    const rel = await queries.findClientBusinessRelationship(businessId, senderPhone);
    expect(rel).not.toBeNull();

    // Admin manually renames the client.
    await queries.updateClientRelationshipName(businessId, rel.id, 'Owner-Set Name', true);

    // A later inbound message carries a DIFFERENT Telegram display name.
    const upserted = await queries.insertClientBusinessRelationship(
      businessId,
      senderPhone,
      'New Telegram Name'
    );

    expect(upserted.clientName).toBe('Owner-Set Name');
    expect(upserted.nameManuallySet).toBe(true);
  });

  it('Test 2: a non-manual name still gets overwritten by the auto-upsert as before (D-04 unchanged)', async () => {
    const senderPhone = `${RUN_ID}-auto`;

    await queries.insertClientBusinessRelationship(businessId, senderPhone, 'First Telegram Name');
    const rel = await queries.findClientBusinessRelationship(businessId, senderPhone);
    expect(rel.nameManuallySet).toBe(false);

    const upserted = await queries.insertClientBusinessRelationship(
      businessId,
      senderPhone,
      'Second Telegram Name'
    );

    expect(upserted.clientName).toBe('Second Telegram Name');
    expect(upserted.nameManuallySet).toBe(false);
  });

  it('Test 3: updateClientRelationshipName writes both clientName and nameManuallySet exactly as passed', async () => {
    const senderPhone = `${RUN_ID}-update`;

    await queries.insertClientBusinessRelationship(businessId, senderPhone, 'Original Name');
    const rel = await queries.findClientBusinessRelationship(businessId, senderPhone);

    await queries.updateClientRelationshipName(businessId, rel.id, 'Renamed By Admin', true);
    const afterRename = await queries.findClientBusinessRelationship(businessId, senderPhone);
    expect(afterRename.clientName).toBe('Renamed By Admin');
    expect(afterRename.nameManuallySet).toBe(true);

    // Backfill-style call with manuallySet=false also writes exactly as passed.
    await queries.updateClientRelationshipName(businessId, rel.id, 'Backfill Name', false);
    const afterBackfill = await queries.findClientBusinessRelationship(businessId, senderPhone);
    expect(afterBackfill.clientName).toBe('Backfill Name');
    expect(afterBackfill.nameManuallySet).toBe(false);
  });
});
