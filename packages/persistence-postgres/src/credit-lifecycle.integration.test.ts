import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type NakhDatabase } from './database.js';
import {
  PostgresCreditLedgerStore,
  type AppendCreditTransactionInput,
} from './credit-ledger-store.js';
import { runMigrations, verifyMigrations } from './migrations.js';
import { createIsolatedTestDatabase } from './testing/isolated-database.js';
import { createReportUser } from './testing/report-fixture.js';
import { createDeletionFixture } from './testing/deletion-fixture.js';

const url = process.env.NAKH_TEST_DATABASE_URL;
describe.skipIf(url === undefined)('M8 original credit lifecycle provenance', () => {
  let database: NakhDatabase, store: PostgresCreditLedgerStore;
  let isolated: Awaited<ReturnType<typeof createIsolatedTestDatabase>>;
  beforeAll(async () => {
    isolated = await createIsolatedTestDatabase(url!, 'm8_credit_provenance');
    await runMigrations(isolated.url, resolve('migrations'));
    database = createDatabase({
      url: isolated.url,
      poolMax: 24,
      statementTimeoutMs: 20000,
      lockTimeoutMs: 10000,
    });
    store = new PostgresCreditLedgerStore(database);
  });
  afterAll(async () => {
    await database?.destroy();
    await isolated?.destroy();
  });
  function write(userId: string): AppendCreditTransactionInput {
    return {
      transactionId: randomUUID(),
      userId,
      transactionType: 'admin_adjustment' as const,
      amount: 10n,
      idempotencyKey: randomUUID(),
      correlationId: randomUUID(),
    };
  }
  async function user(): Promise<string> {
    const id = await createReportUser(database, true),
      at = new Date();
    await database
      .insertInto('billing.credit_accounts')
      .values({ user_id: id, created_at: at, updated_at: at })
      .execute();
    return id;
  }
  it('commits one original epoch-zero credit under twenty-way replay without rewriting its chain', async () => {
    const id = await user(),
      input = write(id);
    const results = await Promise.all(
      Array.from({ length: 20 }, () => store.append({ ...input, transactionId: randomUUID() })),
    );
    expect(new Set(results.map((result) => result.transactionId)).size).toBe(1);
    expect(results.filter((result) => !result.replayed)).toHaveLength(1);
    const rows = await database
      .selectFrom('billing.credit_transactions')
      .selectAll()
      .where('user_id', '=', id)
      .execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      product_epoch: 0,
      balance_before: '0',
      balance_after: '10',
      account_version: 2,
    });
    expect(await store.getBalance(id)).toEqual({ balance: 10n, version: 2 });
    await expect(
      database
        .updateTable('billing.credit_transactions')
        .set({ product_epoch: 1 })
        .where('id', '=', results[0]!.transactionId)
        .execute(),
    ).rejects.toMatchObject({ code: '55000' });
    await expect(store.append({ ...input, amount: 11n })).rejects.toMatchObject({
      code: 'idempotency_conflict',
    });
  });
  it('denies projection rebinding and deletion, including an empty projection', async () => {
    const id = await user();
    await expect(
      database
        .updateTable('billing.credit_accounts')
        .set({ product_epoch: 1 })
        .where('user_id', '=', id)
        .execute(),
    ).rejects.toMatchObject({ code: '55000' });
    await expect(
      database
        .updateTable('billing.credit_accounts')
        .set({ created_at: new Date(0) })
        .where('user_id', '=', id)
        .execute(),
    ).rejects.toMatchObject({ code: '55000' });
    await expect(
      database.deleteFrom('billing.credit_accounts').where('user_id', '=', id).execute(),
    ).rejects.toMatchObject({ code: '55000' });
    expect(await store.getBalance(id)).toEqual({ balance: 0n, version: 1 });
  });
  it('preserves old money after a real tombstone and denies new credit and replay', async () => {
    let input: ReturnType<typeof write>;
    const fixture = await createDeletionFixture(database, async (id) => {
      await sql`UPDATE identity.accounts SET state='active',version=version+1,state_changed_at=clock_timestamp() WHERE user_id=${id}::uuid`.execute(
        database,
      );
      input = write(id);
      await store.append(input);
    });
    const before = await database
      .selectFrom('billing.credit_transactions')
      .selectAll()
      .where('user_id', '=', fixture.userId)
      .execute();
    await expect(store.append(input!)).rejects.toMatchObject({ code: 'capability_denied' });
    await expect(store.append(write(fixture.userId))).rejects.toMatchObject({
      code: 'capability_denied',
    });
    await expect(
      database
        .updateTable('billing.credit_accounts')
        .set({ balance: '0', version: 3 })
        .where('user_id', '=', fixture.userId)
        .execute(),
    ).rejects.toMatchObject({ code: '40001' });
    expect(await store.getBalance(fixture.userId)).toEqual({ balance: 10n, version: 2 });
    expect(
      await database
        .selectFrom('billing.credit_transactions')
        .selectAll()
        .where('user_id', '=', fixture.userId)
        .execute(),
    ).toEqual(before);
  });
  it('rechecks final current authority at deferred commit and rolls back the entire credit', async () => {
    const id = await user();
    await expect(
      database.transaction().execute(async (tx) => {
        await tx
          .insertInto('billing.credit_transactions')
          .values({
            id: randomUUID(),
            credit_account_id: id,
            user_id: id,
            product_epoch: 0,
            account_version: 2,
            transaction_type: 'admin_adjustment',
            amount: '10',
            balance_before: '0',
            balance_after: '10',
            payment_record_id: null,
            pending_payment_id: null,
            feature_unlock_id: null,
            nakh_id: null,
            idempotency_key: randomUUID(),
            correlation_id: randomUUID(),
          })
          .execute();
        await tx
          .updateTable('billing.credit_accounts')
          .set({ balance: '10', version: 2, updated_at: new Date() })
          .where('user_id', '=', id)
          .execute();
        await sql`UPDATE identity.accounts SET state='restricted',version=version+1,state_changed_at=clock_timestamp() WHERE user_id=${id}::uuid`.execute(
          tx,
        );
      }),
    ).rejects.toMatchObject({ code: '40001' });
    expect(await store.getBalance(id)).toEqual({ balance: 0n, version: 1 });
    expect(
      await database
        .selectFrom('billing.credit_transactions')
        .select('id')
        .where('user_id', '=', id)
        .execute(),
    ).toEqual([]);
    expect(
      (
        await database
          .selectFrom('identity.accounts')
          .select('state')
          .where('user_id', '=', id)
          .executeTakeFirstOrThrow()
      ).state,
    ).toBe('active');
  });
  it('denies a forged ledger epoch and borrowed projection before admission', async () => {
    const id = await user(),
      other = await user();
    const row = {
      id: randomUUID(),
      credit_account_id: id,
      user_id: id,
      product_epoch: 0,
      account_version: 2,
      transaction_type: 'admin_adjustment' as const,
      amount: '10',
      balance_before: '0',
      balance_after: '10',
      payment_record_id: null,
      pending_payment_id: null,
      feature_unlock_id: null,
      nakh_id: null,
      idempotency_key: randomUUID(),
      correlation_id: randomUUID(),
    };
    await expect(
      database
        .insertInto('billing.credit_transactions')
        .values({ ...row, product_epoch: 1 })
        .execute(),
    ).rejects.toMatchObject({ code: '40001' });
    await expect(
      database
        .insertInto('billing.credit_transactions')
        .values({ ...row, credit_account_id: other })
        .execute(),
    ).rejects.toMatchObject({ code: '40001' });
    await expect(
      database
        .insertInto('billing.credit_transactions')
        .values({ ...row, transaction_type: 'refund', pending_payment_id: randomUUID() })
        .execute(),
    ).rejects.toMatchObject({ code: '40001' });
    expect(await store.getBalance(id)).toEqual({ balance: 0n, version: 1 });
  });
  it('waits behind a real committing tombstone and never appends late credit', async () => {
    await sql`CREATE FUNCTION public.m8_credit_pause_tombstone() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.state='deleted' AND OLD.state<>'deleted' THEN PERFORM pg_sleep(1.5); END IF; RETURN NEW; END $$`.execute(
      database,
    );
    await sql`CREATE TRIGGER m8_credit_pause_tombstone AFTER UPDATE ON identity.accounts FOR EACH ROW EXECUTE FUNCTION public.m8_credit_pause_tombstone()`.execute(
      database,
    );
    let id = '';
    const deletion = createDeletionFixture(database, async (owner) => {
      id = owner;
      await sql`UPDATE identity.accounts SET state='active',version=version+1,state_changed_at=clock_timestamp() WHERE user_id=${owner}::uuid`.execute(
        database,
      );
    });
    try {
      let sleeping = false;
      for (let attempt = 0; attempt < 200; attempt++) {
        sleeping = (
          await sql<{
            sleeping: boolean;
          }>`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event='PgSleep') AS sleeping`.execute(
            database,
          )
        ).rows[0]!.sleeping;
        if (sleeping) break;
        await delay(20);
      }
      expect(sleeping).toBe(true);
      const credit = store.append(write(id));
      const denied = expect(credit).rejects.toMatchObject({ code: 'capability_denied' });
      await deletion;
      await denied;
      expect(await store.getBalance(id)).toEqual({ balance: 0n, version: 1 });
      expect(
        await database
          .selectFrom('billing.credit_transactions')
          .select('id')
          .where('user_id', '=', id)
          .execute(),
      ).toEqual([]);
    } finally {
      await deletion;
      await sql`DROP TRIGGER m8_credit_pause_tombstone ON identity.accounts`.execute(database);
      await sql`DROP FUNCTION public.m8_credit_pause_tombstone()`.execute(database);
    }
  });
  it('upgrades populated migration 98 once and preserves every original financial field', async () => {
    const old = await createIsolatedTestDatabase(url!, 'm8_credit_upgrade');
    const directory = await mkdtemp(join(tmpdir(), 'nakh-credit-upgrade-'));
    const legacy = createDatabase({
      url: old.url,
      poolMax: 24,
      statementTimeoutMs: 20000,
      lockTimeoutMs: 10000,
    });
    try {
      for (const file of await readdir(resolve('migrations')))
        if (/^\d{6}_[a-z0-9_]+\.sql$/u.test(file) && Number(file.slice(0, 6)) <= 98)
          await copyFile(join(resolve('migrations'), file), join(directory, file));
      await runMigrations(old.url, directory);
      const id = await createReportUser(legacy, true),
        at = new Date(),
        transactionId = randomUUID();
      await legacy
        .insertInto('billing.credit_accounts')
        .values({ user_id: id, created_at: at, updated_at: at })
        .execute();
      await legacy.transaction().execute(async (tx) => {
        await sql`INSERT INTO billing.credit_transactions(id,credit_account_id,user_id,account_version,transaction_type,amount,balance_before,balance_after,idempotency_key,correlation_id)
          VALUES(${transactionId}::uuid,${id}::uuid,${id}::uuid,2,'admin_adjustment',13,0,13,${randomUUID()},${randomUUID()}::uuid)`.execute(
          tx,
        );
        await sql`UPDATE billing.credit_accounts SET balance=13,version=2 WHERE user_id=${id}::uuid`.execute(
          tx,
        );
      });
      const previousCredit = await legacy
        .selectFrom('billing.credit_transactions')
        .selectAll()
        .where('id', '=', transactionId)
        .executeTakeFirstOrThrow();
      const previousAccount = await legacy
        .selectFrom('billing.credit_accounts')
        .selectAll()
        .where('user_id', '=', id)
        .executeTakeFirstOrThrow();
      const upgrades = await Promise.all(
        Array.from({ length: 20 }, () => runMigrations(old.url, resolve('migrations'))),
      );
      expect(upgrades.flatMap((result) => result.applied)).toEqual([
        '000099_m8_credit_lifecycle_provenance.sql',
        '000100_m8_deletion_lifecycle_binding.sql',
        '000101_m8_credit_epoch_partition.sql',
        '000102_m8_support_epoch_closure.sql',
        '000103_m8_support_closure_proof_view.sql',
        '000104_m8_like_original_lives.sql',
        '000105_m8_nakh_original_lives.sql',
        '000106_m8_nakh_references.sql',
        '000107_m8_nakh_funding_lives.sql',
        '000108_m8_unreferenced_like_purge.sql',
        '000109_m8_notification_original_lives.sql',
        '000110_m8_nakh_retained_links.sql',
        '000111_m8_funded_nakh_archival.sql',
        '000112_m8_pending_nakh_references.sql',
        '000113_m8_pending_funding_binding.sql',
        '000114_m8_paid_pending_archival.sql',
        '000115_m8_terminal_pending_archival.sql',
        '000116_m8_flow_references.sql',
        '000117_m8_flow_archival.sql',
        '000118_m8_referenced_like_archival.sql',
        '000119_m8_unlock_original_references.sql',
        '000120_m8_owned_unlock_archival.sql',
        '000121_m8_match_original_lives.sql',
        '000122_m8_pair_archival.sql',
        '000123_m8_notification_references.sql',
        '000124_m8_notification_archival.sql',
        '000125_m8_owned_transport_batches.sql',
        '000126_m8_operational_outbox_cancellation.sql',
        '000127_m8_product_checkpoint.sql',
        '000128_m8_product_fence_lock_order.sql',
        '000129_m8_account_media_provider_work.sql',
        '000130_m8_media_checkpoint.sql',
        '000131_m8_private_photo_parallel_read.sql',
        '000132_m8_sample_source_cleanup.sql',
        '000133_m8_liked_by_request_life.sql',
        '000134_m7_account_action_proof_index.sql',
        '000135_m8_deletion_sessions.sql',
        '000136_m8_ephemeral_checkpoint.sql',
        '000137_m8_retention_manifest.sql',
        '000138_m8_final_verification.sql',
        '000139_m8_account_control.sql',
        '000140_m8_deletion_localization.sql',
        '000141_m8_return_approval.sql',
        '000142_m8_fresh_account_return.sql',
        '000143_m8_return_localization.sql',
        '000144_m8_fresh_entry_localization.sql',
        '000145_m8_retention_policy.sql',
        '000146_m8_retained_source_membership.sql',
        '000147_m8_support_content_release.sql',
        '000148_m8_protected_profile_change_lives.sql',
        '000149_m8_live_retained_safety_holds.sql',
        '000150_m8_batched_photo_sources.sql',
        '000151_m8_minimal_review_response_receipts.sql',
        '000152_m9_signup_presentation.sql',
        '000153_m9_candidate_media_authority.sql',
        '000154_m9_preview_consumption_disposition.sql',
        '000155_m9_guest_preview_delivery.sql',
        '000156_m9_profile_detail_presentation.sql',
        '000157_m9_public_report_presentation.sql',
        '000158_m9_administrator_signin_presentation.sql',
        '000159_m9_chat_presentation.sql',
        '000160_m9_chat_relay_presentation.sql',
        '000161_m9_chat_reporting.sql',
        '000162_m9_runtime_permission_lock.sql',
        '000163_m9_launch_cohort_authority.sql',
        '000164_m9_private_trial_invitations.sql',
        '000165_m9_free_test_credits.sql',
        '000166_m9_profile_settings_menus.sql',
        '000167_m9_profile_correction_review.sql',
        '000168_m9_explore_filter_menus.sql',
        '000169_m9_liked_by_profile_authority.sql',
        '000170_m9_liked_by_customer_delivery.sql',
        '000171_m9_nakh_customer_presentation.sql',
        '000172_m9_stars_purchase_presentation.sql',
        '000173_m9_private_invitation_capacity.sql',
      ]);
      expect(
        await legacy
          .selectFrom('billing.credit_transactions')
          .selectAll()
          .where('id', '=', transactionId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ ...previousCredit, product_epoch: 0 });
      expect(
        await legacy
          .selectFrom('billing.credit_accounts')
          .selectAll()
          .where('user_id', '=', id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ ...previousAccount, product_epoch: 0 });
      expect(await verifyMigrations(old.url, resolve('migrations/verify'))).toContain(
        '000099_m8_credit_lifecycle_provenance.sql',
      );
      expect((await runMigrations(old.url, resolve('migrations'))).applied).toEqual([]);
      const appended = await new PostgresCreditLedgerStore(legacy).append({
        ...write(id),
        amount: 1n,
      });
      expect(appended).toMatchObject({ balanceBefore: 13n, balanceAfter: 14n, accountVersion: 3 });
    } finally {
      await legacy.destroy();
      await old.destroy();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
