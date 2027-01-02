import { readFileSync } from 'fs';
import { join } from 'path';
import { SESv2Client } from '@aws-sdk/client-sesv2';
import { ConfigService } from '@nestjs/config';
import { MailService } from './mail.service';

const service = (settings: Record<string, string>) =>
  new MailService({ get: (name: string) => settings[name] } as ConfigService, {} as never);

it('really sends mail in production, where nothing else says so, and nowhere else', () => {
  expect(service({ NODE_ENV: 'production' }).isLogDriver).toBe(false);
  expect(service({ NODE_ENV: 'development' }).isLogDriver).toBe(true);
  expect(service({}).isLogDriver).toBe(true);
  expect(service({ NODE_ENV: 'production', MAIL_DRIVER: 'log' }).isLogDriver).toBe(true);
});

it('really sends it with the settings that are deployed', () => {
  const task = JSON.parse(readFileSync(join(__dirname, '../../../ecs/task-definition.json'), 'utf8'));
  const settings = Object.fromEntries(task.containerDefinitions[0].environment.map((e: any) => [e.name, e.value]));
  expect(service(settings).isLogDriver).toBe(false);
});

it('hands a mail to Amazon as it is, and passes on that it was refused', async () => {
  const send = jest.spyOn(SESv2Client.prototype, 'send').mockResolvedValue(undefined as never);
  const mail = service({ NODE_ENV: 'production' });
  await mail.send('ann@example.com', 'News — “piano” 🎹', 'Hi Ann,\n\nnews.');
  const [command, options] = send.mock.calls[0] as any;
  expect(command.input).toEqual({
    FromEmailAddress: 'PinGig <no-reply@pin-gig.com>',
    Destination: { ToAddresses: ['ann@example.com'] },
    Content: {
      Simple: {
        Subject: { Data: 'News — “piano” 🎹', Charset: 'UTF-8' },
        Body: { Text: { Data: 'Hi Ann,\n\nnews.', Charset: 'UTF-8' } },
      },
    },
  });
  // Some callers hold a gig locked meanwhile
  expect(options.abortSignal).toBeInstanceOf(AbortSignal);
  send.mockRejectedValue(new Error('Throttled') as never);
  await expect(mail.send('ann@example.com', 'News', 'news')).rejects.toThrow('Throttled');
  send.mockRestore();
});

it('writes to the real address of the team, unless another one is set', async () => {
  const before = process.env.SUPPORT_EMAIL;
  const send = jest.spyOn(MailService.prototype, 'send').mockResolvedValue();
  delete process.env.SUPPORT_EMAIL;
  await service({}).toTeam('News', 'news');
  process.env.SUPPORT_EMAIL = 'test@example.com';
  await service({}).toTeam('News', 'news');
  expect(send.mock.calls).toEqual([
    ['team@pin-gig.com', '[PinGig] News', 'news'],
    ['test@example.com', '[PinGig] News', 'news'],
  ]);
  send.mockRestore();
  if (before === undefined) delete process.env.SUPPORT_EMAIL;
  else process.env.SUPPORT_EMAIL = before;
});
