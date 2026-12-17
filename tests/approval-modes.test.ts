import test from 'node:test';
import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import { approvalModeOutcome, createApprovalModes } from '../src/server/approval-modes.ts';
import { becauseOf } from '../src/server/trust-basis.ts';
import { becauseText } from '../src/shared/trust.ts';

type StoredRow = { action: string; mode: string };
type AskedRow = { action: string; asked: number; last_asked: Date | string };

function fakePool(
  options: {
    modes?: StoredRow[];
    asked?: AskedRow[];
    session?: { id: string }[];
  } = {},
) {
  const modes = new Map((options.modes ?? []).map((row) => [row.action, row.mode]));
  const asked = options.asked ?? [];
  const calls: { sql: string; params: unknown[] }[] = [];
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      const text = sql.replace(/\s+/g, ' ').trim();
      calls.push({ sql: text, params });
      if (text.includes('action=ANY($2::text[])')) {
        const [owner, actions] = params as [string, string[]];
        assert.equal(owner, 'owner');
        return {
          rows: actions
            .filter((action) => modes.has(action))
            .map((action) => ({ action, mode: modes.get(action)! })),
        };
      }
      if (text.startsWith('SELECT a.id FROM approvals')) {
        return { rows: options.session ?? [] };
      }
      if (
        text.startsWith('SELECT action,mode FROM approval_modes WHERE owner_id=$1') &&
        !text.includes('ANY')
      ) {
        return { rows: Array.from(modes, ([action, mode]) => ({ action, mode })) };
      }
      if (text.startsWith('SELECT action,count(*)::int AS asked')) {
        return { rows: asked };
      }
      if (text.startsWith('DELETE FROM approval_modes')) {
        const [, action] = params as [string, string];
        modes.delete(action);
        return { rows: [] };
      }
      if (text.startsWith('INSERT INTO approval_modes')) {
        const [, action, mode] = params as [string, string, string];
        modes.set(action, mode);
        return { rows: [] };
      }
      throw new Error(`Unexpected query: ${text}`);
    },
  };
  return { pool: pool as unknown as Pool, modes, calls };
}

test('approval modes resolve exact action, default fallback, and protected NOD actions', async () => {
  const fake = fakePool({
    modes: [
      { action: '*', mode: 'always' },
      { action: 'GMAIL_SEND_EMAIL', mode: 'never' },
    ],
  });
  const modes = createApprovalModes(fake.pool, 'owner');
  assert.equal(await modes.modeFor('GMAIL_SEND_EMAIL'), 'never');
  assert.equal(await modes.modeFor('GMAIL_DELETE_MESSAGE'), 'always');
  assert.equal(await modes.modeFor('NOD_browser'), 'always');
  assert.equal(await modes.modeFor('NOD_schedule_create'), 'default');
  assert.equal(await modes.modeFor('NOD_skill_add'), 'default');
  assert.equal(
    fake.calls.some((call) => call.params.includes('NOD_schedule_create')),
    false,
  );
});

test('approval modes ignore invalid stored values and return a bounded action list', async () => {
  const fake = fakePool({
    modes: [
      { action: '*', mode: 'once' },
      { action: 'GMAIL_SEND_EMAIL', mode: 'always' },
      { action: 'NOD_limits_update', mode: 'never' },
      { action: 'BAD ACTION', mode: 'never' },
    ],
    asked: [
      { action: 'GMAIL_SEND_EMAIL', asked: 3, last_asked: '2026-12-17T09:00:00.000Z' },
      { action: 'NOD_limits_update', asked: 2, last_asked: '2026-12-17T10:00:00.000Z' },
      { action: 'SLACK_POST_MESSAGE', asked: 1, last_asked: new Date('2026-12-16T10:00:00.000Z') },
    ],
  });
  const view = await createApprovalModes(fake.pool, 'owner').list();
  assert.equal(view.defaultMode, 'once');
  assert.equal(
    view.actions.find((item) => item.action === 'NOD_limits_update'),
    undefined,
  );
  assert.equal(
    view.actions.find((item) => item.action === 'BAD ACTION'),
    undefined,
  );
  const slack = view.actions.find((item) => item.action === 'SLACK_POST_MESSAGE');
  assert.deepEqual(slack && { mode: slack.mode, effective: slack.effective, asked: slack.asked }, {
    mode: 'default',
    effective: 'once',
    asked: 1,
  });
  const gmail = view.actions.find((item) => item.action === 'GMAIL_SEND_EMAIL');
  assert.deepEqual(gmail && { mode: gmail.mode, effective: gmail.effective, asked: gmail.asked }, {
    mode: 'always',
    effective: 'always',
    asked: 3,
  });
  assert.ok(view.actions.some((item) => item.action === 'NOD_browser'));
  assert.ok(view.actions.length < 100);
});

