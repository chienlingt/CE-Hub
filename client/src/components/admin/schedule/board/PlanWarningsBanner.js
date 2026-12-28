import React from 'react';
import { AlertTriangle } from 'lucide-react';
import { FOCUS_RING } from '../../../common/tokens';
import { longDateLabel } from '../../../../utils/schedule/weekRange';

function WarningList({ items, onOpenOrder }) {
  return (
    <ul className="mt-2 max-h-40 space-y-0.5 overflow-y-auto text-xs">
      {items.map(w => (
        <li key={w.orderId} className="flex items-baseline gap-2">
          {w.loaded ? (
            <button
              type="button"
              onClick={() => onOpenOrder(w.orderId)}
              className={`font-mono font-medium text-amber-950 underline hover:text-amber-700 ${FOCUS_RING}`}
            >
              {w.doNo}
            </button>
          ) : (
            <span className="font-mono">{w.doNo}</span>
          )}
          {w.window && <span className="text-amber-800">{w.window}</span>}
          <span className="min-w-0 flex-1 truncate" title={w.detail || w.text}>{w.text}</span>
        </li>
      ))}
    </ul>
  );
}

const BOX = 'mb-3 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900';

function Heading({ children }) {
  return (
    <h2 className="flex items-center gap-1.5 font-semibold">
      <AlertTriangle className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
      {children}
    </h2>
  );
}

/**
 * Warnings for the open date (selectDateWarnings): from D+2 on, the nightly
 * advance check's estimate ("may not fit"); up to D+1, DOs the real planning
 * run left out. A second box lists DOs that are planned, but on a team without
 * the skilled driver they need. Each line opens its DO.
 */
export default function PlanWarningsBanner({ warnings, dateKey, onOpenOrder }) {
  const n = warnings?.count ?? 0;
  const skillItems = warnings?.skillItems ?? [];
  if (!n && !skillItems.length) return null;
  const forecast = warnings.source === 'forecast';
  const title = forecast
    ? `Advance check: ${n} DO${n === 1 ? '' : 's'} may not fit on ${longDateLabel(dateKey)}`
    : `${n} DO${n === 1 ? ' was' : 's were'} not placed by the planning run for ${longDateLabel(dateKey)}`;
  const m = skillItems.length;
  const skillTitle = `${forecast ? 'Advance check: ' : ''}${m} DO${m === 1 ? ' needs' : 's need'} a skilled driver, but none was free on ${longDateLabel(dateKey)}`;

  return (
    <>
      {n > 0 && (
        <section role="status" aria-label={title} className={BOX}>
          <Heading>{title}</Heading>
          {forecast && (
            <p className="mt-0.5 text-xs text-amber-800">
              An estimate from last night, nothing has been moved. Free up a team or truck, or agree another session with the customer.
            </p>
          )}
          <WarningList items={warnings.items} onOpenOrder={onOpenOrder} />
        </section>
      )}
      {m > 0 && (
        <section role="status" aria-label={skillTitle} className={BOX}>
          <Heading>{skillTitle}</Heading>
          <p className="mt-0.5 text-xs text-amber-800">
            {forecast ? 'They would still go out with another team.' : 'They are planned with another team and can still go out.'}
          </p>
          <WarningList items={skillItems} onOpenOrder={onOpenOrder} />
        </section>
      )}
    </>
  );
}
