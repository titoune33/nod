import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { approvalTitle } from './action-presentation.ts';
import type {
  ApprovalMode,
  ApprovalModeAction,
  ApprovalModeSetting,
  ApprovalModesView,
} from '../shared/approval-modes.ts';

export const approvalModeSchema = z.enum(['always', 'once', 'never']);
export type { ApprovalMode, ApprovalModeAction, ApprovalModeSetting, ApprovalModesView };

const actionSchema = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .regex(/^(?:\*|[A-Za-z0-9][A-Za-z0-9_.:-]*)$/);

const builtinActions = [
  'NOD_browser',
  'CONNECTED_HTTP',
  'CONNECTED_MCP_CALL',
  'CONNECTED_CLI',
  'LOCAL_FILES_READ',
  'LOCAL_FILES_WRITE',
  'LOCAL_FILES_EDIT',
  'LOCAL_FILES_MOVE',
  'LOCAL_FILES_TRASH',
  'LOCAL_FILES_CREATE_FOLDER',
  'LOCAL_FILES_IMPORT',
  'LOCAL_FILES_EXPORT',
  'COMPUTER_OPEN',
  'COMPUTER_TYPE',
  'COMPUTER_KEY',
  'COMPUTER_PRESS',
  'COMPUTER_SELECT',
  'COMPUTER_SET_VALUE',
];

export function modeableAction(action: string) {
  return action === 'NOD_browser' || !action.startsWith('NOD_');
}

export function approvalModeOutcome(input: {
  mode: ApprovalModeSetting;
  hasBasis: boolean;
  hasInstructionChange: boolean;
  reviewFailed: boolean;
  verdict?: unknown;
  ruleRequired: boolean;
}): 'force' | 'allow' | 'normal' {
  const forced = input.mode === 'always' || input.mode === 'once';
  if (input.hasBasis) return forced ? 'force' : 'normal';
  if (
    input.mode === 'never' &&
    !input.hasInstructionChange &&
    !input.reviewFailed &&
    input.verdict === false &&
    !input.ruleRequired
  )
    return 'allow';
  return forced ? 'force' : 'normal';
}

function parseMode(value: unknown): ApprovalMode | undefined {
  return approvalModeSchema.safeParse(value).success ? approvalModeSchema.parse(value) : undefined;
}

export function createApprovalModes(pool: Pool, ownerId: string) {
  async function modeFor(action: string): Promise<ApprovalModeSetting> {
    if (!modeableAction(action) || !actionSchema.safeParse(action).success) return 'default';
    const rows = (
      await pool.query<{ action: string; mode: string }>(
        'SELECT action,mode FROM approval_modes WHERE owner_id=$1 AND action=ANY($2::text[])',
        [ownerId, [action, '*']],
      )
    ).rows;
    const exact = rows?.find((row) => row.action === action && parseMode(row.mode));
    if (exact) return parseMode(exact.mode)!;
    const fallback = rows?.find((row) => row.action === '*' && parseMode(row.mode));
    return fallback ? parseMode(fallback.mode)! : 'default';
  }

  async function sessionApproval(turnId: string, action: string) {
    if (!modeableAction(action)) return undefined;
    const row = (
      await pool.query<{ id: string }>(
        `SELECT a.id FROM approvals a
         JOIN turns approved_turn ON approved_turn.id=a.turn_id AND approved_turn.owner_id=a.owner_id
         JOIN turns current_turn ON current_turn.id=$2 AND current_turn.owner_id=$1
         WHERE a.owner_id=$1 AND a.action=$3 AND approved_turn.session_id=current_turn.session_id
           AND a.status IN ('confirmed','executing','completed')
         ORDER BY a.created_at DESC,a.id DESC LIMIT 1`,
        [ownerId, turnId, action],
      )
    ).rows[0];
    return typeof row?.id === 'string' ? row.id : undefined;
  }

  async function list(): Promise<ApprovalModesView> {
    const [stored, asked] = await Promise.all([
      pool.query<{ action: string; mode: string }>(
        'SELECT action,mode FROM approval_modes WHERE owner_id=$1',
        [ownerId],
      ),
      pool.query<{ action: string; asked: number; last_asked: Date | string }>(
        `SELECT action,count(*)::int AS asked,max(created_at) AS last_asked
         FROM approvals WHERE owner_id=$1 GROUP BY action ORDER BY max(created_at) DESC LIMIT 200`,
        [ownerId],
      ),
    ]);
    const modes = new Map<string, ApprovalMode>();
    for (const row of stored.rows ?? []) {
      const mode = parseMode(row?.mode);
      if (
        mode &&
        actionSchema.safeParse(row.action).success &&
        (row.action === '*' || modeableAction(row.action))
      )
        modes.set(row.action, mode);
    }
    const defaultMode: ApprovalModeSetting = modes.get('*') ?? 'default';
    const seen = new Map<string, { asked: number; lastAsked: string | null }>();
    for (const row of asked.rows ?? []) {
      if (!modeableAction(row.action) || !actionSchema.safeParse(row.action).success) continue;
      const last =
        row.last_asked instanceof Date
          ? row.last_asked.toISOString()
          : typeof row.last_asked === 'string'
            ? row.last_asked
            : null;
      seen.set(row.action, { asked: Number(row.asked) || 0, lastAsked: last });
    }
    const names = [
      ...Array.from(seen.entries())
        .sort((a, b) => (b[1].lastAsked ?? '').localeCompare(a[1].lastAsked ?? ''))
        .map(([action]) => action),
      ...builtinActions,
      ...Array.from(modes.keys()).filter((action) => action !== '*'),
    ];
    const actions: ApprovalModeAction[] = [];
    for (const action of new Set(names)) {
      const title = approvalTitle(action);
      const mode = modes.get(action) ?? 'default';
      const usage = seen.get(action);
      actions.push({
        action,
        title: title.title,
        app: title.app,
        slug: title.slug,
        mode,
        effective: mode === 'default' ? defaultMode : mode,
        asked: usage?.asked ?? 0,
        lastAsked: usage?.lastAsked ?? null,
      });
    }
    return { defaultMode, actions };
  }

  async function update(input: unknown) {
    const parsed = z
      .object({ action: actionSchema, mode: z.union([approvalModeSchema, z.literal('default')]) })
      .strict()
      .safeParse(input);
    if (!parsed.success)
      throw Object.assign(new Error('Choose an action and an approval mode.'), { statusCode: 400 });
    const { action, mode } = parsed.data;
    if (action !== '*' && !modeableAction(action))
      throw Object.assign(new Error('This action always uses Nod’s normal approval check.'), {
        statusCode: 400,
      });
    if (mode === 'default')
      await pool.query('DELETE FROM approval_modes WHERE owner_id=$1 AND action=$2', [
        ownerId,
        action,
      ]);
    else
      await pool.query(
        `INSERT INTO approval_modes(owner_id,action,mode)
         VALUES($1,$2,$3)
         ON CONFLICT(owner_id,action) DO UPDATE SET mode=EXCLUDED.mode,updated_at=now()`,
        [ownerId, action, mode],
      );
    return list();
  }

  function registerRoutes(app: FastifyInstance) {
    app.get('/api/approval-modes', () => list());
    app.patch('/api/approval-modes', async (request) => update(request.body));
  }

  return { modeFor, sessionApproval, list, update, registerRoutes };
}

export type ApprovalModes = ReturnType<typeof createApprovalModes>;
