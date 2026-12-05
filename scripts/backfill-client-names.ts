import {
  listAllBusinessIds,
  findBusinessById,
  updateClientRelationshipName,
} from '../src/database/queries';
import { getAllClientsForBusiness } from '../src/billing/queries';
import { getChat, botTokenStore } from '../src/telegram/client';
import { buildClientDisplayName, TelegramFrom } from '../src/webhooks/telegram';
import { logger } from '../src/utils/logger';

// Quick task 261205-hqn: one-off backfill tool that re-derives every existing
// client's full display name via Telegram's getChat API, patching client_name
// in place using the SAME buildClientDisplayName() helper the live webhook
// already uses. Dry-run by default (no DB write) — pass --apply to write.

// Conservative spacing well under Telegram's documented ~30 req/s ceiling for
// a one-off run over tens of clients.
const DEFAULT_DELAY_MS = 350;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface BackfillChange {
  businessId: number;
  businessName: string;
  relId: number;
  oldName: string | null;
  newName: string;
}

export interface BackfillResult {
  updated: number;
  unchanged: number;
  failed: number;
  skippedManual: number;
  changes: BackfillChange[];
}

export async function runBackfill(apply: boolean, delayMs: number = DEFAULT_DELAY_MS): Promise<BackfillResult> {
  const result: BackfillResult = { updated: 0, unchanged: 0, failed: 0, skippedManual: 0, changes: [] };

  const businessIds = await listAllBusinessIds();

  for (const businessId of businessIds) {
    const business = await findBusinessById(businessId);
    if (!business || !business.botToken) continue;

    const clients = await getAllClientsForBusiness(business.id);

    await botTokenStore.run(business.botToken, async () => {
      for (const client of clients) {
        try {
          // Quick task 261205-i3x (Feature A): a client the admin has
          // manually renamed must survive future backfill runs — skip
          // entirely before any Telegram/DB call.
          if (client.nameManuallySet) {
            result.skippedManual++;
            continue;
          }

          // senderPhone stores the Telegram numeric user id, not a phone number.
          const chat = await getChat(client.senderPhone);
          const from: TelegramFrom = {
            id: Number(client.senderPhone),
            first_name: chat.first_name,
            last_name: chat.last_name,
            username: chat.username,
          };
          const newName = buildClientDisplayName(from);

          if (!newName || !newName.trim() || newName === client.clientName) {
            result.unchanged++;
          } else {
            result.changes.push({
              businessId: business.id,
              businessName: business.name,
              relId: client.clientBusinessRelationshipId,
              oldName: client.clientName,
              newName,
            });
            if (apply) {
              // Quick task 261205-i3x: 4th arg `false` — a backfill-derived
              // name must never be marked as a manual override.
              await updateClientRelationshipName(business.id, client.clientBusinessRelationshipId, newName, false);
            }
            result.updated++;
          }
        } catch (err) {
          result.failed++;
          logger.warn(
            {
              businessId: business.id,
              relId: client.clientBusinessRelationshipId,
              err: err instanceof Error ? err.message : String(err),
            },
            'backfill-client-names: skipping client after error'
          );
        }
        await sleep(delayMs);
      }
    });
  }

  return result;
}

function printReport(apply: boolean, result: BackfillResult): void {
  console.log(
    apply ? 'APPLY mode — rows were updated.' : 'DRY-RUN mode — no rows were updated. Pass --apply to write.'
  );
  for (const c of result.changes) {
    console.log(
      `  [${apply ? 'UPDATED' : 'WOULD UPDATE'}] business=${c.businessId} (${c.businessName}) rel=${c.relId}: "${c.oldName ?? ''}" -> "${c.newName}"`
    );
  }
  console.log(
    `Summary: ${result.updated} ${apply ? 'updated' : 'would update'}, ${result.unchanged} unchanged, ${result.failed} failed, ${result.skippedManual} skipped (manually named).`
  );
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const result = await runBackfill(apply);
  printReport(apply, result);
  process.exit(0);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
