import * as bcrypt from 'bcrypt';

/** Everyone who signed up before bcrypt 6 has a hash made by version 5. */
describe('Passwords hashed by bcrypt 5', () => {
  it.each([
    ['Sunny123day', '$2b$10$5cGe5B0FPwjpP9xd58isxOZQH2j/q5uXe5ucPUan3zUZ9sYbnPd/.'],
    ['pässwörd🔑1', '$2b$10$HqF660/KxyENv1hYqE2Z/OQVcYOpQNzeyFrfTGC9gsNu4NtxyOpWG'],
    ['x'.repeat(80) + '1', '$2b$10$tSMpXXGNEbpiF9CkNEDb/uZ4KffFTAM8.bAVa4mbJjvgg7wZ5D.Hq'],
  ])('%s still opens the account, and a wrong one does not', async (password, hash) => {
    expect(await bcrypt.compare(password, hash)).toBe(true);
    expect(await bcrypt.compare(`${password[0] === 'A' ? 'B' : 'A'}${password.slice(1)}`, hash)).toBe(false);
  });

  it('comes with its binary for the image we deploy, so a build needs nothing from elsewhere', () => {
    const { existsSync } = require('fs');
    expect(existsSync(require.resolve('bcrypt/prebuilds/linux-x64/bcrypt.musl.node'))).toBe(true);
  });
});
