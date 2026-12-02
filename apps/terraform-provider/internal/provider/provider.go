// Package provider is the OpenMap provider for OpenTofu and Terraform (REQ-INT-013, ADR-081): the CMDB's configuration
// as code (sites, site links, custom fields, SLAs and their services, relationships, CI annotations, saved DOQL
// queries, report schedules) and lookups of CIs and DOQL results, all through the API's GraphQL contract.
package provider

import (
	"context"
	"os"
	"time"

	"github.com/hashicorp/terraform-plugin-framework/datasource"
	"github.com/hashicorp/terraform-plugin-framework/provider"
	"github.com/hashicorp/terraform-plugin-framework/provider/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/types"

	"github.com/openmap/openmap/apps/terraform-provider/internal/client"
)

// requestTimeout bounds one API call (a DOQL query may run for up to DOQL.maxExecutionSeconds on the server).
const requestTimeout = 60 * time.Second

// Environment variables the provider reads when an attribute is not set in its configuration.
const (
	envEndpoint     = "OPENMAP_ENDPOINT"
	envToken        = "OPENMAP_TOKEN"
	envTokenURL     = "OPENMAP_TOKEN_URL"
	envClientID     = "OPENMAP_CLIENT_ID"
	envClientSecret = "OPENMAP_CLIENT_SECRET"
	envCAFile       = "OPENMAP_CA_FILE"
)

type openmapProvider struct {
	version string
}

type providerModel struct {
	Endpoint     types.String `tfsdk:"endpoint"`
	Token        types.String `tfsdk:"token"`
	TokenURL     types.String `tfsdk:"token_url"`
	ClientID     types.String `tfsdk:"client_id"`
	ClientSecret types.String `tfsdk:"client_secret"`
	CAFile       types.String `tfsdk:"ca_file"`
}

// New returns the provider factory the plugin server and the acceptance tests use.
func New(version string) func() provider.Provider {
	return func() provider.Provider { return &openmapProvider{version: version} }
}

func (p *openmapProvider) Metadata(_ context.Context, _ provider.MetadataRequest, resp *provider.MetadataResponse) {
	resp.TypeName = "openmap"
	resp.Version = p.version
}

func (p *openmapProvider) Schema(_ context.Context, _ provider.SchemaRequest, resp *provider.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Manages OpenMap's CMDB configuration through the API's GraphQL contract.",
		Attributes: map[string]schema.Attribute{
			"endpoint":      schema.StringAttribute{Optional: true, Description: "Base URL of the OpenMap API. Default: the " + envEndpoint + " environment variable."},
			"token":         schema.StringAttribute{Optional: true, Sensitive: true, Description: "A bearer token for the API. Default: " + envToken + ". Leave unset to use the client-credentials grant."},
			"token_url":     schema.StringAttribute{Optional: true, Description: "Keycloak token endpoint of the OpenMap realm. Default: " + envTokenURL + "."},
			"client_id":     schema.StringAttribute{Optional: true, Description: "The tenant's automation client (client credentials). Default: " + envClientID + "."},
			"client_secret": schema.StringAttribute{Optional: true, Sensitive: true, Description: "The automation client's secret. Default: " + envClientSecret + "."},
			"ca_file":       schema.StringAttribute{Optional: true, Description: "PEM bundle the API's and Keycloak's certificates are verified against, beside the system roots. Default: " + envCAFile + "."},
		},
	}
}

func valueOr(v types.String, env string) string {
	if !v.IsNull() && !v.IsUnknown() && v.ValueString() != "" {
		return v.ValueString()
	}
	return os.Getenv(env)
}

func (p *openmapProvider) Configure(ctx context.Context, req provider.ConfigureRequest, resp *provider.ConfigureResponse) {
	var cfg providerModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &cfg)...)
	if resp.Diagnostics.HasError() {
		return
	}
	c, err := client.New(client.Config{
		Endpoint:     valueOr(cfg.Endpoint, envEndpoint),
		Token:        valueOr(cfg.Token, envToken),
		TokenURL:     valueOr(cfg.TokenURL, envTokenURL),
		ClientID:     valueOr(cfg.ClientID, envClientID),
		ClientSecret: valueOr(cfg.ClientSecret, envClientSecret),
		CAFile:       valueOr(cfg.CAFile, envCAFile),
		Timeout:      requestTimeout,
		UserAgent:    "terraform-provider-openmap/" + p.version,
	})
	if err != nil {
		resp.Diagnostics.AddError("OpenMap provider configuration", err.Error())
		return
	}
	resp.DataSourceData = c
	resp.ResourceData = c
}

func (p *openmapProvider) Resources(_ context.Context) []func() resource.Resource {
	return []func() resource.Resource{
		newSiteResource,
		newSiteLinkResource,
		newCustomFieldResource,
		newSlaResource,
		newSlaAssignmentResource,
		newRelationshipResource,
		newCiAnnotationsResource,
		newDoqlQueryResource,
		newReportScheduleResource,
	}
}

func (p *openmapProvider) DataSources(_ context.Context) []func() datasource.DataSource {
	return []func() datasource.DataSource{
		newCiDataSource,
		newCisDataSource,
		newDoqlDataSource,
	}
}
