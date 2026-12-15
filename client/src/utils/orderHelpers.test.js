import { formatRequestedBooking } from './orderHelpers';

test('shows the requested day and session from the booking request', () => {
  expect(formatRequestedBooking({ requested_appointment_date: '2026-12-18', requested_appointment_session: 'afternoon' }))
    .toEqual({ day: expect.stringMatching(/Fri.*18.*Dec|Dec.*18.*Fri|Fri.*Dec.*18/), session: 'Afternoon' });
});

test('is empty when the order has no booking request', () => {
  expect(formatRequestedBooking({})).toBeNull();
  expect(formatRequestedBooking({ requested_appointment_date: null })).toBeNull();
  expect(formatRequestedBooking({ requested_appointment_date: 'not a date' })).toBeNull();
});
