// REQ-INT-013 (ADR-081) — the provider's data sources: openmap_ci (one CI by id or by its short code), openmap_cis
// (CIs matching a filter, for wiring resources to discovered infrastructure) and openmap_doql (a DOQL query's rows,
// REQ-UI-022). Analysts and above.
package provider

import (
	"context"
	"encoding/json"

	"github.com/hashicorp/terraform-plugin-framework-validators/datasourcevalidator"
	"github.com/hashicorp/terraform-plugin-framework/attr"
	"github.com/hashicorp/terraform-plugin-framework/datasource"
	"github.com/hashicorp/terraform-plugin-framework/datasource/schema"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

// ciPage bounds how many CIs openmap_cis returns when `limit` is not set, and how many a code lookup scans.
const ciPage = 100

type ciAPI struct {
	ID          string   `json:"id"`
	Code        string   `json:"code"`
	Name        string   `json:"name"`
	DisplayName string   `json:"displayName"`
	Type        string   `json:"type"`
	Layer       string   `json:"layer"`
	Lifecycle   string   `json:"lifecycle"`
	Tags        []string `json:"tags"`
}

const ciFields = "id code name displayName type layer lifecycle tags"

var ciAttrTypes = map[string]attr.Type{
	"id": types.StringType, "code": types.StringType, "name": types.StringType, "display_name": types.StringType,
	"type": types.StringType, "layer": types.StringType, "lifecycle_state": types.StringType, "tags": types.ListType{ElemType: types.StringType},
}

func ciObject(c ciAPI) types.Object {
	return types.ObjectValueMust(ciAttrTypes, map[string]attr.Value{
		"id": types.StringValue(c.ID), "code": types.StringValue(c.Code), "name": types.StringValue(c.Name), "display_name": types.StringValue(c.DisplayName),
		"type": types.StringValue(c.Type), "layer": types.StringValue(c.Layer), "lifecycle_state": types.StringValue(c.Lifecycle), "tags": stringList(c.Tags),
	})
}

// openmap_ci --------------------------------------------------------------------------------------------------------

type ciDataSource struct{ dataBase }

type ciDataModel struct {
	ID          types.String `tfsdk:"id"`
	Code        types.String `tfsdk:"code"`
	Name        types.String `tfsdk:"name"`
	DisplayName types.String `tfsdk:"display_name"`
	Type        types.String `tfsdk:"type"`
	Layer       types.String `tfsdk:"layer"`
	Lifecycle   types.String `tfsdk:"lifecycle_state"`
	Tags        types.List   `tfsdk:"tags"`
}

func newCiDataSource() datasource.DataSource { return &ciDataSource{} }

func (d *ciDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_ci"
}

func (d *ciDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "One CI, by its id or by its short code.",
		Attributes: map[string]schema.Attribute{
			"id":              schema.StringAttribute{Optional: true, Computed: true},
			"code":            schema.StringAttribute{Optional: true, Computed: true, Description: "The CI's short code (as printed on cards and spoken in incidents)."},
			"name":            schema.StringAttribute{Computed: true},
			"display_name":    schema.StringAttribute{Computed: true},
			"type":            schema.StringAttribute{Computed: true},
			"layer":           schema.StringAttribute{Computed: true},
			"lifecycle_state": schema.StringAttribute{Computed: true},
			"tags":            schema.ListAttribute{Computed: true, ElementType: types.StringType},
		},
	}
}

func (d *ciDataSource) ConfigValidators(_ context.Context) []datasource.ConfigValidator {
	return []datasource.ConfigValidator{datasourcevalidator.ExactlyOneOf(path.MatchRoot("id"), path.MatchRoot("code"))}
}

