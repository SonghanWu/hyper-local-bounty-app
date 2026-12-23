const fs = require('fs');

module.exports = async () => {
  globalThis.__FLOW_BACKEND__?.kill();
  // A refused tap is fine, a server error never is, even if no screen showed it
  const errors = fs
    .readFileSync(process.env.FLOW_BACKEND_LOG, 'utf8')
    .split('\n')
    .filter((line) => / ERROR /.test(line.replace(/\x1b\[\d+m/g, '')));
  if (errors.length) throw new Error(`The backend logged errors:\n${errors.slice(0, 20).join('\n')}`);
};
