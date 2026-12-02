// REQ-UI-021 (ADR-078) — standard reports and scheduled exports.
import { Module } from '@nestjs/common';
import { DcimModule } from '../dcim/dcim.module.js';
import { MetricsModule } from '../metrics/metrics.module.js';
import { ReportsController } from './reports.controller.js';
import { ReportsResolver } from './reports.resolver.js';
import { ReportsService } from './reports.service.js';

@Module({
  imports: [DcimModule, MetricsModule],
  controllers: [ReportsController],
  providers: [ReportsService, ReportsResolver],
  exports: [ReportsService],
})
export class ReportsModule {}
