// server/utils/phone.js

/**
 * A stored contact number in the format agreed for Odoo: +60123456789.
 * Employees are stored as "012-3456789", "0123456789" or two numbers in one field
 * ("012-3456789 / 013-9876543"); only the first number is used. Numbers without a
 * country code are Malaysian. Returns null for a missing or unusable number, so Odoo
 * shows a blank field instead of a wrong number.
 *
 * @param {string|null|undefined} raw
 * @returns {string|null}
 */
function toInternationalPhone(raw) {
  const first = String(raw ?? '').split(/[/,;|&\n]/).map(part => part.trim()).find(part => /\d/.test(part));
  if (!first) return null;
  const digits = first.replace(/\D/g, '');

  let number;
  if (first.startsWith('+')) number = digits;
  else if (digits.startsWith('00')) number = digits.slice(2);
  else if (digits.startsWith('0')) number = `60${digits.slice(1)}`;
  else if (digits.startsWith('60')) number = digits;
  else return null;

  if (number.startsWith('60')) {
    const national = number.slice(2).replace(/^0/, ''); // "+60 012-..." keeps the local 0 by mistake
    return /^[1-9]\d{7,9}$/.test(national) ? `+60${national}` : null;
  }
  return /^[1-9]\d{7,14}$/.test(number) ? `+${number}` : null;
}

module.exports = { toInternationalPhone };