test('approval modes update stores, deletes, validates and rejects protected actions', async () => {
  const fake = fakePool();
  const modes = createApprovalModes(fake.pool, 'owner');
  let view = await modes.update({ action: 'GMAIL_SEND_EMAIL', mode: 'always' });
  assert.equal(view.actions.find((item) => item.action === 'GMAIL_SEND_EMAIL')?.mode, 'always');
  assert.equal(fake.modes.get('GMAIL_SEND_EMAIL'), 'always');

  view = await modes.update({ action: 'GMAIL_SEND_EMAIL', mode: 'default' });
  assert.equal(fake.modes.has('GMAIL_SEND_EMAIL'), false);

  await modes.update({ action: '*', mode: 'once' });
  assert.equal((await modes.list()).defaultMode, 'once');

  await assert.rejects(
    () => modes.update({ action: 'NOD_schedule_create', mode: 'never' }),
    /always uses Nod/,
  );
  await assert.rejects(() => modes.update({ action: 'GMAIL_SEND_EMAIL', mode: 'sometimes' }), {
    message: 'Choose an action and an approval mode.',
    statusCode: 400,
  });
  await assert.rejects(
    () => modes.update({ action: 'GMAIL_SEND_EMAIL', mode: 'never', extra: 1 }),
    {
      statusCode: 400,
    },
  );
});

test('approval mode session lookup is per action and skipped for protected actions', async () => {
  const fake = fakePool({ session: [{ id: 'approval-1' }] });
  const modes = createApprovalModes(fake.pool, 'owner');
  assert.equal(await modes.sessionApproval('turn-1', 'GMAIL_SEND_EMAIL'), 'approval-1');
  const call = fake.calls.at(-1)!;
  assert.match(call.sql, /approved_turn\.session_id=current_turn\.session_id/);
  assert.match(call.sql, /status IN \('confirmed','executing','completed'\)/);
  assert.deepEqual(call.params, ['owner', 'turn-1', 'GMAIL_SEND_EMAIL']);
  assert.equal(await modes.sessionApproval('turn-1', 'NOD_vault_allow'), undefined);
  assert.equal(fake.calls.length, 1);
});

test('approval mode outcomes force, allow, or leave the trust check in charge', () => {
  const base = {
    hasBasis: false,
    hasInstructionChange: false,
    reviewFailed: false,
    verdict: false,
    ruleRequired: false,
  };
  assert.equal(approvalModeOutcome({ ...base, mode: 'always', hasBasis: true }), 'force');
  assert.equal(approvalModeOutcome({ ...base, mode: 'always', verdict: true }), 'force');
  assert.equal(approvalModeOutcome({ ...base, mode: 'once', hasBasis: true }), 'force');
  assert.equal(approvalModeOutcome({ ...base, mode: 'default', verdict: false }), 'normal');
  assert.equal(approvalModeOutcome({ ...base, mode: 'default', hasBasis: true }), 'normal');
  assert.equal(approvalModeOutcome({ ...base, mode: 'never' }), 'allow');
  assert.equal(approvalModeOutcome({ ...base, mode: 'never', hasBasis: true }), 'normal');
  assert.equal(
    approvalModeOutcome({ ...base, mode: 'never', hasInstructionChange: true }),
    'normal',
  );
  assert.equal(approvalModeOutcome({ ...base, mode: 'never', reviewFailed: true }), 'normal');
  assert.equal(approvalModeOutcome({ ...base, mode: 'never', ruleRequired: true }), 'normal');
  assert.equal(approvalModeOutcome({ ...base, mode: 'never', verdict: undefined }), 'normal');
  assert.equal(approvalModeOutcome({ ...base, mode: 'never', verdict: true }), 'normal');
});

test('approval mode and session approval have readable trust because labels', () => {
  assert.deepEqual(becauseOf({ kind: 'approvalMode' }, false), { kind: 'approvalMode' });
  assert.deepEqual(becauseOf({ kind: 'sessionApproval', approvalId: 'a1' }, false), {
    kind: 'sessionApproval',
  });
  assert.equal(becauseText({ kind: 'approvalMode' }), 'Your approval setting allows it');
  assert.equal(becauseText({ kind: 'sessionApproval' }), 'You approved it for this session');
});
