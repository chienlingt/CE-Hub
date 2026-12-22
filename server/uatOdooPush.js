// server/uatOdooPush.js
//
// Stands in for Odoo's "Send to CE Hub" button during a local UAT rehearsal
// (UAT-A1-ADM-001). Posts one new DO, in the shape GCA's webhook sends, to a
// CE Hub server running on this machine. Each run makes a new DO reference
// (UAT-A1-HHMMSS), so the test can be repeated. The remarks hold a different
// address and contact, which the remarks parser picks up after import.
//
// Usage:  cd server
//         node uatOdooPush.js                      (server on http://localhost:4000)
//         UAT_API_URL=http://localhost:4100 node uatOdooPush.js
//
// Needs ODOO_WEBHOOK_SECRET (read from server/.env) to match the server's.
// Refuses any URL that is not localhost: this is not for the lab or Odoo UAT.

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '.env') });

const base = (process.env.UAT_API_URL || 'http://localhost:4000').replace(/\/$/, '');
const host = new URL(base).hostname;
if (!['localhost', '127.0.0.1'].includes(host)) {
  console.error(`[uatOdooPush] Refusing to post to ${base}: only a local CE Hub server is allowed.`);
  process.exit(1);
}
const secret = process.env.ODOO_WEBHOOK_SECRET;
if (!secret) {
  console.error('[uatOdooPush] ODOO_WEBHOOK_SECRET is not set.');
  process.exit(1);
}

const now = new Date();
const kl = new Date(now.getTime() + 8 * 3600 * 1000);
const stamp = kl.toISOString().slice(11, 19).replace(/:/g, '');
const preferred = new Date(kl.getTime() + 5 * 86400000).toISOString().slice(0, 10);
const id = 995000 + (Math.floor(now.getTime() / 1000) % 4000);
const name = `UAT-A1-${stamp}`;

const payload = {
  id,
  name,
  sales_order_name: `S-UATA1-${stamp}`,
  order_line_model: 'stock.move',
  doo_ready: false,
  preferred_delivery_time: `${preferred}T02:00:00Z`,
  partner_name: 'Yusri bin Abdullah',
  partner_email: `uat.a1.${stamp}@demo.tbm.local`,
  partner_phone: '0124445566',
  delivery_address: '45, Jalan SS 3/37, Taman Universiti',
  delivery_city: 'Petaling Jaya',
  delivery_state_name: 'Selangor',
  delivery_zip: '47300',
  delivery_remarks: 'Pls send to my office instead: Level 5, Menara Ken TTDI, 37 Jalan Burhanuddin Helmi, '
    + '60000 Kuala Lumpur. Receiver Ms Joanne 016-221 9087. Use the loading bay at the back.',
  salesperson_name: 'Grace Tan',
  salesperson_phone: '0171112222',
  order_lines: [
    { order_line_id: id * 10 + 1, product_name: 'NOVA 3-Seater Fabric Sofa', product_uom_qty: 1, tracking: 'serial', serial_numbers: [] },
    { order_line_id: id * 10 + 2, product_name: 'KDK 56in Ceiling Fan K15', product_uom_qty: 2, tracking: 'serial', serial_numbers: [] },
  ],
  appointment: {
    request_ref: `GCA-APPT-${id}-${name}`,
    requested_date: preferred,
    requested_session: 'morning',
  },
};

(async () => {
  const response = await fetch(`${base}/api/webhooks/odoo/order`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-odoo-secret': secret },
    body: JSON.stringify(payload),
  });
  const body = await response.json().catch(() => ({}));
  console.log(`[uatOdooPush] ${response.status} ${name} (picking ${id}) →`, JSON.stringify(body));
  if (!response.ok) process.exitCode = 1;
})().catch(error => {
  console.error(`[uatOdooPush] Could not reach ${base}: ${error.message}`);
  process.exitCode = 1;
});
