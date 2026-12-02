// REQ-INT-013 (ADR-081) — openmap_ci_annotations: what people add to a discovered CI, as code: its tags (the full
// set), its lifecycle and its custom field values (REQ-CMDB-013, -015, -016). Tags a collector observes again are
// merged back by the CMDB on its next sweep and then show as a change here. Destroying the resource clears the custom
// field values it set; the tags and lifecycle stay as last applied. Operators and above.
package provider

import (
	"context"
	"encoding/json"
	"sort"

	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringdefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

type ciAnnotationsResource struct{ base }

type ciAnnotationsModel struct {
	ID           types.String `tfsdk:"id"`
	CiID         types.String `tfsdk:"ci_id"`
	Tags         types.Set    `tfsdk:"tags"`
	Lifecycle    types.String `tfsdk:"lifecycle_state"`
	CustomFields types.String `tfsdk:"custom_fields"`
}

type ciAnnotationsAPI struct {
	ID           string                     `json:"id"`
	Tags         []string                   `json:"tags"`
	Lifecycle    string                     `json:"lifecycle"`
	CustomFields map[string]json.RawMessage `json:"customFields"`
}

const ciAnnotationFields = "id tags lifecycle customFields"

func newCiAnnotationsResource() resource.Resource { return &ciAnnotationsResource{} }

func (r *ciAnnotationsResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_ci_annotations"
}

func (r *ciAnnotationsResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Tags, lifecycle and custom field values of a CI, as code.",
		Attributes: map[string]schema.Attribute{
			"id":              schema.StringAttribute{Computed: true, Description: "The CI's id.", PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
			"ci_id":           schema.StringAttribute{Required: true, PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()}},
			"tags":            schema.SetAttribute{Optional: true, Computed: true, ElementType: types.StringType, Description: "The CI's whole tag set; unset leaves the tags alone."},
			"lifecycle_state": schema.StringAttribute{Optional: true, Computed: true, Validators: []validator.String{stringvalidator.OneOf("discovered", "managed", "planned", "retired")}, Description: "Unset leaves the lifecycle alone."},
			"custom_fields":   schema.StringAttribute{Optional: true, Computed: true, Default: stringdefault.StaticString("{}"), Description: "A JSON object (jsonencode) of custom field values by field key; only these keys are managed."},
		},
	}
}

func (r *ciAnnotationsResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	importByID(ctx, req, resp)
}

func (r *ciAnnotationsResource) read(ctx context.Context, id string) (*ciAnnotationsAPI, error) {
	var out struct {
		Ci *ciAnnotationsAPI `json:"ci"`
	}
	err := r.api.Do(ctx, "query($id: UUID!) { ci(id: $id) { "+ciAnnotationFields+" } }", map[string]any{"id": id}, &out)
	return out.Ci, err
}

// managedFields keeps only the keys the configuration names, encoded the same way, so other values do not show.
func managedFields(configured string, current map[string]json.RawMessage) (string, error) {
	var want map[string]any
	if err := json.Unmarshal([]byte(configured), &want); err != nil {
		return "", err
	}
	got := map[string]any{}
	for k := range want {
		raw, ok := current[k]
		if !ok {
			got[k] = nil
			continue
		}
		var v any
		if err := json.Unmarshal(raw, &v); err != nil {
			return "", err
		}
		got[k] = v
	}
	out, err := json.Marshal(got)
	return string(out), err
}

func (r *ciAnnotationsResource) apply(ctx context.Context, plan *ciAnnotationsModel, previous *ciAnnotationsModel) error {
	ci := plan.CiID.ValueString()
	if !plan.Tags.IsNull() && !plan.Tags.IsUnknown() {
		tags := stringsOfSet(ctx, plan.Tags)
		sort.Strings(tags)
		if err := r.api.Do(ctx, "mutation($id: UUID!, $tags: [String!]!) { setCiTags(ciId: $id, tags: $tags) { id } }", map[string]any{"id": ci, "tags": tags}, nil); err != nil {
			return err
		}
	}
	if !plan.Lifecycle.IsNull() && !plan.Lifecycle.IsUnknown() {
		if err := r.api.Do(ctx, "mutation($id: UUID!, $l: Lifecycle!) { setCiLifecycle(ciId: $id, lifecycle: $l) { id } }", map[string]any{"id": ci, "l": plan.Lifecycle.ValueString()}, nil); err != nil {
			return err
		}
	}
	var values map[string]any
	if err := json.Unmarshal([]byte(plan.CustomFields.ValueString()), &values); err != nil {
		return err
	}
	if previous != nil {
		var old map[string]any
		if json.Unmarshal([]byte(previous.CustomFields.ValueString()), &old) == nil {
			for k := range old {
				if _, kept := values[k]; !kept {
					values[k] = nil
				}
			}
		}
	}
	if len(values) > 0 {
		if err := r.api.Do(ctx, "mutation($id: UUID!, $v: JSON!) { setCiCustomFields(ciId: $id, values: $v) { id } }", map[string]any{"id": ci, "v": values}, nil); err != nil {
			return err
		}
	}
	return nil
}

func stringsOfSet(ctx context.Context, s types.Set) []string {
	out := []string{}
	_ = s.ElementsAs(ctx, &out, false)
	return out
}

func (r *ciAnnotationsResource) refresh(ctx context.Context, m *ciAnnotationsModel) (bool, error) {
	ci, err := r.read(ctx, m.CiID.ValueString())
	if err != nil || ci == nil {
		return false, err
	}
	m.ID = types.StringValue(ci.ID)
	m.Tags = stringSet(ci.Tags)
	m.Lifecycle = types.StringValue(ci.Lifecycle)
	fields, err := managedFields(m.CustomFields.ValueString(), ci.CustomFields)
	if err != nil {
		return false, err
	}
	if p, perr := canonicalJSON([]byte(m.CustomFields.ValueString())); perr != nil || p != fields {
		m.CustomFields = types.StringValue(fields)
	}
	return true, nil
}

func (r *ciAnnotationsResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan ciAnnotationsModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if err := r.apply(ctx, &plan, nil); err != nil {
		apiError(&resp.Diagnostics, "annotating the CI", err)
		return
	}
	if _, err := r.refresh(ctx, &plan); err != nil {
		apiError(&resp.Diagnostics, "reading the CI", err)
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *ciAnnotationsResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state ciAnnotationsModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if state.CiID.IsNull() || state.CiID.ValueString() == "" {
		state.CiID = state.ID
	}
	found, err := r.refresh(ctx, &state)
	if err != nil {
		apiError(&resp.Diagnostics, "reading the CI", err)
		return
	}
	if !found {
		resp.State.RemoveResource(ctx)
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, state)...)
}

func (r *ciAnnotationsResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan, state ciAnnotationsModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if err := r.apply(ctx, &plan, &state); err != nil {
		apiError(&resp.Diagnostics, "annotating the CI", err)
		return
	}
	if _, err := r.refresh(ctx, &plan); err != nil {
		apiError(&resp.Diagnostics, "reading the CI", err)
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *ciAnnotationsResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state ciAnnotationsModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var values map[string]any
	if json.Unmarshal([]byte(state.CustomFields.ValueString()), &values) != nil || len(values) == 0 {
		return
	}
	for k := range values {
		values[k] = nil
	}
	err := r.api.Do(ctx, "mutation($id: UUID!, $v: JSON!) { setCiCustomFields(ciId: $id, values: $v) { id } }", map[string]any{"id": state.CiID.ValueString(), "v": values}, nil)
	if err != nil && !isGone(err) {
		apiError(&resp.Diagnostics, "clearing the CI's custom fields", err)
	}
}
