import { readFileSync } from 'fs';
import { join } from 'path';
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
