// client/src/components/order/AssignTimeslotModal.js
//
// Manage Orders › Assign to Timeslot: pick a date (DeliveryDatePicker), then a session; the truck is
// assigned automatically unless the admin chooses one. Data comes from
// GET /api/time-slots/assignable; the pick is sent as { date, session, truck_id }.

import { AlertCircle, Loader2, Truck, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import {
  AUTO_TRUCK,
  assignPayload,
  defaultDate,
  defaultSession,
  requestedPick,
  selectionSummary,
  sessionLabel,
  sessionStatus,
  truckHint,
  truckOptionLabel,
} from '../../utils/assignTimeslot';
import { getTotalProductCount } from '../../utils/orderHelpers';
import DeliveryDatePicker from './DeliveryDatePicker';

const STATUS_TONE = {
  good: 'text-green-700',
  low: 'text-amber-700',
  muted: 'text-gray-600',
};

export default function AssignTimeslotModal({ order, view, loadingView, error, submitting, onConfirm, onClose, onRetry }) {
  const requested = useMemo(() => requestedPick(order), [order]);
  const [date, setDate] = useState(null);
  const [sessionKey, setSessionKey] = useState(null);
  const [truck, setTruck] = useState(AUTO_TRUCK);

  // Open on the requested date (and session) once the dates arrive.
  useEffect(() => {
    if (!view) return;
    const first = defaultDate(view, requested);
    setDate(first);
    setSessionKey(defaultSession(view.dates.find(d => d.date === first), requested));
    setTruck(AUTO_TRUCK);
  }, [view, requested]);

  const day = view?.dates.find(d => d.date === date) || null;
  const session = day?.sessions.find(s => s.session === sessionKey && s.available) || null;

  const pickDate = (value) => {
    setDate(value);
    setSessionKey(defaultSession(view.dates.find(d => d.date === value), requested));
    setTruck(AUTO_TRUCK);
  };
  const pickSession = (value) => {
    setSessionKey(value);
    setTruck(AUTO_TRUCK);
  };

  const products = getTotalProductCount(order.order_products);
  const subtitle = [
    order.odoo_order_ref || 'Not synced',
    order.customers?.full_name,
    order.buildings?.building_name,
    `${products} ${products === 1 ? 'item' : 'items'}`,
  ].filter(Boolean).join(' · ');

  return (
    <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
      <div role="dialog" aria-modal="true" aria-labelledby="assign-timeslot-title" className="bg-white rounded-lg shadow-xl max-w-xl w-full max-h-[90vh] flex flex-col">
        <div className="flex justify-between items-start px-6 py-5 border-b border-gray-200">
          <div className="min-w-0">
            <h2 id="assign-timeslot-title" className="text-xl font-bold text-gray-800">Assign Order to Timeslot</h2>
            <p className="text-sm text-gray-600 mt-1 truncate">{subtitle}</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="p-2 -m-2 text-gray-400 hover:text-gray-600">
            <X className="w-6 h-6" />
          </button>
        </div>

        <div className="px-6 py-5 space-y-5 overflow-y-auto">
          {error && (
            <div className="bg-red-50 border border-red-200 rounded-lg p-3 flex items-center gap-2">
              <AlertCircle className="w-5 h-5 text-red-600 shrink-0" />
              <span className="text-red-700 text-sm flex-1">{error}</span>
              {!view && onRetry && (
                <button type="button" onClick={onRetry} className="text-sm font-semibold text-red-700 underline">Retry</button>
              )}
            </div>
          )}

          {loadingView && (
            <div className="flex items-center justify-center gap-2 py-10 text-gray-500">
              <Loader2 className="w-5 h-5 animate-spin" /> Loading timeslots…
            </div>
          )}

          {view && (
            <>
              <DeliveryDatePicker view={view} value={date} onChange={pickDate} requested={requested} />

              <fieldset className="space-y-1.5">
                <legend className="text-sm font-semibold text-gray-800 mb-1.5">Session</legend>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  {(day?.sessions || []).map(s => {
                    const status = sessionStatus(s);
                    const selected = s.session === sessionKey && s.available;
                    // Same dashed purple border as the requested day in the calendar.
                    const isRequested = requested?.date === date && requested?.session === s.session;
                    let look = 'border-gray-200 bg-white hover:border-purple-300';
                    if (selected) look = 'border-purple-500 bg-purple-50';
                    else if (!s.available) look = isRequested ? 'border-dashed border-purple-300 bg-gray-100 cursor-not-allowed' : 'border-gray-100 bg-gray-100 cursor-not-allowed';
                    else if (isRequested) look = 'border-dashed border-purple-400 bg-white hover:border-purple-500';
                    return (
                      <button
                        key={s.session}
                        type="button"
                        onClick={() => pickSession(s.session)}
                        disabled={!s.available}
                        aria-pressed={selected}
                        className={`min-h-[88px] p-3 rounded-lg border-2 flex flex-col items-center justify-center gap-1 transition-colors ${look}`}
                      >
                        {isRequested && <span className="sr-only">Requested: </span>}
                        <span className={`font-bold ${s.available ? 'text-gray-900' : 'text-gray-500'}`}>{sessionLabel(s.session)}</span>
                        <span className="text-sm text-gray-700">{s.start} – {s.end}</span>
                        <span className={`text-xs font-semibold ${STATUS_TONE[status.tone]}`}>{status.text}</span>
                      </button>
                    );
                  })}
                </div>
              </fieldset>

              <div className="space-y-1.5">
                <label htmlFor="assign-truck" className="block text-sm font-semibold text-gray-800">Truck</label>
                <select
                  id="assign-truck"
                  value={session ? truck : AUTO_TRUCK}
                  onChange={e => setTruck(e.target.value)}
                  disabled={!session}
                  className="w-full h-11 px-3 border border-gray-300 rounded-lg text-gray-900 bg-white disabled:bg-gray-100 disabled:text-gray-500 disabled:cursor-not-allowed focus:outline-none focus:ring-2 focus:ring-purple-500"
                >
                  <option value={AUTO_TRUCK}>{session ? 'Assign automatically (recommended)' : 'Assign automatically'}</option>
                  {(session?.trucks || []).map(t => (
                    <option key={t.id} value={t.id} disabled={!t.available}>{truckOptionLabel(t)}</option>
                  ))}
                </select>
                <p className="flex items-center gap-2 text-sm text-gray-600">
                  <Truck className="w-4 h-4 text-gray-500 shrink-0" aria-hidden="true" />
                  {truckHint(session, truck)}
                </p>
              </div>
            </>
          )}
        </div>

        <div className="flex items-center gap-3 px-6 py-4 border-t border-gray-200 bg-gray-50 rounded-b-lg">
          <p className={`flex-1 min-w-0 text-sm truncate ${session ? 'text-gray-900 font-medium' : 'text-gray-500'}`}>
            {selectionSummary(date, session, truck)}
          </p>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="h-11 px-4 border border-gray-300 rounded-lg bg-white text-gray-700 hover:bg-gray-50 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => onConfirm(assignPayload(date, session.session, truck))}
            disabled={!session || submitting}
            className="h-11 px-4 rounded-lg bg-purple-600 text-white font-semibold hover:bg-purple-700 disabled:bg-gray-400 disabled:cursor-not-allowed flex items-center gap-2"
          >
            {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
            {submitting ? 'Assigning…' : 'Assign'}
          </button>
        </div>
      </div>
    </div>
  );
}
