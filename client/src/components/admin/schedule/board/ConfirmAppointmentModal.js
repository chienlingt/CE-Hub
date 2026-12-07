import React, { useEffect, useState } from 'react';
import Modal from '../../../common/Modal';
import Button from '../../../common/Button';

/**
 * Confirm an Odoo appointment the booking-time check held (a CE Hub data
 * problem, e.g. the address could not be located). Odoo is told the date and
 * session are confirmed; the planning run then puts it on a trip.
 */
export default function ConfirmAppointmentModal({ order, busy, onCancel, onConfirm }) {
  const [note, setNote] = useState('');
  useEffect(() => { setNote(''); }, [order?.id]);
  if (!order) return null;

  const failed = order.appointmentCheck?.failed ?? [];
  return (
    <Modal show onClose={onCancel} maxWidth="max-w-md">
      <h2 className="text-base font-semibold text-gray-900">Confirm appointment for {order.doNo}?</h2>
      <p className="mt-1 text-xs text-gray-600">
        {order.requestedDateKey ? `${order.requestedDateKey} ${order.requestedSession ?? ''}`.trim() : 'The requested session'} is
        confirmed to Odoo. The planning run puts it on a trip the day before.
      </p>
      {failed.length > 0 && (
        <div className="mt-3 rounded-md border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900">
          <p className="font-medium">Held because:</p>
          <ul className="mt-1 list-disc pl-4">
            {failed.map(f => <li key={f.code}>{f.label}{f.detail ? ` — ${f.detail}` : ''}</li>)}
          </ul>
          <p className="mt-1">Fix the data first if you can (e.g. the address), so the trip can be routed.</p>
        </div>
      )}
      <label className="mt-3 block text-xs font-medium text-gray-700" htmlFor="confirm-appointment-note">
        Note (optional)
      </label>
      <textarea
        id="confirm-appointment-note"
        value={note}
        maxLength={2000}
        onChange={e => setNote(e.target.value)}
        rows={2}
        className="mt-1 w-full rounded-md border border-gray-300 px-2 py-1 text-sm"
      />
      <div className="mt-4 flex gap-2">
        <Button variant="secondary" fullWidth onClick={onCancel}>Cancel</Button>
        <Button fullWidth disabled={busy} onClick={() => onConfirm(note.trim())}>Confirm appointment</Button>
      </div>
    </Modal>
  );
}
