import { ArgumentsHost, Catch, Logger, ServiceUnavailableException } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';

/** Another request held the row for too long, or the database gave no answer in time (config/pg-client). */
const isBusy = (error: any) =>
  ['55P03', '57014'].includes(error?.code) ||
  ['Query read timeout', 'timeout exceeded when trying to connect'].includes(error?.message);

/** Nothing is wrong with the request, so the phone may send it again. */
@Catch()
export class BusyFilter extends BaseExceptionFilter {
  private readonly log = new Logger(BusyFilter.name);

  catch(error: any, host: ArgumentsHost) {
    if (!isBusy(error)) return super.catch(error, host);
    this.log.warn(`${host.switchToHttp().getRequest()?.path}: ${error.message}`);
    super.catch(new ServiceUnavailableException('PinGig is busy right now. Try again in a minute.'), host);
  }
}