func (d *ciDataSource) Read(ctx context.Context, req datasource.ReadRequest, resp *datasource.ReadResponse) {
	var cfg ciDataModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &cfg)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var found *ciAPI
	if !cfg.ID.IsNull() {
		var out struct {
			Ci *ciAPI `json:"ci"`
		}
		if err := d.api.Do(ctx, "query($id: UUID!) { ci(id: $id) { "+ciFields+" } }", map[string]any{"id": cfg.ID.ValueString()}, &out); err != nil {
			apiError(&resp.Diagnostics, "reading the CI", err)
			return
		}
		found = out.Ci
	} else {
		cis, err := listCis(ctx, &d.base, map[string]any{"text": cfg.Code.ValueString()}, ciPage)
		if err != nil {
			apiError(&resp.Diagnostics, "looking up the CI by code", err)
			return
		}
		for i := range cis {
			if cis[i].Code == cfg.Code.ValueString() {
				found = &cis[i]
				break
			}
		}
	}
	if found == nil {
		resp.Diagnostics.AddError("OpenMap: CI not found", "no current CI has that id or code")
		return
	}
	state := ciDataModel{
		ID: types.StringValue(found.ID), Code: types.StringValue(found.Code), Name: types.StringValue(found.Name), DisplayName: types.StringValue(found.DisplayName),
		Type: types.StringValue(found.Type), Layer: types.StringValue(found.Layer), Lifecycle: types.StringValue(found.Lifecycle), Tags: stringList(found.Tags),
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, state)...)
}

func listCis(ctx context.Context, b *base, filter map[string]any, limit int64) ([]ciAPI, error) {
	var out struct {
		Cis struct {
			Edges []struct {
				Node ciAPI `json:"node"`
			} `json:"edges"`
		} `json:"cis"`
	}
	err := b.api.Do(ctx, "query($f: CiFilter, $n: Int) { cis(filter: $f, first: $n) { edges { node { "+ciFields+" } } } }", map[string]any{"f": filter, "n": limit}, &out)
	cis := make([]ciAPI, 0, len(out.Cis.Edges))
	for _, e := range out.Cis.Edges {
		cis = append(cis, e.Node)
	}
	return cis, err
}

// openmap_cis -------------------------------------------------------------------------------------------------------

type cisDataSource struct{ dataBase }

type cisDataModel struct {
	Types  types.List   `tfsdk:"types"`
	Layers types.List   `tfsdk:"layers"`
	Tags   types.List   `tfsdk:"tags"`
	Text   types.String `tfsdk:"text"`
	SiteID types.String `tfsdk:"site_id"`
	Limit  types.Int64  `tfsdk:"limit"`
	Cis    types.List   `tfsdk:"cis"`
}

func newCisDataSource() datasource.DataSource { return &cisDataSource{} }

func (d *cisDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_cis"
}

func (d *cisDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Current CIs matching a filter.",
		Attributes: map[string]schema.Attribute{
			"types":   schema.ListAttribute{Optional: true, ElementType: types.StringType, Description: "CI types, such as host or business_service."},
			"layers":  schema.ListAttribute{Optional: true, ElementType: types.StringType},
			"tags":    schema.ListAttribute{Optional: true, ElementType: types.StringType},
			"text":    schema.StringAttribute{Optional: true, Description: "Matches names, codes and identities."},
			"site_id": schema.StringAttribute{Optional: true},
			"limit":   schema.Int64Attribute{Optional: true, Description: "At most this many CIs (default 100)."},
			"cis": schema.ListNestedAttribute{
				Computed: true,
				NestedObject: schema.NestedAttributeObject{Attributes: map[string]schema.Attribute{
					"id": schema.StringAttribute{Computed: true}, "code": schema.StringAttribute{Computed: true}, "name": schema.StringAttribute{Computed: true},
					"display_name": schema.StringAttribute{Computed: true}, "type": schema.StringAttribute{Computed: true}, "layer": schema.StringAttribute{Computed: true},
					"lifecycle_state": schema.StringAttribute{Computed: true}, "tags": schema.ListAttribute{Computed: true, ElementType: types.StringType},
				}},
			},
		},
	}
}

