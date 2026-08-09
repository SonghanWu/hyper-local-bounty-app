import { Controller, Get, Res, HttpStatus } from '@nestjs/common';
import { Response } from 'express';
import { AppService } from './app.service';

@Controller()
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Get()
  getHello(): object {
    return this.appService.getHello();
  }

  /**
   * Liveness. Touches nothing — used by the ALB target group.
   */
  @Get('health')
  getHealth(): object {
    return this.appService.getHealth();
  }

  /**
   * Readiness. Queries PostgreSQL and Redis and answers 503 when either is
   * unreachable, so monitoring can actually see a broken dependency.
   */
  @Get('health/deep')
  async getDeepHealth(@Res() res: Response): Promise<void> {
    const { healthy, body } = await this.appService.getDeepHealth();
    res
      .status(healthy ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE)
      .json(body);
  }
}
