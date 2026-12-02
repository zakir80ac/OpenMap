// REQ-INT-013 (ADR-081) — openmap_site and openmap_site_link: the tenant's sites and the links between them
// (REQ-UI-024, REQ-BSM-007; ADR-017, ADR-025), as code. Each site and link is also a CI. A site can be removed only
// once it has no Discovery Node and no link. Applying a site replaces its whole record, so settings made only in the
// console (facility, cloud region) are cleared when a site is managed here. Administrators only.
package provider

import (
	"context"

	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/booldefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/int64default"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringdefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

type siteResource struct{ base }

type siteModel struct {
	ID            types.String  `tfsdk:"id"`
	Code          types.String  `tfsdk:"code"`
	Name          types.String  `tfsdk:"name"`
	Kind          types.String  `tfsdk:"kind"`
	Tier          types.Int64   `tfsdk:"tier"`
	Address       types.String  `tfsdk:"address"`
	City          types.String  `tfsdk:"city"`
	CountryCode   types.String  `tfsdk:"country_code"`
	Latitude      types.Float64 `tfsdk:"latitude"`
	Longitude     types.Float64 `tfsdk:"longitude"`
	LocationCount types.Int64   `tfsdk:"location_count"`
	DrRole        types.String  `tfsdk:"dr_role"`
	Criticality   types.Int64   `tfsdk:"criticality"`
	CiID          types.String  `tfsdk:"ci_id"`
}

type siteAPI struct {
	ID          string `json:"id"`
	Code        string `json:"code"`
	Name        string `json:"name"`
	Kind        string `json:"kind"`
	Tier        *int64 `json:"tier"`
	Address     string `json:"address"`
	City        string `json:"city"`
	CountryCode string `json:"countryCode"`
	Geo         *struct {
		Lat float64 `json:"lat"`
		Lon float64 `json:"lon"`
	} `json:"geo"`
	LocationCount int64  `json:"locationCount"`
	DrRole        string `json:"drRole"`
	Criticality   *int64 `json:"criticality"`
	Ci            *struct {
		ID string `json:"id"`
	} `json:"ci"`
}

const siteFields = "id code name kind tier address city countryCode geo { lat lon } locationCount drRole criticality ci { id }"

func newSiteResource() resource.Resource { return &siteResource{} }

func (r *siteResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_site"
}

func (r *siteResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "A site of the tenant (data centre, colocation, office, branch, cloud region, edge). Needs an administrator token.",
		Attributes: map[string]schema.Attribute{
			"id":             schema.StringAttribute{Computed: true, PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
			"code":           schema.StringAttribute{Required: true, Description: "Short site code, unique in the tenant."},
			"name":           schema.StringAttribute{Required: true},
			"kind":           schema.StringAttribute{Required: true, Validators: []validator.String{stringvalidator.OneOf("datacenter", "colocation", "office", "branch", "cloud_region", "edge")}},
			"tier":           schema.Int64Attribute{Optional: true, Description: "Uptime Institute tier (1-4), for data centres."},
			"address":        schema.StringAttribute{Optional: true, Computed: true, Default: stringdefault.StaticString("")},
			"city":           schema.StringAttribute{Required: true},
			"country_code":   schema.StringAttribute{Required: true, Description: "ISO 3166-1 alpha-2."},
			"latitude":       schema.Float64Attribute{Optional: true},
			"longitude":      schema.Float64Attribute{Optional: true},
			"location_count": schema.Int64Attribute{Optional: true, Computed: true, Default: int64default.StaticInt64(1), Description: "Buildings or halls at the site."},
			"dr_role":        schema.StringAttribute{Optional: true, Computed: true, Validators: []validator.String{stringvalidator.OneOf("primary", "dr", "none")}, Description: "The site's part in disaster recovery."},
			"criticality":    schema.Int64Attribute{Optional: true},
			"ci_id":          schema.StringAttribute{Computed: true, Description: "The site's CI.", PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
		},
	}
}

func (r *siteResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	importByID(ctx, req, resp)
}

func (m *siteModel) fill(s siteAPI) {
	m.ID = types.StringValue(s.ID)
	m.Code = types.StringValue(s.Code)
	m.Name = types.StringValue(s.Name)
	m.Kind = types.StringValue(s.Kind)
	m.Tier = intOrNull(s.Tier)
	m.Address = types.StringValue(s.Address)
	m.City = types.StringValue(s.City)
	m.CountryCode = types.StringValue(s.CountryCode)
	if s.Geo == nil {
		m.Latitude, m.Longitude = types.Float64Null(), types.Float64Null()
	} else {
		m.Latitude, m.Longitude = types.Float64Value(s.Geo.Lat), types.Float64Value(s.Geo.Lon)
	}
	m.LocationCount = types.Int64Value(s.LocationCount)
	m.DrRole = types.StringValue(s.DrRole)
	m.Criticality = intOrNull(s.Criticality)
	if s.Ci == nil {
		m.CiID = types.StringNull()
	} else {
		m.CiID = types.StringValue(s.Ci.ID)
	}
}

func (r *siteResource) save(ctx context.Context, id any, m *siteModel) (siteAPI, error) {
	var geo any
	if !m.Latitude.IsNull() && !m.Longitude.IsNull() && !m.Latitude.IsUnknown() && !m.Longitude.IsUnknown() {
		geo = map[string]any{"lat": m.Latitude.ValueFloat64(), "lon": m.Longitude.ValueFloat64()}
	}
	input := map[string]any{
		"code": m.Code.ValueString(), "name": m.Name.ValueString(), "kind": m.Kind.ValueString(), "tier": optInt(m.Tier), "address": m.Address.ValueString(),
		"city": m.City.ValueString(), "countryCode": m.CountryCode.ValueString(), "geo": geo, "locationCount": m.LocationCount.ValueInt64(),
		"drRole": optString(m.DrRole), "criticality": optInt(m.Criticality),
	}
	var out struct {
		S siteAPI `json:"upsertSite"`
	}
	err := r.api.Do(ctx, "mutation($id: UUID, $input: SiteInput!) { upsertSite(id: $id, input: $input) { "+siteFields+" } }", map[string]any{"id": id, "input": input}, &out)
	return out.S, err
}

// onboarding reads the tenant's sites and links.
func onboarding(ctx context.Context, b *base) ([]siteAPI, []siteLinkAPI, error) {
	var out struct {
		O struct {
			Sites []siteAPI     `json:"sites"`
			Links []siteLinkAPI `json:"links"`
		} `json:"onboarding"`
	}
	err := b.api.Do(ctx, "{ onboarding { sites { "+siteFields+" } links { "+siteLinkFields+" } } }", nil, &out)
	return out.O.Sites, out.O.Links, err
}

func (r *siteResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan siteModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	s, err := r.save(ctx, nil, &plan)
	if err != nil {
		apiError(&resp.Diagnostics, "saving the site", err)
		return
	}
	plan.fill(s)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *siteResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state siteModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	sites, _, err := onboarding(ctx, &r.base)
	if err != nil {
		apiError(&resp.Diagnostics, "reading sites", err)
		return
	}
	for _, s := range sites {
		if s.ID == state.ID.ValueString() {
			state.fill(s)
			resp.Diagnostics.Append(resp.State.Set(ctx, state)...)
			return
		}
	}
	resp.State.RemoveResource(ctx)
}

func (r *siteResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan, state siteModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	s, err := r.save(ctx, state.ID.ValueString(), &plan)
	if err != nil {
		apiError(&resp.Diagnostics, "saving the site", err)
		return
	}
	plan.fill(s)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *siteResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state siteModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	err := r.api.Do(ctx, "mutation($id: UUID!) { removeSite(id: $id) }", map[string]any{"id": state.ID.ValueString()}, nil)
	if err != nil && !isGone(err) {
		apiError(&resp.Diagnostics, "removing the site", err)
	}
}

// openmap_site_link ------------------------------------------------------------------------------------------------

type siteLinkResource struct{ base }

type siteLinkModel struct {
	ID            types.String  `tfsdk:"id"`
	FromSiteID    types.String  `tfsdk:"from_site_id"`
	ToSiteID      types.String  `tfsdk:"to_site_id"`
	Kind          types.String  `tfsdk:"kind"`
	Provider      types.String  `tfsdk:"provider_name"`
	CircuitID     types.String  `tfsdk:"circuit_id"`
	BandwidthMbps types.Int64   `tfsdk:"bandwidth_mbps"`
	DiversePaths  types.Int64   `tfsdk:"diverse_paths"`
	Role          types.String  `tfsdk:"role"`
	LatencyMs     types.Float64 `tfsdk:"latency_ms"`
	Replication   types.Bool    `tfsdk:"replication"`
	ProbeTarget   types.String  `tfsdk:"probe_target"`
	SlaLatencyMs  types.Int64   `tfsdk:"sla_latency_ms"`
	CiID          types.String  `tfsdk:"ci_id"`
}

type siteLinkAPI struct {
	ID            string              `json:"id"`
	FromSite      struct{ ID string } `json:"fromSite"`
	ToSite        struct{ ID string } `json:"toSite"`
	Kind          string              `json:"kind"`
	Provider      *string             `json:"provider"`
	CircuitID     *string             `json:"circuitId"`
	BandwidthMbps int64               `json:"bandwidthMbps"`
	DiversePaths  int64               `json:"diversePaths"`
	Role          string              `json:"role"`
	LatencyMs     *float64            `json:"latencyMs"`
	Replication   bool                `json:"replication"`
	ProbeTarget   *string             `json:"probeTarget"`
	SlaLatencyMs  *int64              `json:"slaLatencyMs"`
	Ci            *struct {
		ID string `json:"id"`
	} `json:"ci"`
}

const siteLinkFields = "id fromSite { id } toSite { id } kind provider circuitId bandwidthMbps diversePaths role latencyMs replication probeTarget slaLatencyMs ci { id }"

func newSiteLinkResource() resource.Resource { return &siteLinkResource{} }

func (r *siteLinkResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_site_link"
}

func (r *siteLinkResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "A link between two sites (MPLS, internet VPN, dark fibre, ...), probed by the Discovery Nodes. Needs an administrator token.",
		Attributes: map[string]schema.Attribute{
			"id":             schema.StringAttribute{Computed: true, PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
			"from_site_id":   schema.StringAttribute{Required: true},
			"to_site_id":     schema.StringAttribute{Required: true},
			"kind":           schema.StringAttribute{Required: true, Validators: []validator.String{stringvalidator.OneOf("dark_fibre", "dwdm", "mpls", "sd_wan", "dia", "expressroute", "direct_connect", "cloud_interconnect", "vpn", "point_to_point", "cellular")}},
			"provider_name":  schema.StringAttribute{Optional: true, Description: "The carrier."},
			"circuit_id":     schema.StringAttribute{Optional: true},
			"bandwidth_mbps": schema.Int64Attribute{Required: true},
			"diverse_paths":  schema.Int64Attribute{Optional: true, Computed: true, Default: int64default.StaticInt64(1)},
			"role":           schema.StringAttribute{Required: true, Validators: []validator.String{stringvalidator.OneOf("primary", "backup", "overlay")}},
			"latency_ms":     schema.Float64Attribute{Optional: true},
			"replication":    schema.BoolAttribute{Optional: true, Computed: true, Default: booldefault.StaticBool(false)},
			"probe_target":   schema.StringAttribute{Optional: true, Description: "Address the Discovery Nodes probe across the link."},
			"sla_latency_ms": schema.Int64Attribute{Optional: true},
			"ci_id":          schema.StringAttribute{Computed: true, PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
		},
	}
}

func (r *siteLinkResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	importByID(ctx, req, resp)
}

func (m *siteLinkModel) fill(l siteLinkAPI) {
	m.ID = types.StringValue(l.ID)
	m.FromSiteID = types.StringValue(l.FromSite.ID)
	m.ToSiteID = types.StringValue(l.ToSite.ID)
	m.Kind = types.StringValue(l.Kind)
	m.Provider = stringOrNull(l.Provider)
	m.CircuitID = stringOrNull(l.CircuitID)
	m.BandwidthMbps = types.Int64Value(l.BandwidthMbps)
	m.DiversePaths = types.Int64Value(l.DiversePaths)
	m.Role = types.StringValue(l.Role)
	m.LatencyMs = floatOrNull(l.LatencyMs)
	m.Replication = types.BoolValue(l.Replication)
	m.ProbeTarget = stringOrNull(l.ProbeTarget)
	m.SlaLatencyMs = intOrNull(l.SlaLatencyMs)
	if l.Ci == nil {
		m.CiID = types.StringNull()
	} else {
		m.CiID = types.StringValue(l.Ci.ID)
	}
}

func (r *siteLinkResource) save(ctx context.Context, id any, m *siteLinkModel) (siteLinkAPI, error) {
	input := map[string]any{
		"fromSiteId": m.FromSiteID.ValueString(), "toSiteId": m.ToSiteID.ValueString(), "kind": m.Kind.ValueString(), "provider": optString(m.Provider),
		"circuitId": optString(m.CircuitID), "bandwidthMbps": m.BandwidthMbps.ValueInt64(), "diversePaths": m.DiversePaths.ValueInt64(), "role": m.Role.ValueString(),
		"latencyMs": optFloat(m.LatencyMs), "replication": optBool(m.Replication), "probeTarget": optString(m.ProbeTarget), "slaLatencyMs": optInt(m.SlaLatencyMs),
	}
	var out struct {
		L siteLinkAPI `json:"upsertSiteLink"`
	}
	err := r.api.Do(ctx, "mutation($id: UUID, $input: SiteLinkInput!) { upsertSiteLink(id: $id, input: $input) { "+siteLinkFields+" } }", map[string]any{"id": id, "input": input}, &out)
	return out.L, err
}

func (r *siteLinkResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan siteLinkModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	l, err := r.save(ctx, nil, &plan)
	if err != nil {
		apiError(&resp.Diagnostics, "saving the site link", err)
		return
	}
	plan.fill(l)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *siteLinkResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state siteLinkModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	_, links, err := onboarding(ctx, &r.base)
	if err != nil {
		apiError(&resp.Diagnostics, "reading site links", err)
		return
	}
	for _, l := range links {
		if l.ID == state.ID.ValueString() {
			state.fill(l)
			resp.Diagnostics.Append(resp.State.Set(ctx, state)...)
			return
		}
	}
	resp.State.RemoveResource(ctx)
}

func (r *siteLinkResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan, state siteLinkModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	l, err := r.save(ctx, state.ID.ValueString(), &plan)
	if err != nil {
		apiError(&resp.Diagnostics, "saving the site link", err)
		return
	}
	plan.fill(l)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *siteLinkResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state siteLinkModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	err := r.api.Do(ctx, "mutation($id: UUID!) { removeSiteLink(id: $id) }", map[string]any{"id": state.ID.ValueString()}, nil)
	if err != nil && !isGone(err) {
		apiError(&resp.Diagnostics, "removing the site link", err)
	}
}
