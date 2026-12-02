// REQ-INT-013 (ADR-081) — openmap_relationship: a relationship between two CIs declared as code (`runs_on`,
// `depends_on`, ...), recorded with user-label confidence like one drawn on the dependency map. Destroying it retires
// it (its history stays). Any change of its ends, type or attributes replaces it. Operators and above.
package provider

import (
	"context"
	"encoding/json"

	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringdefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

// relationshipsPage is how many relationships one read asks for while looking for this one.
const relationshipsPage = 200

type relationshipResource struct{ base }

type relationshipModel struct {
	ID         types.String `tfsdk:"id"`
	Type       types.String `tfsdk:"type"`
	FromCiID   types.String `tfsdk:"from_ci_id"`
	ToCiID     types.String `tfsdk:"to_ci_id"`
	Attributes types.String `tfsdk:"attributes"`
}

type relationshipAPI struct {
	ID         string              `json:"id"`
	Type       string              `json:"type"`
	From       struct{ ID string } `json:"from"`
	To         struct{ ID string } `json:"to"`
	Attributes json.RawMessage     `json:"attributes"`
	ValidTo    *string             `json:"validTo"`
}

func newRelationshipResource() resource.Resource { return &relationshipResource{} }

func (r *relationshipResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_relationship"
}

func (r *relationshipResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	replace := []planmodifier.String{stringplanmodifier.RequiresReplace()}
	resp.Schema = schema.Schema{
		Description: "A relationship between two CIs, declared as code. Destroying it retires it; its history stays.",
		Attributes: map[string]schema.Attribute{
			"id":         schema.StringAttribute{Computed: true, PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
			"type":       schema.StringAttribute{Required: true, PlanModifiers: replace, Description: "A relationship type of the CI contract, such as runs_on or depends_on."},
			"from_ci_id": schema.StringAttribute{Required: true, PlanModifiers: replace},
			"to_ci_id":   schema.StringAttribute{Required: true, PlanModifiers: replace},
			"attributes": schema.StringAttribute{Optional: true, Computed: true, Default: stringdefault.StaticString("{}"), PlanModifiers: replace, Description: "A JSON object (jsonencode) of the relationship's attributes."},
		},
	}
}

func (r *relationshipResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	resp.Diagnostics.AddError("openmap_relationship import", "import is not supported: a relationship is read through its CI; declare it and apply instead")
}

// canonicalJSON re-encodes a JSON object so key order and spacing do not show as a change.
func canonicalJSON(raw []byte) (string, error) {
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		return "", err
	}
	out, err := json.Marshal(v)
	return string(out), err
}

func (r *relationshipResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan relationshipModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var attrs map[string]any
	if err := json.Unmarshal([]byte(plan.Attributes.ValueString()), &attrs); err != nil {
		resp.Diagnostics.AddError("attributes", "must be a JSON object: "+err.Error())
		return
	}
	var out struct {
		R relationshipAPI `json:"createRelationship"`
	}
	err := r.api.Do(ctx, "mutation($t: String!, $f: UUID!, $to: UUID!, $a: JSON) { createRelationship(type: $t, fromCiId: $f, toCiId: $to, attributes: $a) { id type from { id } to { id } attributes validTo } }",
		map[string]any{"t": plan.Type.ValueString(), "f": plan.FromCiID.ValueString(), "to": plan.ToCiID.ValueString(), "a": attrs}, &out)
	if err != nil {
		apiError(&resp.Diagnostics, "creating the relationship", err)
		return
	}
	plan.ID = types.StringValue(out.R.ID)
	if s, err := canonicalJSON(out.R.Attributes); err == nil && s != "null" {
		if p, perr := canonicalJSON([]byte(plan.Attributes.ValueString())); perr == nil && p == s {
			// Keep the configuration's own spelling when it means the same object.
			resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
			return
		}
		plan.Attributes = types.StringValue(s)
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

// find pages through the from CI's relationships of this type for the one with this id.
func (r *relationshipResource) find(ctx context.Context, m relationshipModel) (*relationshipAPI, error) {
	var after any
	for {
		var out struct {
			Ci *struct {
				Relationships struct {
					Edges []struct {
						Node relationshipAPI `json:"node"`
					} `json:"edges"`
					PageInfo struct {
						EndCursor   *string `json:"endCursor"`
						HasNextPage bool    `json:"hasNextPage"`
					} `json:"pageInfo"`
				} `json:"relationships"`
			} `json:"ci"`
		}
		err := r.api.Do(ctx, "query($id: UUID!, $t: [String!], $n: Int, $after: String) { ci(id: $id) { relationships(direction: both, types: $t, first: $n, after: $after) { edges { node { id type from { id } to { id } attributes validTo } } pageInfo { endCursor hasNextPage } } } }",
			map[string]any{"id": m.FromCiID.ValueString(), "t": []string{m.Type.ValueString()}, "n": relationshipsPage, "after": after}, &out)
		if err != nil || out.Ci == nil {
			return nil, err
		}
		for _, e := range out.Ci.Relationships.Edges {
			if e.Node.ID == m.ID.ValueString() {
				node := e.Node
				return &node, nil
			}
		}
		if !out.Ci.Relationships.PageInfo.HasNextPage || out.Ci.Relationships.PageInfo.EndCursor == nil {
			return nil, nil
		}
		after = *out.Ci.Relationships.PageInfo.EndCursor
	}
}

func (r *relationshipResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state relationshipModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	found, err := r.find(ctx, state)
	if err != nil {
		apiError(&resp.Diagnostics, "reading the relationship", err)
		return
	}
	if found == nil || found.ValidTo != nil {
		resp.State.RemoveResource(ctx)
		return
	}
	state.Type = types.StringValue(found.Type)
	state.FromCiID = types.StringValue(found.From.ID)
	state.ToCiID = types.StringValue(found.To.ID)
	if s, err := canonicalJSON(found.Attributes); err == nil {
		if p, perr := canonicalJSON([]byte(state.Attributes.ValueString())); perr != nil || p != s {
			state.Attributes = types.StringValue(s)
		}
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, state)...)
}

func (r *relationshipResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	// Every attribute replaces the resource; Terraform never asks for an in-place update.
	var plan relationshipModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *relationshipResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state relationshipModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	err := r.api.Do(ctx, "mutation($id: UUID!) { retireRelationship(id: $id) { id } }", map[string]any{"id": state.ID.ValueString()}, nil)
	if err != nil && !isGone(err) {
		apiError(&resp.Diagnostics, "retiring the relationship", err)
	}
}
