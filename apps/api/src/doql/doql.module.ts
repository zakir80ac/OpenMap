// REQ-UI-022 (ADR-079) — DOQL: read-only SQL over the tenant's data, and saved queries.
import { Module } from '@nestjs/common';
import { MetricsModule } from '../metrics/metrics.module.js';
import { DoqlResolver } from './doql.resolver.js';
import { DoqlService } from './doql.service.js';

@Module({
  imports: [MetricsModule],
  providers: [DoqlService, DoqlResolver],
  exports: [DoqlService],
})
export class DoqlModule {}
