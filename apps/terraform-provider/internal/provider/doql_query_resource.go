// REQ-INT-013 (ADR-081) — openmap_doql_query: a DOQL query saved by name for the tenant (REQ-UI-022, ADR-079), the
// one REST `POST /api/v1/doql` and the DOQL screen run by name. Operators and above.
package provider

import (
	"context"

	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringdefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

type doqlQueryResource struct{ base }

type doqlQueryModel struct {
	ID          types.String `tfsdk:"id"`
	Name        types.String `tfsdk:"name"`
	Description types.String `tfsdk:"description"`
	SQL         types.String `tfsdk:"sql"`
}

type doqlQueryAPI struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
	SQL         string `json:"sql"`
}

const doqlQueryFields = "id name description sql"

func newDoqlQueryResource() resource.Resource { return &doqlQueryResource{} }

func (r *doqlQueryResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_doql_query"
}

func (r *doqlQueryResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "A DOQL query saved by name for the tenant: read-only SQL over the tenant's ClickHouse views.",
		Attributes: map[string]schema.Attribute{
			"id":          schema.StringAttribute{Computed: true, PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
			"name":        schema.StringAttribute{Required: true, Description: "Unique within the tenant."},
			"description": schema.StringAttribute{Optional: true, Computed: true, Default: stringdefault.StaticString("")},
			"sql":         schema.StringAttribute{Required: true, Description: "One read-only statement over the DOQL views."},
		},
	}
}

func (r *doqlQueryResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	importByID(ctx, req, resp)
}

func (m *doqlQueryModel) fill(q doqlQueryAPI) {
	m.ID = types.StringValue(q.ID)
	m.Name = types.StringValue(q.Name)
	m.Description = types.StringValue(q.Description)
	m.SQL = types.StringValue(q.SQL)
}

func (r *doqlQueryResource) save(ctx context.Context, id any, m *doqlQueryModel) (doqlQueryAPI, error) {
	var out struct {
		Q doqlQueryAPI `json:"saveDoqlQuery"`
	}
	err := r.api.Do(ctx, "mutation($id: UUID, $input: DoqlQueryInput!) { saveDoqlQuery(id: $id, input: $input) { "+doqlQueryFields+" } }",
		map[string]any{"id": id, "input": map[string]any{"name": m.Name.ValueString(), "description": m.Description.ValueString(), "sql": m.SQL.ValueString()}}, &out)
	return out.Q, err
}

func (r *doqlQueryResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan doqlQueryModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	q, err := r.save(ctx, nil, &plan)
	if err != nil {
		apiError(&resp.Diagnostics, "saving the DOQL query", err)
		return
	}
	plan.fill(q)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *doqlQueryResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state doqlQueryModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var out struct {
		Queries []doqlQueryAPI `json:"doqlQueries"`
	}
	if err := r.api.Do(ctx, "{ doqlQueries { "+doqlQueryFields+" } }", nil, &out); err != nil {
		apiError(&resp.Diagnostics, "reading DOQL queries", err)
		return
	}
	for _, q := range out.Queries {
		if q.ID == state.ID.ValueString() {
			state.fill(q)
			resp.Diagnostics.Append(resp.State.Set(ctx, state)...)
			return
		}
	}
	resp.State.RemoveResource(ctx)
}

func (r *doqlQueryResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan, state doqlQueryModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	q, err := r.save(ctx, state.ID.ValueString(), &plan)
	if err != nil {
		apiError(&resp.Diagnostics, "saving the DOQL query", err)
		return
	}
	plan.fill(q)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *doqlQueryResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state doqlQueryModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	err := r.api.Do(ctx, "mutation($id: UUID!) { deleteDoqlQuery(id: $id) }", map[string]any{"id": state.ID.ValueString()}, nil)
	if err != nil && !isGone(err) {
		apiError(&resp.Diagnostics, "deleting the DOQL query", err)
	}
}
