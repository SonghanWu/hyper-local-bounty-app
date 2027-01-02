import { beforeLeaving } from '../common/before-leaving';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { DataSource } from 'typeorm';
import { UnsentMail } from '../orders/unsent-mail.entity';

/** `state` of an unsent mail that says a password was changed. */
export const PASSWORD_CHANGED = 'PASSWORD_CHANGED';

/**
 * Sends transactional email.
 *
 * MAIL_DRIVER=ses  → Amazon SES (default in production). The ECS task role
 *                    needs ses:SendEmail on the pin-gig.com identity.
 * MAIL_DRIVER=log  → only logs the message (default everywhere else), so
 *                    local runs and CI never send real mail.
 */
@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private readonly driver: 'ses' | 'log';
  private readonly from: string;
  private readonly ses?: SESv2Client;
  /** Mails that an outage kept back while the database could not take them either. */
  private unsaved: Array<Omit<UnsentMail, 'id'>> = [];

  constructor(
    config: ConfigService,
    private dataSource: DataSource,
  ) {
    const isProd = config.get<string>('NODE_ENV') === 'production';
    this.driver = (config.get<string>('MAIL_DRIVER') ?? (isProd ? 'ses' : 'log')) as 'ses' | 'log';
    this.from = config.get<string>('MAIL_FROM') ?? 'PinGig <no-reply@pin-gig.com>';
    if (this.driver === 'ses') {
      this.ses = new SESv2Client({ region: config.get<string>('AWS_REGION') ?? 'us-east-1' });
    }
  }

  get isLogDriver(): boolean {
    return this.driver === 'log';
  }

  /** For whoever did not do it themselves. Nothing waits for it; if mail is down, the sweep tries again. */
  passwordChanged(user: { id: string; name: string; email: string | null; emailVerified: boolean }): void {
    if (!user.email) return;
    const since = new Date();
    const told = this.sendPasswordChanged(user, 'The password of your PinGig account was just changed').catch(async (error) => {
      this.logger.error(`Could not mail user ${user.id} about their new password: ${error.message}`);
      const message = `The password of your PinGig account was changed on ${since.toUTCString()}`;
      await this.keepForLater({ userId: user.id, orderId: null, state: PASSWORD_CHANGED, message, since });
    });
    void beforeLeaving(told.catch(() => undefined));
  }

  async sendPasswordChanged(user: { name: string; email: string; emailVerified: boolean }, what: string): Promise<void> {
    await this.send(
      user.email,
      'Your PinGig password was changed',
      // Whoever signed up with a stranger's address must not choose what the stranger reads
      `Hi${user.emailVerified ? ` ${user.name}` : ''},\n\n${what}, and every other phone was logged out.\n\n` +
        `If this wasn't you, tap "Forgot password?" in the app right away to set a new one, and write to team@pin-gig.com.`,
    );
  }

  /** For the sweep of OrdersService, which sends it once mail is back. */
  async keepForLater(mail: Omit<UnsentMail, 'id'>): Promise<void> {
    try {
      await this.dataSource.getRepository(UnsentMail).insert(mail);
    } catch (error) {
      this.logger.error(`Could not save a mail for user ${mail.userId}: ${error.message}`);
      this.unsaved.push(mail);
    }
  }

  async saveKept(): Promise<void> {
    for (const mail of this.unsaved.splice(0)) await this.keepForLater(mail);
  }

  /** The production server has no SUPPORT_EMAIL. */
  toTeam(subject: string, text: string): Promise<void> {
    return this.send(process.env.SUPPORT_EMAIL ?? 'team@pin-gig.com', `[PinGig] ${subject}`, text);
  }

  async send(to: string, subject: string, text: string): Promise<void> {
    if (this.driver === 'log') {
      this.logger.log(`[MAIL:log] to=${to} subject="${subject}"\n${text}`);
      return;
    }
    await this.ses!.send(
      new SendEmailCommand({
        FromEmailAddress: this.from,
        Destination: { ToAddresses: [to] },
        Content: {
          Simple: {
            Subject: { Data: subject, Charset: 'UTF-8' },
            Body: { Text: { Data: text, Charset: 'UTF-8' } },
          },
        },
      }),
      // Some callers hold a gig locked meanwhile
      { abortSignal: AbortSignal.timeout(20_000) },
    );
  }
}
