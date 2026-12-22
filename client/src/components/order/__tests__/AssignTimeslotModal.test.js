import { fireEvent, render, screen } from '@testing-library/react';
import AssignTimeslotModal from '../AssignTimeslotModal';

const truck = (id, plate, extra = {}) => ({ id, plate_no: plate, tone: 1, driver_name: null, orders: 0, slot_id: null, available: true, reason: null, ...extra });
const session = (name, start, end, extra = {}) => ({
  session: name, start, end, booked: 2, cap: 20, left: 18, available: true, reason: null,
  auto: { slot_id: `${name}-slot`, truck_id: 't1', plate_no: 'WAA 1' },
  trucks: [truck('t1', 'WAA 1', { orders: 2 }), truck('t2', 'WBB 2'), truck('t3', 'WCC 3', { available: false, reason: 'maintenance' })],
  ...extra,
});
const sessions = (overrides = {}) => [
  session('morning', '10:00', '13:00', overrides.morning),
  session('afternoon', '14:00', '17:00', overrides.afternoon),
  session('evening', '17:00', '19:00', overrides.evening),
];
const VIEW = {
  today: '2026-12-23',
  cap: 20,
  dates: [
    { date: '2026-12-23', sessions: sessions({ morning: { available: false, reason: 'full', left: 0 } }) },
    { date: '2026-12-28', sessions: sessions() },
  ],
};
const ORDER = {
  id: 'o1', odoo_order_ref: '091/DOO/47736', order_status: 'Pending',
  customers: { full_name: 'UAT Cust 01' }, buildings: { building_name: 'Kota Damansara' },
  order_products: [{ quantity: 2 }],
  requested_appointment_date: '2026-12-28', requested_appointment_session: 'morning',
};

const renderModal = (props = {}) => {
  const onConfirm = jest.fn();
  render(<AssignTimeslotModal order={ORDER} view={VIEW} loadingView={false} error="" submitting={false} onConfirm={onConfirm} onClose={jest.fn()} {...props} />);
  return { onConfirm };
};

test('opens on the requested date and session with the truck on automatic', () => {
  const { onConfirm } = renderModal();
  expect(screen.getByRole('button', { name: /Delivery date Mon 28 Dec · Requested/ })).toBeInTheDocument();
  expect(screen.getByText('Customer requested Mon 28 Dec, Morning')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /Morning/ })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByLabelText('Truck')).toHaveValue('auto');
  expect(screen.getByText(/Will go to WAA 1/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Assign' }));
  expect(onConfirm).toHaveBeenCalledWith({ date: '2026-12-28', session: 'morning', truck_id: null });
});

test('a chosen truck is sent; blocked trucks cannot be chosen', () => {
  const { onConfirm } = renderModal();
  expect(screen.getByRole('option', { name: 'WCC 3 · off · maintenance' })).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Truck'), { target: { value: 't2' } });
  expect(screen.getByText(/You chose WBB 2/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Assign' }));
  expect(onConfirm).toHaveBeenCalledWith({ date: '2026-12-28', session: 'morning', truck_id: 't2' });
});

test('changing the date clears the session and truck; full sessions are disabled', () => {
  renderModal();
  fireEvent.change(screen.getByLabelText('Truck'), { target: { value: 't2' } });
  fireEvent.click(screen.getByRole('button', { name: /Delivery date/ }));
  fireEvent.click(screen.getByRole('button', { name: /^Wed 23 Dec 2026, today/ }));
  expect(screen.queryByRole('dialog', { name: 'Choose a delivery date' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: /Morning/ })).toBeDisabled();
  expect(screen.getByLabelText('Truck')).toBeDisabled();
  expect(screen.getByLabelText('Truck')).toHaveValue('auto');
  expect(screen.getByRole('button', { name: 'Assign' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: /Evening/ }));
  expect(screen.getByRole('button', { name: 'Assign' })).toBeEnabled();
});

test('shows loading, then an error with retry when the dates fail to load', () => {
  const onRetry = jest.fn();
  const { rerender } = render(<AssignTimeslotModal order={ORDER} view={null} loadingView error="" submitting={false} onConfirm={jest.fn()} onClose={jest.fn()} onRetry={onRetry} />);
  expect(screen.getByText(/Loading timeslots/)).toBeInTheDocument();
  rerender(<AssignTimeslotModal order={ORDER} view={null} loadingView={false} error="Failed to load timeslots" submitting={false} onConfirm={jest.fn()} onClose={jest.fn()} onRetry={onRetry} />);
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(onRetry).toHaveBeenCalled();
});

test('the calendar pages between months with dates and blocks days that cannot be picked', () => {
  const view = {
    ...VIEW,
    dates: [
      ...VIEW.dates,
      { date: '2027-01-01', sessions: sessions({ morning: { available: false, reason: 'no_trucks' }, afternoon: { available: false, reason: 'no_trucks' }, evening: { available: false, reason: 'no_trucks' } }) },
      { date: '2027-01-04', sessions: sessions() },
    ],
  };
  renderModal({ view });
  fireEvent.click(screen.getByRole('button', { name: /Delivery date/ }));
  expect(screen.getByText('December 2026')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Previous month' })).toBeDisabled();
  expect(screen.getByRole('button', { name: /^Mon 28 Dec 2026, requested$/ })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('button', { name: /^Tue 29 Dec 2026, not bookable$/ })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Next month' }));
  expect(screen.getByText('January 2027')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Next month' })).toBeDisabled();
  expect(screen.getByRole('button', { name: /^Fri 1 Jan 2027, no trucks free$/ })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: /^Mon 4 Jan 2027$/ }));
  expect(screen.getByRole('button', { name: /Delivery date Mon 4 Jan/ })).toBeInTheDocument();
});

test('Escape closes the calendar', () => {
  renderModal();
  fireEvent.click(screen.getByRole('button', { name: /Delivery date/ }));
  fireEvent.keyDown(screen.getByRole('dialog', { name: 'Choose a delivery date' }), { key: 'Escape' });
  expect(screen.queryByRole('dialog', { name: 'Choose a delivery date' })).not.toBeInTheDocument();
});

test('the calendar floats over the modal and closes on a click outside it', () => {
  renderModal();
  fireEvent.click(screen.getByRole('button', { name: /Delivery date/ }));
  const calendar = screen.getByRole('dialog', { name: 'Choose a delivery date' });
  expect(calendar).toHaveClass('fixed');
  expect(calendar.querySelectorAll('[data-day]')).toHaveLength(35);
  expect(screen.getByRole('button', { name: /^Mon 28 Dec 2026, requested$/ })).toHaveFocus();
  fireEvent.mouseDown(screen.getByText('Session'));
  expect(screen.queryByRole('dialog', { name: 'Choose a delivery date' })).not.toBeInTheDocument();
});

test('the requested session has a dashed border until it is selected; other dates do not show it', () => {
  renderModal();
  const morning = screen.getByRole('button', { name: /Requested: Morning/ });
  fireEvent.click(screen.getByRole('button', { name: /Afternoon/ }));
  expect(morning).toHaveClass('border-dashed');
  expect(screen.getByRole('button', { name: /Afternoon/ })).not.toHaveClass('border-dashed');
  fireEvent.click(morning);
  expect(morning).not.toHaveClass('border-dashed');
  fireEvent.click(screen.getByRole('button', { name: /Delivery date/ }));
  fireEvent.click(screen.getByRole('button', { name: /^Wed 23 Dec 2026, today/ }));
  expect(screen.queryByRole('button', { name: /Requested: Morning/ })).not.toBeInTheDocument();
});
