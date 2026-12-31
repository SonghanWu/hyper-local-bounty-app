import { BadRequestException, ValidationError, ValidationPipe } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { RedisIoAdapter } from './redis/redis-io.adapter';
import { BusyFilter } from './common/busy.filter';
import { StripNulPipe } from './common/strip-nul.pipe';

/** One readable string: the app shows `message` in a native alert, which can't take an array. */
function validationMessage(errors: ValidationError[]): string {
  return errors
    .flatMap((e) => [
      ...Object.values(e.constraints ?? {}),
      ...(e.children?.length ? [validationMessage(e.children)] : []),
    ])
    .join('\n');
}

/** Everything a request passes through before a controller. Shared with the tests. */
export function configureApp(app: NestExpressApplication) {
  app.disable('x-powered-by');
  app.useWebSocketAdapter(new RedisIoAdapter(app));

  // Enable CORS for mobile app
  app.enableCors({
    origin: true,
    credentials: true,
  });

  app.useGlobalFilters(new BusyFilter(app.get(HttpAdapterHost).httpAdapter));

  // Enable validation pipes globally
  app.useGlobalPipes(
    new StripNulPipe(),
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
      exceptionFactory: (errors) => new BadRequestException(validationMessage(errors)),
    }),
  );
}
