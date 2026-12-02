// T-679 REQ-INT-013 (ADR-081) — the provider against the real stack through OpenTofu (TF_ACC=1; TF_ACC_TERRAFORM_PATH
// names the tofu binary; OPENMAP_* name the API, Keycloak and the tenant's administrator automation client):
//   - two sites and a link between them, a custom field, an SLA held by a business service, a relationship between two
//     hosts, a host's annotations (its own tags, then one more, then its own again; a custom field value), a saved DOQL
//     query and a report schedule are created, read back, changed in place, imported and destroyed;
//   - the data sources find CIs by filter and by code and run a DOQL query;
//   - with the operator automation client, managing a site is refused (administrators only).
package provider

import (
	"fmt"
	"os"
	"regexp"
	"testing"

	"github.com/hashicorp/terraform-plugin-framework/providerserver"
	"github.com/hashicorp/terraform-plugin-go/tfprotov6"
	"github.com/hashicorp/terraform-plugin-testing/helper/resource"
)

var factories = map[string]func() (tfprotov6.ProviderServer, error){
	"openmap": providerserver.NewProtocol6WithError(New("test")()),
}

const lookups = `
data "openmap_cis" "hosts" {
  types = ["host"]
  limit = 2
}
data "openmap_cis" "services" {
  types = ["business_service"]
  limit = 1
}
data "openmap_ci" "first_host" {
  code = data.openmap_cis.hosts.cis[0].code
}
data "openmap_doql" "count" {
  sql = "SELECT count() AS n FROM cis"
}
`

func config(suffix, extraTag, slaTarget, description string) string {
	tags := "data.openmap_ci.first_host.tags"
	if extraTag != "" {
		tags = "concat(data.openmap_ci.first_host.tags, [\"" + extraTag + "\"])"
	}
	return lookups + fmt.Sprintf(`
resource "openmap_site" "a" {
  code         = "TFA%[1]s"
  name         = "Terraform acceptance A"
  kind         = "office"
  country_code = "SA"
  city         = "Riyadh"
}
resource "openmap_site" "b" {
  code         = "TFB%[1]s"
  name         = "Terraform acceptance B"
  kind         = "branch"
  city         = "Dammam"
  country_code = "SA"
}
resource "openmap_site_link" "ab" {
  from_site_id   = openmap_site.a.id
  to_site_id     = openmap_site.b.id
  kind           = "vpn"
  bandwidth_mbps = 100
  role           = "primary"
}
resource "openmap_custom_field" "owner" {
  key        = "tf_acc_owner_%[1]s"
  label_en   = "Owner team"
  label_ar   = "الفريق المالك"
  type       = "text"
  applies_to = ["host"]
}
resource "openmap_sla" "gold" {
  name                        = "TF acceptance %[1]s"
  description                 = "%[4]s"
  availability_target_percent = %[3]s
  window                      = "calendar_month"
}
resource "openmap_sla_assignment" "svc" {
  service_id = data.openmap_cis.services.cis[0].id
  sla_id     = openmap_sla.gold.id
}
resource "openmap_relationship" "dep" {
  type       = "depends_on"
  from_ci_id = data.openmap_cis.hosts.cis[0].id
  to_ci_id   = data.openmap_cis.hosts.cis[1].id
  attributes = jsonencode({ declaredBy = "terraform" })
}
resource "openmap_ci_annotations" "host" {
  ci_id         = data.openmap_ci.first_host.id
  tags          = %[2]s
  custom_fields = jsonencode({ (openmap_custom_field.owner.key) = "platform" })
}
resource "openmap_doql_query" "layers" {
  name = "TF acceptance %[1]s"
  sql  = "SELECT layer, count() AS n FROM cis GROUP BY layer"
}
resource "openmap_report_schedule" "weekly" {
  report_id   = "stale_cis"
  days        = 7
  cadence     = "weekly"
  hour_utc    = 5
  day_of_week = 1
}
`, suffix, tags, slaTarget, description)
}