func (d *cisDataSource) Read(ctx context.Context, req datasource.ReadRequest, resp *datasource.ReadResponse) {
	var cfg cisDataModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &cfg)...)
	if resp.Diagnostics.HasError() {
		return
	}
	filter := map[string]any{}
	if v := stringsOfList(ctx, cfg.Types); len(v) > 0 {
		filter["types"] = v
	}
	if v := stringsOfList(ctx, cfg.Layers); len(v) > 0 {
		filter["layers"] = v
	}
	if v := stringsOfList(ctx, cfg.Tags); len(v) > 0 {
		filter["tags"] = v
	}
	if !cfg.Text.IsNull() {
		filter["text"] = cfg.Text.ValueString()
	}
	if !cfg.SiteID.IsNull() {
		filter["siteId"] = cfg.SiteID.ValueString()
	}
	limit := int64(ciPage)
	if !cfg.Limit.IsNull() {
		limit = cfg.Limit.ValueInt64()
	}
	cis, err := listCis(ctx, &d.base, filter, limit)
	if err != nil {
		apiError(&resp.Diagnostics, "listing CIs", err)
		return
	}
	objects := make([]attr.Value, 0, len(cis))
	for _, c := range cis {
		objects = append(objects, ciObject(c))
	}
	cfg.Cis = types.ListValueMust(types.ObjectType{AttrTypes: ciAttrTypes}, objects)
	resp.Diagnostics.Append(resp.State.Set(ctx, cfg)...)
}

// openmap_doql ------------------------------------------------------------------------------------------------------

type doqlDataSource struct{ dataBase }

type doqlDataModel struct {
	SQL       types.String `tfsdk:"sql"`
	Columns   types.List   `tfsdk:"columns"`
	Rows      types.List   `tfsdk:"rows"`
	RowCount  types.Int64  `tfsdk:"row_count"`
	Truncated types.Bool   `tfsdk:"truncated"`
}

func newDoqlDataSource() datasource.DataSource { return &doqlDataSource{} }

func (d *doqlDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_doql"
}

func (d *doqlDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Runs a DOQL query (read-only SQL over the tenant's views) and returns its rows.",
		Attributes: map[string]schema.Attribute{
			"sql":       schema.StringAttribute{Required: true},
			"columns":   schema.ListAttribute{Computed: true, ElementType: types.StringType, Description: "Column names, in order."},
			"rows":      schema.ListAttribute{Computed: true, ElementType: types.StringType, Description: "Each row as a JSON array (jsondecode it)."},
			"row_count": schema.Int64Attribute{Computed: true},
			"truncated": schema.BoolAttribute{Computed: true, Description: "True when more rows matched than DOQL returns."},
		},
	}
}

func (d *doqlDataSource) Read(ctx context.Context, req datasource.ReadRequest, resp *datasource.ReadResponse) {
	var cfg doqlDataModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &cfg)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var out struct {
		R struct {
			Columns []struct {
				Name string `json:"name"`
			} `json:"columns"`
			Rows      []json.RawMessage `json:"rows"`
			RowCount  int64             `json:"rowCount"`
			Truncated bool              `json:"truncated"`
		} `json:"runDoql"`
	}
	if err := d.api.Do(ctx, "query($sql: String!) { runDoql(sql: $sql) { columns { name } rows rowCount truncated } }", map[string]any{"sql": cfg.SQL.ValueString()}, &out); err != nil {
		apiError(&resp.Diagnostics, "running the DOQL query", err)
		return
	}
	names := make([]string, 0, len(out.R.Columns))
	for _, c := range out.R.Columns {
		names = append(names, c.Name)
	}
	rows := make([]string, 0, len(out.R.Rows))
	for _, r := range out.R.Rows {
		rows = append(rows, string(r))
	}
	cfg.Columns = stringList(names)
	cfg.Rows = stringList(rows)
	cfg.RowCount = types.Int64Value(out.R.RowCount)
	cfg.Truncated = types.BoolValue(out.R.Truncated)
	resp.Diagnostics.Append(resp.State.Set(ctx, cfg)...)
}
