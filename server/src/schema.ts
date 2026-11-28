import { Type, Static } from '@sinclair/typebox';

export const USER_ID_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;
export const BACKUP_ID_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/;

export function isValidUserId(value: unknown): value is string {
  return typeof value === 'string' && USER_ID_PATTERN.test(value);
}

export function isValidBackupId(value: unknown): value is string {
  return typeof value === 'string' && BACKUP_ID_PATTERN.test(value);
}

export const UserIdHeaderSchema = Type.Object({
  'x-user-id': Type.Optional(Type.String({ pattern: '^[a-zA-Z0-9._-]{1,64}$' })),
});

export const BackupIdParamsSchema = Type.Object({
  id: Type.String({ pattern: '^[a-zA-Z0-9._-]{1,128}$' }),
}, { additionalProperties: false });

export const TabItemSchema = Type.Object({
  uuid: Type.String({ minLength: 1, maxLength: 128 }),
  url: Type.String({ minLength: 1, maxLength: 8192 }),
  title: Type.String({ maxLength: 2048 }),
  favIconUrl: Type.Optional(Type.String({ maxLength: 131072 })),
  pinned: Type.Boolean(),
  index: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });

export const WorkspaceSchema = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 128 }),
  name: Type.String({ maxLength: 256 }),
  tabs: Type.Array(TabItemSchema, { maxItems: 5000 }),
  customType: Type.Optional(Type.Union([
    Type.Literal('emoji'),
    Type.Literal('text'),
    Type.Literal('color'),
    Type.Literal('default'),
  ])),
  customValue: Type.Optional(Type.String({ maxLength: 128 })),
  color: Type.Optional(Type.String({ maxLength: 128 })),
  icon: Type.Optional(Type.String({ maxLength: 128 })),
  order: Type.Optional(Type.Integer()),
  isDivider: Type.Optional(Type.Boolean()),
  isArchived: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

export const SyncPayloadSchema = Type.Object({
  client_id: Type.String({ minLength: 1, maxLength: 128 }),
  updated_at: Type.Number(),
  active_workspace_id: Type.String({ maxLength: 128 }),
  workspaces: Type.Array(WorkspaceSchema, { maxItems: 500 }),
  version: Type.Optional(Type.Integer({ minimum: 0 })),
}, { additionalProperties: false });

export type SyncPayloadType = Static<typeof SyncPayloadSchema>;

export const BackupConfigSchema = Type.Object({
  interval: Type.Union([
    Type.Literal('hourly'),
    Type.Literal('daily'),
    Type.Literal('weekly'),
    Type.Literal('monthly'),
    Type.Literal('disabled'),
  ]),
  retentionCopies: Type.Integer({ minimum: 1, maximum: 100 }),
}, { additionalProperties: false });

export type BackupConfigType = Static<typeof BackupConfigSchema>;

export const BackupMetadataSchema = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 128 }),
  timestamp: Type.Number(),
  reason: Type.Union([Type.Literal('scheduled'), Type.Literal('manual')]),
  workspaces_count: Type.Integer({ minimum: 0 }),
  tabs_count: Type.Integer({ minimum: 0 }),
  client_id: Type.String({ maxLength: 128 }),
  size_bytes: Type.Optional(Type.Integer()),
}, { additionalProperties: false });

export const BackupListResponseSchema = Type.Object({
  backups: Type.Array(BackupMetadataSchema),
  config: BackupConfigSchema,
}, { additionalProperties: false });

