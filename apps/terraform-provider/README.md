# OpenMap provider for OpenTofu, Terraform and Pulumi

REQ-INT-013 · ADR-081. The provider manages OpenMap's CMDB configuration as code. Every call goes through the API's
GraphQL contract (`packages/contracts/graphql/schema.graphql`), as one tenant, with the roles of the token it uses.

| Kind        | Name                       | What it manages                                                         | Role     |
| ----------- | -------------------------- | ----------------------------------------------------------------------- | -------- |
| resource    | `openmap_site`             | A site (data centre, colocation, office, branch, cloud region, edge)     | admin    |
| resource    | `openmap_site_link`        | A link between two sites (kind, carrier, bandwidth, role, probe target)  | admin    |
| resource    | `openmap_custom_field`     | A custom field definition (labels in English and Arabic, type, options)  | admin    |
| resource    | `openmap_sla`              | An SLA: availability target, window, burn-rate alert                     | operator |
| resource    | `openmap_sla_assignment`   | Holds one business service to an SLA                                    | operator |
| resource    | `openmap_relationship`     | A relationship between two CIs (`depends_on`, `runs_on`, ...)            | operator |
| resource    | `openmap_ci_annotations`   | A CI's tags, lifecycle state and custom field values                     | operator |
| resource    | `openmap_doql_query`       | A saved DOQL query                                                       | operator |
| resource    | `openmap_report_schedule`  | A standard report exported on a schedule                                 | operator |
| data source | `openmap_ci`               | One CI by id or short code                                               | analyst  |
| data source | `openmap_cis`              | CIs by type, layer, tag, text or site                                    | analyst  |
| data source | `openmap_doql`             | A DOQL query's columns and rows                                          | analyst  |

## Authentication

Use one of these:

- **A bearer token** (`token`, or `OPENMAP_TOKEN`).
- **The OAuth 2.0 client-credentials grant**, with the tenant's automation client: `token_url`, `client_id` and
  `client_secret`, or `OPENMAP_TOKEN_URL`, `OPENMAP_CLIENT_ID` and `OPENMAP_CLIENT_SECRET`.

Each tenant has two automation clients in Keycloak. Each one's service account carries the tenant:

- `openmap-automation` has the operator role, for SLAs, relationships, annotations, saved queries and schedules.
- `openmap-automation-admin` has the administrator role. It is needed for sites, site links and custom fields.

Read a client's secret once from the Keycloak admin console and keep it in OpenBao or your CI secret store, never in
code. `endpoint` (`OPENMAP_ENDPOINT`) is the API's base URL. `ca_file` (`OPENMAP_CA_FILE`) adds a PEM bundle for an
internal CA.

```hcl
terraform {
  required_providers {
    openmap = { source = "registry.opentofu.org/openmap/openmap" }
  }
}

provider "openmap" {}  # everything from OPENMAP_* in the environment

data "openmap_ci" "ledger_db" {
  code = "DB-LEDGER-01"
}

data "openmap_cis" "payments" {
  types = ["business_service"]
  text  = "Payments"
}

resource "openmap_sla" "gold" {
  name                        = "Gold"
  availability_target_percent = 99.95
  window                      = "calendar_month"
}

resource "openmap_sla_assignment" "payments" {
  service_id = data.openmap_cis.payments.cis[0].id
  sla_id     = openmap_sla.gold.id
}

resource "openmap_relationship" "ledger" {
  type       = "depends_on"
  from_ci_id = data.openmap_cis.payments.cis[0].id
  to_ci_id   = data.openmap_ci.ledger_db.id
}

resource "openmap_ci_annotations" "ledger_db" {
  ci_id           = data.openmap_ci.ledger_db.id
  lifecycle_state = "managed"
  custom_fields   = jsonencode({ owner_team = "payments-platform" })
}
```

More in [examples/](examples/).

## Behaviour worth knowing

- **Sites are replaced whole.** Applying `openmap_site` replaces the site's record, so a facility or cloud region set
  in the console is cleared. A site can be removed only once it has no Discovery Node and no link.
- **Annotations only manage what you give them.** `openmap_ci_annotations` manages the whole tag set and the
  lifecycle state only when they are set, and only the custom field keys it names.
  - Destroying it clears those custom fields and leaves the tags and lifecycle as last applied.
  - Tags a collector observes again come back on its next sweep and show as a change.
- **Relationships are recorded like a user's label.** `openmap_relationship` is recorded with user-label confidence,
  like a relationship drawn on the dependency map. Destroying it retires it (time travel keeps its history). Any
  change replaces it. It cannot be imported; declare it and apply.
- **Reserved names.** `lifecycle` is a reserved name in OpenTofu and Terraform, so the attribute is
  `lifecycle_state`, and a site link's carrier is `provider_name`.
- **Codes.** `openmap_ci` finds a CI by its short code: the CMDB's text filter matches a whole code,
  case-insensitively.

## Building and installing locally

```sh
go build -o terraform-provider-openmap .
```

To use a local build, add a filesystem mirror to the CLI configuration (`~/.tofurc`, or `TF_CLI_CONFIG_FILE`). Put
the binary at `<mirror>/registry.opentofu.org/openmap/openmap/<version>/<os>_<arch>/terraform-provider-openmap_v<version>`:

```hcl
provider_installation {
  filesystem_mirror {
    path    = "/opt/openmap/tf-mirror"
    include = ["registry.opentofu.org/openmap/*"]
  }
  direct {
    exclude = ["registry.opentofu.org/openmap/*"]
  }
}
```

## Pulumi

Pulumi uses the provider through its Terraform bridge, which generates a typed SDK. Every Pulumi language works the
same way; TypeScript is shown here.

```sh
pulumi package add terraform-provider ./terraform-provider-openmap
```

On Windows the directory holding `terraform-provider-openmap.exe` must be on `PATH`. Once the provider is published,
use `pulumi package add terraform-provider openmap/openmap` instead.

```ts
import * as openmap from '@pulumi/openmap';

new openmap.DoqlQuery('layers', { name: 'CIs by layer', sql: 'SELECT layer, count() AS n FROM cis GROUP BY layer' });
new openmap.ReportSchedule('weekly', { reportId: 'stale_cis', days: 7, cadence: 'weekly', hourUtc: 5, dayOfWeek: 1 });
```

The same `OPENMAP_*` environment variables configure it.

## Tests

- `go test ./...` runs the client's unit tests.
- The acceptance tests run against a stack with OpenTofu:
  `TF_ACC=1 TF_ACC_TERRAFORM_PATH=<tofu> TF_ACC_PROVIDER_HOST=registry.opentofu.org TF_ACC_PROVIDER_NAMESPACE=openmap go test ./internal/provider/ -run TestAcc`.
  - They read `OPENMAP_*` for the administrator client, and `OPENMAP_OPERATOR_CLIENT_ID` and
    `OPENMAP_OPERATOR_CLIENT_SECRET` for the operator one.
  - They create and destroy everything they declare.
  - They give one host an extra tag and take it off again.
