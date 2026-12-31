import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';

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

  constructor(config: ConfigService) {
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

  /** For whoever did not do it themselves. Nothing waits for it. */
  passwordChanged(user: { id: string; name: string; email: string | null }): void {
    if (!user.email) return;
    this.send(
      user.email,
      'Your PinGig password was changed',
      `Hi ${user.name},\n\nThe password of your PinGig account was just changed, and every other phone was logged out.\n\n` +
        `If this wasn't you, tap "Forgot password?" in the app right away to set a new one, and write to team@pin-gig.com.`,
    ).catch((error) => this.logger.error(`Could not mail user ${user.id} about their new password: ${error.message}`));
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
