import { describe, expect, it } from 'vitest';
import {
  assertDeletionCatalogCoverage,
  DELETION_REGISTRY,
  DELETION_OBJECT_PREFIXES,
  type DeletionCatalog,
} from './deletion-registry.js';

function expectedCatalog(): DeletionCatalog {
  return {
    tables: DELETION_REGISTRY.map((entry) => ({
      schema: entry.table.split('.')[0]!,
      table: entry.table.split('.')[1]!,
      columns: entry.columns,
    })),
    foreignKeys: DELETION_REGISTRY.flatMap((entry) =>
      entry.foreignKeys.map((key) => ({ table: entry.table, ...key })),
    ),
  };
}
describe('M8 schema coverage denial', () => {
  it('binds both reviewed media layouts to the native migration version', () => {
    const current = expectedCatalog();
    const beforeNakh = {
      ...current,
      tables: current.tables.map((t) =>
        t.schema === 'media' && t.table === 'delivery_grants'
          ? { ...t, columns: t.columns.filter((c) => c.name !== 'nakh_id') }
          : t,
      ),
    };
    const beforeQueue = {
      ...beforeNakh,
      tables: beforeNakh.tables.map((t) =>
        t.schema === 'channel_telegram' && t.table === 'liked_by_delivery_requests'
          ? {
              ...t,
              columns: t.columns.filter(
                (c) =>
                  ![
                    'session_grant_id',
                    'source_like_id',
                    'feature_unlock_id',
                    'profile_version',
                  ].includes(c.name),
              ),
            }
          : t,
      ),
    };
    const previous = {
      ...beforeQueue,
      tables: beforeQueue.tables.map((t) =>
        t.schema !== 'media' || t.table !== 'delivery_grants'
          ? t
          : {
              ...t,
              columns: t.columns.filter(
                (c) =>
                  c.name !== 'candidate_delivery_id' &&
                  c.name !== 'session_grant_id' &&
                  c.name !== 'feature_unlock_id',
              ),
            },
      ),
    };
    const beforeLike = {
      ...beforeQueue,
      tables: beforeQueue.tables.map((t) =>
        t.schema === 'media' && t.table === 'delivery_grants'
          ? { ...t, columns: t.columns.filter((c) => c.name !== 'feature_unlock_id') }
          : t,
      ),
    };
    expect(() => assertDeletionCatalogCoverage({ ...previous, schemaVersion: 152 })).not.toThrow();
    for (const schemaVersion of [
      153, 154, 155, 157, 159, 160, 161, 162, 163, 164, 165, 166, 167, 168,
    ])
      expect(() => assertDeletionCatalogCoverage({ ...beforeLike, schemaVersion })).not.toThrow();
    expect(() =>
      assertDeletionCatalogCoverage({ ...beforeQueue, schemaVersion: 169 }),
    ).not.toThrow();
    expect(() =>
      assertDeletionCatalogCoverage({ ...beforeNakh, schemaVersion: 170 }),
    ).not.toThrow();
    expect(() => assertDeletionCatalogCoverage({ ...current, schemaVersion: 171 })).not.toThrow();
    expect(() => assertDeletionCatalogCoverage({ ...current, schemaVersion: 172 })).not.toThrow();
    expect(() => assertDeletionCatalogCoverage({ ...current, schemaVersion: 173 })).not.toThrow();
    expect(() => assertDeletionCatalogCoverage({ ...current, schemaVersion: 174 })).toThrow();
    expect(() => assertDeletionCatalogCoverage({ ...beforeNakh, schemaVersion: 171 })).toThrow();
    expect(() => assertDeletionCatalogCoverage({ ...beforeQueue, schemaVersion: 170 })).toThrow();
    expect(() => assertDeletionCatalogCoverage({ ...beforeLike, schemaVersion: 169 })).toThrow();
    expect(() => assertDeletionCatalogCoverage({ ...current, schemaVersion: 168 })).toThrow();
    expect(() => assertDeletionCatalogCoverage({ ...previous, schemaVersion: 153 })).toThrow();
    expect(() => assertDeletionCatalogCoverage({ ...current, schemaVersion: 152 })).toThrow();
    for (const schemaVersion of [Number.NaN, 0, 136, 159, 152.5])
      expect(() => assertDeletionCatalogCoverage({ ...previous, schemaVersion })).toThrow();
  });
  it('rejects a new entity instead of applying an inherited retain/purge default', () => {
    const actual = expectedCatalog();
    expect(() =>
      assertDeletionCatalogCoverage({
        ...actual,
        tables: [
          ...actual.tables,
          { schema: 'profile', table: 'unclassified_private_data', columns: [] },
        ],
      }),
    ).toThrow(expect.objectContaining({ code: 'conflict' }));
  });
  it.each(['new_column', 'removed_column', 'type', 'nullable'] as const)(
    'rejects unreviewed %s drift even when all table names match',
    (kind) => {
      const actual = expectedCatalog(),
        first = actual.tables[0]!;
      const columns =
        kind === 'new_column'
          ? [...first.columns, { name: 'private_payload', type: 'text', nullable: true }]
          : kind === 'removed_column'
            ? first.columns.slice(1)
            : first.columns.map((item, index) =>
                index !== 0
                  ? item
                  : kind === 'type'
                    ? { ...item, type: 'text' }
                    : { ...item, nullable: !item.nullable },
              );
      expect(() =>
        assertDeletionCatalogCoverage({
          ...actual,
          tables: [{ ...first, columns }, ...actual.tables.slice(1)],
        }),
      ).toThrow(expect.objectContaining({ code: 'conflict' }));
    },
  );
  it.each(['added', 'removed', 'cascade'] as const)('rejects %s dependency drift', (kind) => {
    const actual = expectedCatalog(),
      first = actual.foreignKeys[0]!;
    const foreignKeys =
      kind === 'added'
        ? [...actual.foreignKeys, { ...first, definition: first.definition + ' DEFERRABLE' }]
        : kind === 'removed'
          ? actual.foreignKeys.slice(1)
          : [
              { ...first, definition: first.definition.replace('RESTRICT', 'CASCADE') },
              ...actual.foreignKeys.slice(1),
            ];
    expect(() => assertDeletionCatalogCoverage({ ...actual, foreignKeys })).toThrow(
      expect.objectContaining({ code: 'conflict' }),
    );
  });
  it('keeps financial, safety and workforce authority out of ordinary purge', () => {
    for (const table of [
      'billing.credit_transactions',
      'billing.telegram_stars_receipts',
      'moderation.reports',
      'media.report_photo_evidence_holds',
      'administration.admin_totp_credentials',
    ]) {
      const entry = DELETION_REGISTRY.find((item) => item.table === table)!;
      expect(entry.action).not.toBe('purge_product');
      expect(entry.releasePolicy).toBe('approval_required');
    }
    expect(
      DELETION_REGISTRY.find((item) => item.table === 'identity.guest_preview_counters')
        ?.classification,
    ).toBe('stable_identity');
    expect(
      DELETION_OBJECT_PREFIXES.find((item) => item.prefix.startsWith('variants/'))?.action,
    ).toBe('verify_absence');
    expect(
      DELETION_OBJECT_PREFIXES.find((item) => item.prefix.startsWith('evidence/')),
    ).toMatchObject({
      action: 'approved_policy_release',
      subjectScope: 'exact_retained_photo_evidence',
    });
    expect(() => {
      Object.assign(DELETION_REGISTRY[0]!, { action: 'purge_product' });
    }).toThrow();
  });
});
