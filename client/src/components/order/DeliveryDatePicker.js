// client/src/components/order/DeliveryDatePicker.js
//
// Delivery date field for Manage Orders › Assign to Timeslot: shows the chosen
// date and drops down a compact month calendar (‹ › between the months that
// have dates). Only dates in `view.dates` with an open session can be picked.
// The calendar floats (position: fixed, placed from the field) so it neither
// grows the modal nor gets cut off by the modal's scroll area. It shows only the
// weeks the month touches, and is placed again when the month changes.

import { Calendar, ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { dateTags, dayState, formatDay, monthGrid, monthLabel, monthsInView, sessionLabel } from '../../utils/assignTimeslot';

const WEEKDAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
const DOT = { good: 'bg-green-600', low: 'bg-amber-600' };
const POPOVER_WIDTH = 372;
const GAP = 4;
const EDGE = 8;

export default function DeliveryDatePicker({ view, value, onChange, requested }) {
  const months = useMemo(() => monthsInView(view), [view]);
  const daysByKey = useMemo(() => new Map((view?.dates || []).map(d => [d.date, d])), [view]);
  const [open, setOpen] = useState(false);
  const [month, setMonth] = useState(null);
  const [pos, setPos] = useState(null);
  const fieldRef = useRef(null);
  const popRef = useRef(null);

  // Show the chosen date's month whenever the calendar opens or the date changes.
  useEffect(() => {
    if (value) setMonth(value.slice(0, 7));
    else setMonth(months[0] || null);
  }, [value, months, open]);

  const monthIndex = months.indexOf(month);
  const tags = value ? dateTags(value, { today: view?.today, requested }) : [];

  // Below the field, or above it when there is more room there; kept inside the window.
  const place = useCallback(() => {
    const field = fieldRef.current?.getBoundingClientRect();
    if (!field) return;
    const height = popRef.current?.offsetHeight || 0;
    const width = Math.min(POPOVER_WIDTH, window.innerWidth - 2 * EDGE);
    const left = Math.max(EDGE, Math.min(field.left, window.innerWidth - width - EDGE));
    const below = window.innerHeight - field.bottom - GAP;
    const above = field.top - GAP;
    const top = below >= height || below >= above
      ? field.bottom + GAP
      : Math.max(EDGE, field.top - GAP - height);
    setPos({ top, left, width });
  }, []);

  useLayoutEffect(() => {
    if (open) place();
    else setPos(null);
  }, [open, month, place]);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (e) => {
      if (!popRef.current?.contains(e.target) && !fieldRef.current?.contains(e.target)) setOpen(false);
    };
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    document.addEventListener('mousedown', onPointerDown);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      document.removeEventListener('mousedown', onPointerDown);
    };
  }, [open, place]);

  // Keyboard users land on the chosen day (or the first one they can pick).
  useEffect(() => {
    if (!open) return;
    const target = popRef.current?.querySelector('[data-day][aria-pressed="true"]')
      || popRef.current?.querySelector('[data-day]:not(:disabled)');
    target?.focus();
  }, [open]);

  const close = () => {
    setOpen(false);
    fieldRef.current?.focus();
  };
  const pick = (dateKey) => {
    onChange(dateKey);
    close();
  };

  return (
    <div className="space-y-1.5">
      <span id="assign-date-label" className="block text-sm font-semibold text-gray-800">Delivery date</span>
      <button
        ref={fieldRef}
        type="button"
        onClick={() => setOpen(o => !o)}
        onKeyDown={e => { if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false); } }}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-labelledby="assign-date-label assign-date-value"
        className={`w-full h-11 px-3 border rounded-lg bg-white flex items-center gap-2.5 text-left focus:outline-none focus:ring-2 focus:ring-purple-500 ${open ? 'border-purple-500 border-2' : 'border-gray-300'}`}
      >
        <Calendar className="w-[18px] h-[18px] text-purple-700 shrink-0" aria-hidden="true" />
        <span id="assign-date-value" className="flex-1 min-w-0 truncate text-gray-900">
          {value ? (
            <>
              <span className="font-semibold">{formatDay(value)}</span>
              {tags.length > 0 && <span className="text-gray-600">{` · ${tags.join(' · ')}`}</span>}
            </>
          ) : <span className="text-gray-500">Pick a date</span>}
        </span>
        <ChevronDown className={`w-[18px] h-[18px] text-gray-500 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
      </button>

      {open && month && (
        <div
          role="dialog"
          aria-label="Choose a delivery date"
          ref={popRef}
          onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } }}
          onBlur={e => {
            const next = e.relatedTarget;
            if (next && !popRef.current?.contains(next) && !fieldRef.current?.contains(next)) setOpen(false);
          }}
          style={pos ? { top: pos.top, left: pos.left, width: pos.width } : { top: 0, left: 0, width: POPOVER_WIDTH, visibility: 'hidden' }}
          className="fixed z-[60] border border-gray-200 rounded-xl shadow-xl bg-white p-4 space-y-2"
        >
          <div className="flex items-center justify-between">
            <button
              type="button"
              aria-label="Previous month"
              onClick={() => setMonth(months[monthIndex - 1])}
              disabled={monthIndex <= 0}
              className="w-10 h-10 rounded-lg flex items-center justify-center text-gray-700 hover:bg-gray-100 disabled:text-gray-300 disabled:hover:bg-transparent"
            >
              <ChevronLeft className="w-5 h-5" />
            </button>
            <span className="text-base font-bold text-gray-800" aria-live="polite">{monthLabel(month)}</span>
            <button
              type="button"
              aria-label="Next month"
              onClick={() => setMonth(months[monthIndex + 1])}
              disabled={monthIndex < 0 || monthIndex >= months.length - 1}
              className="w-10 h-10 rounded-lg flex items-center justify-center text-gray-700 hover:bg-gray-100 disabled:text-gray-300 disabled:hover:bg-transparent"
            >
              <ChevronRight className="w-5 h-5" />
            </button>
          </div>

          <div className="grid grid-cols-7 gap-1 text-center">
            {WEEKDAYS.map(w => (
              <span key={w} className="text-[11px] font-semibold text-gray-600 py-1" aria-hidden="true">{w}</span>
            ))}
            {monthGrid(month).map(key => {
              const day = daysByKey.get(key);
              const state = dayState(day);
              const inMonth = key.slice(0, 7) === month;
              const selected = key === value;
              const isRequested = requested?.date === key;
              const isToday = key === view?.today;
              const label = [
                formatDay(key, { withYear: true }),
                isToday && 'today',
                isRequested && 'requested',
                !day ? 'not bookable' : state.reason,
              ].filter(Boolean).join(', ');
              let box = 'border-2 border-transparent';
              if (selected) box = 'border-2 border-purple-500 bg-purple-50';
              else if (isRequested) box = 'border-2 border-dashed border-purple-400';
              else if (day && !state.open) box = 'border-2 border-transparent bg-gray-100';
              let text = 'text-gray-300';
              if (selected) text = 'text-purple-800';
              else if (state.open) text = inMonth ? 'text-gray-900' : 'text-gray-500';
              else if (day) text = 'text-gray-400';
              return (
                <button
                  key={key}
                  type="button"
                  data-day={key}
                  onClick={() => pick(key)}
                  disabled={!state.open}
                  aria-label={label}
                  aria-pressed={selected}
                  title={label}
                  className={`h-11 rounded-lg flex flex-col items-center justify-center gap-[3px] disabled:cursor-not-allowed ${box} ${state.open && !selected ? 'hover:bg-purple-50' : ''}`}
                >
                  <span className={`text-sm leading-none ${selected || isToday ? 'font-bold' : 'font-medium'} ${isToday ? 'underline' : ''} ${text}`}>
                    {Number(key.slice(8))}
                  </span>
                  <span className={`w-[5px] h-[5px] rounded-full ${state.open ? DOT[state.tone] : 'bg-transparent'}`} aria-hidden="true" />
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap gap-x-3.5 gap-y-1.5 pt-1.5 border-t border-gray-100 text-xs text-gray-600" aria-hidden="true">
            <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded border-2 border-dashed border-purple-400" />Requested</span>
            <span className="flex items-center gap-1.5"><span className="w-[7px] h-[7px] rounded-full bg-green-600" />Open</span>
            <span className="flex items-center gap-1.5"><span className="w-[7px] h-[7px] rounded-full bg-amber-600" />Few spots</span>
            <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded bg-gray-100" />Full or off</span>
          </div>
        </div>
      )}

      {requested && (
        <p className="text-sm text-purple-800">
          Customer requested {formatDay(requested.date)}, {sessionLabel(requested.session)}
        </p>
      )}
    </div>
  );
}
