// REQ-INT-013 (ADR-081) — the same provider from Pulumi (TypeScript): `pulumi package add terraform-provider
// ./terraform-provider-openmap` generates @pulumi/openmap; OPENMAP_* in the environment configure the provider, and
// the stack's configuration (Pulumi.dev.yaml) holds the targets and schedule.
import * as pulumi from '@pulumi/pulumi';
import * as openmap from '@pulumi/openmap';

const config = new pulumi.Config();

const gold = new openmap.Sla('gold', { name: 'Gold', availabilityTargetPercent: config.requireNumber('availabilityTargetPercent'), window: 'calendar_month' });

const query = new openmap.DoqlQuery('unmanaged-hosts', {
  name: 'Hosts still discovered only',
  sql: "SELECT name FROM cis WHERE type = 'host' AND lifecycle = 'discovered' ORDER BY name",
});

const schedule = new openmap.ReportSchedule('stale', {
  reportId: 'stale_cis',
  days: config.requireNumber('staleDays'),
  cadence: 'weekly',
  hourUtc: config.requireNumber('exportHourUtc'),
  dayOfWeek: config.requireNumber('exportWeekday'),
  format: 'xlsx',
});

export const slaId = gold.id;
export const queryId = query.id;
export const nextExport = schedule.nextRunAt;
