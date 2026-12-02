-- REQ-DCIM-010 — power_by_rack_hourly gains its key: the outbox dispatcher now adds a power sample's rack CI id
-- (labels['rack_id']) when the collector's rack name matches exactly one current rack of the tenant (apps/reconciler
-- rack-labels.ts), and the materialised view rolls those samples up. Samples stored before carry only the name, so
-- they are rolled up once here by the same rule: a name shared by two current racks, or naming none, is skipped.
-- Only samples without a rack_id are read, so nothing the view already counted is counted twice.
INSERT INTO {database}.power_by_rack_hourly (tenant_id, hour, rack_ci_id, watts_avg, watts_max, samples)
SELECT
    m.tenant_id AS tenant_id,
    toStartOfHour(toDateTime(m.ts, 'UTC')) AS hour,
    r.ci_id AS rack_ci_id,
    avgState(m.value) AS watts_avg,
    maxState(m.value) AS watts_max,
    countState() AS samples
FROM {database}.metrics AS m
INNER JOIN
(
    SELECT tenant_id, name, any(ci_id) AS ci_id
    FROM {database}.ci_history FINAL
    WHERE type = 'rack' AND valid_to IS NULL
    GROUP BY tenant_id, name
    HAVING count() = 1
) AS r ON r.tenant_id = m.tenant_id AND r.name = m.labels['rack']
WHERE m.metric = 'dcim.power.watts' AND m.labels['rack'] != '' AND m.labels['rack_id'] = ''
GROUP BY tenant_id, hour, rack_ci_id;
