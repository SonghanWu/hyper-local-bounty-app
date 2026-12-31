/**
 * Loaded into the flow backend only: the first mail to an address with "unlucky"
 * in it fails, as when the mail service is down for a moment.
 */
const path = require('path');

const backend = path.resolve(__dirname, '../../../backend');
const { MailService } = require(path.join(backend, 'dist/mail/mail.service.js'));
const send = MailService.prototype.send;
if (!send) throw new Error('Mail is sent differently now: update flows/support/mail-trouble.js');

const failed = new Set();
MailService.prototype.send = async function (to, ...rest) {
  if (to.includes('unlucky') && !failed.has(to)) {
    failed.add(to);
    // "slow-unlucky": only after sign-up has stopped waiting
    if (to.includes('slow-unlucky')) await new Promise((resolve) => setTimeout(resolve, 4000));
    throw new Error('The mail service is down');
  }
  return send.call(this, to, ...rest);
};
