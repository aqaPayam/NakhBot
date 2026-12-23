import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type NakhDatabase } from './database.js';
import { runMigrations, verifyMigrations } from './migrations.js';
import { createIsolatedTestDatabase } from './testing/isolated-database.js';
import { createDeletionFixture } from './testing/deletion-fixture.js';
import {
  createRetainedReportPhoto,
  createReportPhoto,
  createReportUser,
} from './testing/report-fixture.js';
import { assertDeletionCatalogCoverage, readDeletionCatalog } from './deletion-registry.js';

const url = process.env.NAKH_TEST_DATABASE_URL;
describe.skipIf(url === undefined)('M8 original Photo references and populated upgrade', () => {
  let database: NakhDatabase, isolated: Awaited<ReturnType<typeof createIsolatedTestDatabase>>;
  let deletedPhoto: string, held: Awaited<ReturnType<typeof createRetainedReportPhoto>>;
  let previousSource: unknown, previousHold: unknown;
  beforeAll(async () => {
    isolated = await createIsolatedTestDatabase(url!, 'nakh_m8_photo_reference');
    const directory = await mkdtemp(join(tmpdir(), 'nakh-photo-reference-'));
    try {
      for (const file of await readdir(resolve('migrations')))
        if (/^\d{6}_[a-z0-9_]+\.sql$/u.test(file) && Number(file.slice(0, 6)) <= 93)
          await copyFile(join(resolve('migrations'), file), join(directory, file));
      await runMigrations(isolated.url, directory);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    database = createDatabase({
      url: isolated.url,
      poolMax: 24,
      statementTimeoutMs: 20000,
      lockTimeoutMs: 15000,
    });
    held = await createRetainedReportPhoto(database);
    await createDeletionFixture(
      database,
      async (owner) => {
        const profile = await database
          .selectFrom('profile.profiles')
          .selectAll()
          .where('user_id', '=', held.target)
          .executeTakeFirstOrThrow();
        await database
          .insertInto('profile.profiles')
          .values({ ...profile, id: randomUUID(), user_id: owner })
          .execute();
        deletedPhoto = await createReportPhoto(database, owner);
      },
      'pre_epoch',
    );
    previousSource = await database
      .selectFrom('media.profile_photos')
      .selectAll()
      .where('id', '=', held.photoId)
      .executeTakeFirstOrThrow();
    previousHold = await database
      .selectFrom('media.report_photo_evidence_holds')
      .selectAll()
      .where('report_evidence_id', '=', held.evidenceId)
      .executeTakeFirstOrThrow();
    const upgrades = await Promise.all(
      Array.from({ length: 20 }, () => runMigrations(isolated.url, resolve('migrations'))),
    );
    expect(upgrades.flatMap((result) => result.applied)).toEqual([
      '000094_m8_photo_archival.sql',
      '000095_m8_evidence_checkpoint.sql',
      '000096_m8_product_batches.sql',
      '000097_m8_payment_lifecycle.sql',
      '000098_m8_media_delivery_authority.sql',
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
    expect(await verifyMigrations(isolated.url, resolve('migrations/verify'))).toContain(
      '000094_m8_photo_archival.sql',
    );
  });
  afterAll(async () => {
    held?.key.fill(0);
    await database?.destroy();
    await isolated?.destroy();
  });
  it('backfills held and deleted-user sources without copying product fields or changing evidence', async () => {
    for (const id of [held.photoId, deletedPhoto]) {
      const source = await database
        .selectFrom('media.profile_photos')
        .select(['id', 'profile_id', 'asset_id'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      expect(
        (
          await sql`SELECT * FROM media.photo_reference_anchors WHERE id=${id}::uuid`.execute(
            database,
          )
        ).rows,
      ).toEqual([source]);
    }
    expect(
      await database
        .selectFrom('media.profile_photos')
        .selectAll()
        .where('id', '=', held.photoId)
        .executeTakeFirstOrThrow(),
    ).toEqual(previousSource);
    expect(
      await database
        .selectFrom('media.report_photo_evidence_holds')
        .selectAll()
        .where('report_evidence_id', '=', held.evidenceId)
        .executeTakeFirstOrThrow(),
    ).toEqual(previousHold);
    assertDeletionCatalogCoverage(await readDeletionCatalog(database));
  });
  it('requires exact references for new photos and denies orphan, reassignment and retained-reference deletion', async () => {
    const user = await createReportUser(database, true),
      photo = await createReportPhoto(database, user);
    const source = await database
      .selectFrom('media.profile_photos')
      .select(['id', 'profile_id', 'asset_id'])
      .where('id', '=', photo)
      .executeTakeFirstOrThrow();
    expect(
      (
        await sql`SELECT * FROM media.photo_reference_anchors WHERE id=${photo}::uuid`.execute(
          database,
        )
      ).rows,
    ).toEqual([source]);
    await expect(
      sql`UPDATE media.photo_reference_anchors SET profile_id=${randomUUID()}::uuid WHERE id=${photo}::uuid`.execute(
        database,
      ),
    ).rejects.toMatchObject({ code: '55000' });
    await expect(
      sql`DELETE FROM media.photo_reference_anchors WHERE id=${photo}::uuid`.execute(database),
    ).rejects.toMatchObject({ code: '55000' });
    await expect(
      sql`INSERT INTO media.photo_reference_anchors VALUES(${randomUUID()}::uuid,${source.profile_id}::uuid,${randomUUID()}::uuid)`.execute(
        database,
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
  it('rolls back a source whose mandatory anchor insert is suppressed', async () => {
    const user = await createReportUser(database, true);
    await sql`CREATE FUNCTION media.m8_suppress_photo_anchor() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$`.execute(
      database,
    );
    await sql`CREATE TRIGGER a_m8_suppress_photo_anchor BEFORE INSERT ON media.photo_reference_anchors FOR EACH ROW EXECUTE FUNCTION media.m8_suppress_photo_anchor()`.execute(
      database,
    );
    try {
      await expect(createReportPhoto(database, user)).rejects.toMatchObject({ code: '23514' });
      expect(
        await database
          .selectFrom('media.profile_photos as photo')
          .innerJoin('profile.profiles as profile', 'profile.id', 'photo.profile_id')
          .select('photo.id')
          .where('profile.user_id', '=', user)
          .execute(),
      ).toEqual([]);
    } finally {
      await sql`DROP TRIGGER a_m8_suppress_photo_anchor ON media.photo_reference_anchors`.execute(
        database,
      );
      await sql`DROP FUNCTION media.m8_suppress_photo_anchor()`.execute(database);
    }
  });
});
