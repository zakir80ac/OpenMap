# REQ-INT-013 (ADR-081) — an example: a branch office linked to the primary data centre, an SLA for a business
# service and the dependency it has on its database, a saved DOQL query and a weekly stale-CI export.
terraform {
  required_providers {
    openmap = { source = "registry.opentofu.org/openmap/openmap" }
  }
}

# OPENMAP_ENDPOINT, OPENMAP_TOKEN_URL, OPENMAP_CLIENT_ID and OPENMAP_CLIENT_SECRET (the tenant's administrator
# automation client, since sites need it) come from the environment.
provider "openmap" {}

variable "primary_site_id" {
  type        = string
  description = "The primary data centre's site id."
}

resource "openmap_site" "branch" {
  code         = "BR-JED-02"
  name         = "Jeddah branch 2"
  kind         = "branch"
  city         = "Jeddah"
  country_code = "SA"
}

resource "openmap_site_link" "branch_wan" {
  from_site_id   = openmap_site.branch.id
  to_site_id     = var.primary_site_id
  kind           = "sd_wan"
  provider_name  = "Carrier A"
  bandwidth_mbps = 200
  role           = "primary"
}

data "openmap_cis" "payments" {
  types = ["business_service"]
  text  = "Payments"
  limit = 1
}

data "openmap_ci" "ledger_db" {
  code = "DB-LEDGER-01"
}

resource "openmap_sla" "gold" {
  name                        = "Gold"
  description                 = "Customer-facing services"
  availability_target_percent = 99.95
  window                      = "calendar_month"
}

resource "openmap_sla_assignment" "payments" {
  service_id = data.openmap_cis.payments.cis[0].id
  sla_id     = openmap_sla.gold.id
}

resource "openmap_relationship" "payments_ledger" {
  type       = "depends_on"
  from_ci_id = data.openmap_cis.payments.cis[0].id
  to_ci_id   = data.openmap_ci.ledger_db.id
  attributes = jsonencode({ declaredBy = "terraform" })
}

resource "openmap_doql_query" "unmanaged_hosts" {
  name = "Hosts still discovered only"
  sql  = "SELECT name, source_collector_id FROM cis WHERE type = 'host' AND lifecycle = 'discovered' ORDER BY name"
}

resource "openmap_report_schedule" "stale" {
  report_id   = "stale_cis"
  days        = 14
  cadence     = "weekly"
  hour_utc    = 4
  day_of_week = 1
  format      = "xlsx"
}

data "openmap_doql" "layers" {
  sql = "SELECT layer, count() AS n FROM cis GROUP BY layer ORDER BY n DESC"
}

output "cis_by_layer" {
  value = [for row in data.openmap_doql.layers.rows : jsondecode(row)]
}
