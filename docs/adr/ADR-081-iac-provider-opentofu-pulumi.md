# ADR-081 — Infrastructure as code: an OpenTofu/Terraform provider, used by Pulumi through its bridge

Status: Accepted · Date: 2026-12-02 · Tracker: REQ-INT-013

## Context

REQ-INT-013 asks for a Terraform provider and Pulumi support. CAPABILITY-MAP.md says "Terraform provider against
GraphQL". Platform teams want two things:
- to keep the CMDB's configuration in the same repositories as their infrastructure: sites and links, SLAs, custom
  fields, saved queries, scheduled exports;
- to declare what discovery cannot know, such as a dependency or an owner, next to the code that creates it.

Two constraints shape the design:
- **Licences.** Terraform is under the BSL; OpenTofu is its MPL-2.0 fork. The provider must work with both and the
  project must not depend on Terraform.
- **Sovereignty.** The provider talks only to the customer's OpenMap and Keycloak.

## Decision

- **One provider, in Go, on terraform-plugin-framework** (MPL-2.0, library). It lives in `apps/terraform-provider`, a
  module of the Go workspace. Its source address is `registry.opentofu.org/openmap/openmap`. It speaks plugin
  protocol 6, so OpenTofu and Terraform both load it.
- **Everything through the GraphQL contract.** The client (`internal/client`) posts one operation at a time. The
  provider adds no endpoint and needs no API change, apart from one fix to the CMDB text filter (below).
  - Reads that fail at the connection are retried once. Writes never are.
- **Resources:**
  - `openmap_site`, `openmap_site_link` and `openmap_custom_field` (administrator);
  - `openmap_sla`, `openmap_sla_assignment`, `openmap_relationship` and `openmap_ci_annotations` (operator);
  - `openmap_doql_query` and `openmap_report_schedule` (operator).
- **Data sources:** `openmap_ci` (by id or short code), `openmap_cis` (filter) and `openmap_doql` (rows).
- **Behaviour.**
  - Each resource reads back what the API stored.
  - Imports by OpenMap id, except relationships, which are read through their CI.
  - Destroy is the API's delete, retire or unassign. Annotations clear only the custom field values they set.
  - `lifecycle` is a reserved attribute name in Terraform and OpenTofu, so the CI lifecycle is `lifecycle_state`.
- **Authentication.**
  - A bearer token, or the OAuth 2.0 client-credentials grant against Keycloak.
  - The realm now has two automation clients per tenant, each service account carrying the tenant:
    - `openmap-automation`: operator, as before. Its service account gains the `tenant` attribute it lacked, without
      which the API refused its tokens.
    - `openmap-automation-admin`: administrator, for pipelines that manage sites, links and custom fields.
  - Secrets are read once from Keycloak and kept in OpenBao or the CI secret store, never in code.
- **Pulumi through its Terraform bridge.** `pulumi package add terraform-provider <source or ./path>` generates a typed
  SDK in any Pulumi language from this provider, so there is one implementation to maintain. Verified end to end
  (T-680).
- **CI** runs the provider's vet and unit tests. The acceptance tests (OpenTofu and Pulumi) need a running stack and
  the automation clients' secrets, and run against the dev stack: README, T-679, T-680.

## The CMDB text filter matches a short code

`openmap_ci` finds a CI by its short code, as people do. The CMDB text filter (`CiFilter.text`, REST `listCis?text=`)
matched name, display name and tags only. It now also matches the whole code, case-insensitively. The console's CMDB
search gains the same.

## Consequences

- **Publishing.** The provider is not yet published to a registry. Until it is, it is installed from a filesystem
  mirror, as the README shows. Publishing needs a signing key and the project's registry namespace, an operational step
  for Syed.
- **Air gap.**
  - The provider is air-gap ready: it only calls the configured API and Keycloak.
  - OpenTofu takes it from a filesystem mirror.
  - Pulumi's bridge plugin downloads on first use. An air-gapped site pre-installs it with `pulumi plugin install
    resource terraform-provider --file <archive>`.
- **Restricted fields.**
  - Sites are written whole, so console-only site settings (facility, cloud region) are cleared when Terraform
    manages the site. The provider leaves those attributes out on purpose, to keep the site record simple.
  - SLA response targets per severity are left out for the same reason; the platform defaults apply.
- **Discovery still wins.** A relationship declared as code is recorded with user-label confidence, like one drawn
  on the dependency map. Discovery evidence with higher confidence still wins where they disagree.

## Alternatives considered

- **A Pulumi-native provider in TypeScript.** It would be a second implementation of every resource. The bridge
  gives Pulumi users the same provider with typed SDKs.
- **Terraform only.** The BSL licence makes it unsuitable as a dependency. OpenTofu is the reference runtime for the
  tests; Terraform users load the same binary.
- **Generating resources from the GraphQL schema.** The mutations differ in shape (upsert with id, set and clear,
  retire), so the mapping needs judgement per resource. Hand-written resources stay small and readable.
