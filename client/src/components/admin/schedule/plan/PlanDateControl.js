// "Plan {date}" — runs the B.1 planning run for the day on the Board now.
//
// The 18:00 run plans tomorrow on its own; this is for DOs that arrived after
// it, or a day the admin wants replanned. No preview: the run commits straight
// away after a confirmation, replanning unapproved DOs only (approved trips
// stay). Under the button: the date's last run, from gateway.planStatus.

import React, { useState } from 'react';
import { CalendarCog, Loader2 } from 'lucide-react';
import { format } from 'date-fns';
import Modal from '../../../common/Modal';
import Button from '../../../common/Button';
import { parseDateKey, longDateLabel } from '../../../../utils/schedule/weekRange';

const TRIGGER_LABEL = { cron: 'daily run', catchup: 'catch-up run', manual: 'admin' };

/** "Last run 18:00 · 20 placed · 4 deferred · daily run", or the no-run text. */
export function lastRunLine(lastRun) {
  if (!lastRun) return 'No run yet for this date';
  const at = lastRun.finishedAt ? format(new Date(lastRun.finishedAt), 'd MMM HH:mm') : '—';
  return `Last run ${at} · ${lastRun.placed} placed · ${lastRun.deferred} deferred · ${TRIGGER_LABEL[lastRun.trigger] ?? lastRun.trigger}`;
}

export default function PlanDateControl({ dateKey, today, lastRun, counts, canEdit, onPlan }) {
  const [step, setStep] = useState(null); // null | 'confirm' | 'running' | 'done'
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);

  if (!canEdit) return null;
  const past = dateKey < today;
  const d = parseDateKey(dateKey);
  const short = d ? format(d, 'EEE d MMM') : dateKey;

  const run = async () => {
    setStep('running');
    setError(null);
    try {
      setResult(await onPlan(dateKey));
    } catch (err) {
      setError(err?.message ?? String(err));
    }
    setStep('done');
  };
  const close = () => { if (step !== 'running') { setStep(null); setResult(null); setError(null); } };

  return (
    <>
      <span className="inline-flex flex-col items-end">
        <Button
          variant="secondary" size="sm" icon={step === 'running' ? Loader2 : CalendarCog}
          disabled={past || step === 'running'}
          title={past ? 'Past dates cannot be planned' : undefined}
          onClick={() => setStep('confirm')}
        >
          {step === 'running' ? 'Planning…' : `Plan ${short}`}
        </Button>
        <span className="mt-0.5 text-[10px] text-gray-500" data-testid="plan-last-run">{lastRunLine(lastRun)}</span>
      </span>

      <Modal show={Boolean(step)} onClose={close} maxWidth="max-w-md">
        {step === 'confirm' && (
          <>
            <h2 className="text-base font-semibold text-gray-900">Plan {longDateLabel(dateKey)}?</h2>
            <p className="mt-1 text-sm text-gray-700">
              Replans {counts.movable} unapproved DO{counts.movable === 1 ? '' : 's'} on this date into team trips.
              Approved trips stay. It takes up to a minute and saves straight away.
            </p>
            {counts.notConfirmed > 0 && (
              <p className="mt-2 text-xs text-amber-700">
                {counts.notConfirmed} DO{counts.notConfirmed === 1 ? ' has' : 's have'} an appointment on hold and
                will not be placed until confirmed.
              </p>
            )}
            <div className="mt-4 flex gap-2">
              <Button variant="secondary" fullWidth onClick={close}>Cancel</Button>
              <Button fullWidth onClick={run}>Plan {short}</Button>
            </div>
          </>
        )}
        {step === 'running' && (
          <p className="flex items-center gap-2 text-sm text-gray-700" role="status">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            Planning {short}… B.2 is routing each trip.
          </p>
        )}
        {step === 'done' && (
          <>
            <h2 className="text-base font-semibold text-gray-900">{error ? 'Planning failed' : `Planned ${short}`}</h2>
            {error ? (
              <p className="mt-1 text-sm text-red-700">{error}</p>
            ) : (
              <>
                <p className="mt-1 text-sm text-gray-700">
                  {result.placed} DO{result.placed === 1 ? '' : 's'} placed on trips, {result.deferred} not placed.
                  {result.notConfirmed > 0 && ` ${result.notConfirmed} of those have an appointment on hold.`}
                </p>
                {result.deferred > 0 && (
                  <p className="mt-1 text-xs text-gray-600">The unscheduled list shows why, with a suggested session.</p>
                )}
                {result.notes.map(n => <p key={n} className="mt-1 text-xs text-amber-700">{n}</p>)}
              </>
            )}
            <div className="mt-4"><Button fullWidth onClick={close}>Close</Button></div>
          </>
        )}
      </Modal>
    </>
  );
}
