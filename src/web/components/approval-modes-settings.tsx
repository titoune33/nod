import { useId, useState } from 'react';
import type {
  ApprovalModeAction,
  ApprovalModeSetting,
  ApprovalModesView,
} from '../../shared/approval-modes';
import Select from './select';
import { SettingRow } from './setting-row';
import { Notice } from './ui';
import { usePageData } from '../hooks/use-page-data';
import { api, errorMessage } from '../lib/api';

const path = '/api/approval-modes';

const modeLabels: Record<ApprovalModeSetting, string> = {
  default: 'Ask when needed',
  always: 'Always ask',
  once: 'Ask once per session',
  never: 'Act without asking',
};

function modeOptions(effective?: ApprovalModeSetting) {
  return [
    {
      value: 'default' as const,
      label:
        effective && effective !== 'default'
          ? `Use default (${modeLabels[effective]})`
          : 'Use default (Ask when needed)',
    },
    { value: 'always' as const, label: modeLabels.always },
    { value: 'once' as const, label: modeLabels.once },
    { value: 'never' as const, label: modeLabels.never },
  ];
}

function actionLabel(item: ApprovalModeAction) {
  return item.app ? `${item.title} · ${item.app}` : item.title;
}

export function ApprovalModesSettings() {
  const id = useId();
  const { data, error: loadError, update } = usePageData<ApprovalModesView>(path);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  async function change(action: string, mode: ApprovalModeSetting) {
    setBusy(action);
    setError('');
    try {
      const saved = await api<ApprovalModesView>(path, {
        method: 'PATCH',
        body: JSON.stringify({ action, mode }),
      });
      update(() => saved);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy('');
    }
  }

  return (
    <section className="account-region" aria-labelledby={`${id}-modes`}>
      <p className="setting-row-description">
        Choose when Nod asks before an action. <strong>Always ask</strong> asks every time,{' '}
        <strong>Ask once per session</strong> asks the first time in a conversation or task session
        and then runs that action without asking again, and <strong>Act without asking</strong> lets
        it run directly. Settings, schedules, memory, bots, sign-ins, payments and bug reports keep
        Nod’s normal check. Rules that forbid an action still apply.
      </p>
      {(error || loadError) && <Notice>{error || loadError}</Notice>}
      {!data && !loadError && <p className="setting-row-description">Loading approval settings…</p>}
      {data && (
        <>
          <SettingRow
            label="Default for other actions"
            labelId={`${id}-default`}
            description="Used when an action has no setting of its own."
          >
            <Select
              value={data.defaultMode}
              options={modeOptions()}
              disabled={busy !== ''}
              aria-label="Default approval mode"
              onValueChange={(value) => void change('*', value)}
            />
          </SettingRow>
          <div className="settings-subheading">
            <h3 id={`${id}-modes`}>Actions</h3>
          </div>
          {data.actions.map((item) => (
            <SettingRow
              key={item.action}
              label={actionLabel(item)}
              description={
                item.asked
                  ? `${item.action} · asked ${item.asked} ${item.asked === 1 ? 'time' : 'times'}`
                  : item.action
              }
            >
              <Select
                value={item.mode}
                options={modeOptions(item.effective)}
                disabled={busy !== ''}
                aria-label={`Approval mode for ${actionLabel(item)}`}
                onValueChange={(value) => void change(item.action, value)}
              />
            </SettingRow>
          ))}
        </>
      )}
    </section>
  );
}