func preCheck(t *testing.T) {
	for _, v := range []string{"OPENMAP_ENDPOINT", "OPENMAP_TOKEN_URL", "OPENMAP_CLIENT_ID", "OPENMAP_CLIENT_SECRET", "OPENMAP_OPERATOR_CLIENT_ID", "OPENMAP_OPERATOR_CLIENT_SECRET"} {
		if os.Getenv(v) == "" {
			t.Fatalf("%s must be set for acceptance tests", v)
		}
	}
}

func TestAccConfigurationAsCode(t *testing.T) {
	suffix := fmt.Sprintf("%d", os.Getpid())
	resource.Test(t, resource.TestCase{
		PreCheck:                 func() { preCheck(t) },
		ProtoV6ProviderFactories: factories,
		Steps: []resource.TestStep{
			{
				Config: config(suffix, "", "99.9", "first"),
				Check: resource.ComposeAggregateTestCheckFunc(
					resource.TestCheckResourceAttrSet("openmap_site.a", "ci_id"),
					resource.TestCheckResourceAttr("openmap_site.a", "location_count", "1"),
					resource.TestCheckResourceAttrPair("openmap_site_link.ab", "from_site_id", "openmap_site.a", "id"),
					resource.TestCheckResourceAttr("openmap_custom_field.owner", "sensitive", "false"),
					resource.TestCheckResourceAttrPair("openmap_sla_assignment.svc", "id", "data.openmap_cis.services", "cis.0.id"),
					resource.TestCheckResourceAttr("openmap_relationship.dep", "attributes", `{"declaredBy":"terraform"}`),
					resource.TestCheckResourceAttrSet("openmap_report_schedule.weekly", "next_run_at"),
					resource.TestCheckResourceAttr("openmap_report_schedule.weekly", "format", "csv"),
					resource.TestCheckResourceAttr("data.openmap_doql.count", "row_count", "1"),
					resource.TestCheckResourceAttr("data.openmap_doql.count", "columns.0", "n"),
					resource.TestCheckResourceAttrPair("data.openmap_ci.first_host", "id", "data.openmap_cis.hosts", "cis.0.id"),
				),
			},
			{
				// In place: the SLA's target and description, one more tag on the host.
				Config: config(suffix, "tf-acc", "99.95", "second"),
				Check: resource.ComposeAggregateTestCheckFunc(
					resource.TestCheckResourceAttr("openmap_sla.gold", "availability_target_percent", "99.95"),
					resource.TestCheckResourceAttr("openmap_sla.gold", "description", "second"),
					resource.TestCheckTypeSetElemAttr("openmap_ci_annotations.host", "tags.*", "tf-acc"),
				),
			},
			{ResourceName: "openmap_sla.gold", ImportState: true, ImportStateVerify: true},
			{ResourceName: "openmap_doql_query.layers", ImportState: true, ImportStateVerify: true},
			{ResourceName: "openmap_site.a", ImportState: true, ImportStateVerify: true},
			{
				// The host's own tags again, so the run leaves the estate as it found it.
				Config: config(suffix, "", "99.95", "second"),
				Check:  resource.ComposeAggregateTestCheckFunc(resource.TestCheckResourceAttrPair("openmap_ci_annotations.host", "tags.#", "data.openmap_ci.first_host", "tags.#")),
			},
		},
	})
}

func TestAccOperatorCannotManageSites(t *testing.T) {
	if os.Getenv("TF_ACC") == "" {
		t.Skip("acceptance tests run with TF_ACC=1")
	}
	preCheck(t)
	t.Setenv("OPENMAP_CLIENT_ID", os.Getenv("OPENMAP_OPERATOR_CLIENT_ID"))
	t.Setenv("OPENMAP_CLIENT_SECRET", os.Getenv("OPENMAP_OPERATOR_CLIENT_SECRET"))
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		Steps: []resource.TestStep{{
			Config: `
resource "openmap_site" "x" {
  code         = "TFOP"
  name         = "x"
  kind         = "office"
  city         = "Riyadh"
  country_code = "SA"
}
`,
			ExpectError: regexp.MustCompile(`(?i)forbidden|role|not allowed|permission`),
		}},
	})
}
