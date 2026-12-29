/**
 * Loaded into the flow backend only. Monthly payouts happen on the 1st, so
 * here there are none, whatever day it really is, until a test writes a date
 * into FLOW_MONTH_FILE.
 */
const fs = require('fs');
const path = require('path');

const backend = path.resolve(__dirname, '../../../backend');
require(path.join(backend, 'node_modules/reflect-metadata'));
const { OrdersService } = require(path.join(backend, 'dist/orders/orders.service'));

const real = OrdersService.prototype.monthlyHelperPayouts;
if (!real) throw new Error('OrdersService.monthlyHelperPayouts is gone: update flows/support/month-end.js');

OrdersService.prototype.monthlyHelperPayouts = async function () {
  let date;
  try {
    date = fs.readFileSync(process.env.FLOW_MONTH_FILE, 'utf8');
  } catch {
    return; // No month end asked for
  }
  await real.call(this, new Date(date));
  console.log(`FLOW month end done: ${date}`);
};
