// REQ-INT-013 (ADR-081) — openmap_custom_field: a custom field definition of the CMDB (REQ-CMDB-015, ADR-067), with
// its English and Arabic labels, type, options and the CI types it applies to. The key, type and sensitivity are fixed
// once created, so changing them replaces the field; deleting it clears its values from every CI. Administrators only.
package provider

import (
	"context"

	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/booldefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/boolplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringdefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

type customFieldResource struct{ base }

type customFieldModel struct {
	ID          types.String `tfsdk:"id"`
	Key         types.String `tfsdk:"key"`
	LabelEn     types.String `tfsdk:"label_en"`
	LabelAr     types.String `tfsdk:"label_ar"`
	Description types.String `tfsdk:"description"`
	Type        types.String `tfsdk:"type"`
	Options     types.List   `tfsdk:"options"`
	AppliesTo   types.Set    `tfsdk:"applies_to"`
	Required    types.Bool   `tfsdk:"required"`
	Sensitive   types.Bool   `tfsdk:"sensitive"`
}

type customFieldAPI struct {
	ID          string   `json:"id"`
	Key         string   `json:"key"`
	LabelEn     string   `json:"labelEn"`
	LabelAr     string   `json:"labelAr"`
	Description string   `json:"description"`
	Type        string   `json:"type"`
	Options     []string `json:"options"`
	AppliesTo   []string `json:"appliesTo"`
	Required    bool     `json:"required"`
	Sensitive   bool     `json:"sensitive"`
}

const customFieldFields = "id key labelEn labelAr description type options appliesTo required sensitive"

func newCustomFieldResource() resource.Resource { return &customFieldResource{} }

func (r *customFieldResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_custom_field"
}

func (r *customFieldResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	replace := []planmodifier.String{stringplanmodifier.RequiresReplace()}
	resp.Schema = schema.Schema{
		Description: "A custom field definition of the CMDB. Needs an administrator token.",
		Attributes: map[string]schema.Attribute{
			"id":          schema.StringAttribute{Computed: true, PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
			"key":         schema.StringAttribute{Required: true, PlanModifiers: replace, Description: "The field's key in CI custom field values; fixed once created."},
			"label_en":    schema.StringAttribute{Required: true},
			"label_ar":    schema.StringAttribute{Required: true},
			"description": schema.StringAttribute{Optional: true, Computed: true, Default: stringdefault.StaticString("")},
			"type":        schema.StringAttribute{Required: true, PlanModifiers: replace, Validators: []validator.String{stringvalidator.OneOf("text", "number", "date", "boolean", "select")}},
			"options":     schema.ListAttribute{Optional: true, Computed: true, ElementType: types.StringType, Description: "The choices of a select field."},
			"applies_to":  schema.SetAttribute{Optional: true, Computed: true, ElementType: types.StringType, Description: "CI types the field applies to; empty means every type."},
			"required":    schema.BoolAttribute{Optional: true, Computed: true, Default: booldefault.StaticBool(false)},
			"sensitive": schema.BoolAttribute{
				Optional: true, Computed: true, Default: booldefault.StaticBool(false), PlanModifiers: []planmodifier.Bool{boolplanmodifier.RequiresReplace()},
				Description: "Values are personal data, stored encrypted (text fields only); fixed once created.",
			},
		},
	}
}

func (r *customFieldResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	importByID(ctx, req, resp)
}

func (m *customFieldModel) fill(f customFieldAPI) {
	m.ID = types.StringValue(f.ID)
	m.Key = types.StringValue(f.Key)
	m.LabelEn = types.StringValue(f.LabelEn)
	m.LabelAr = types.StringValue(f.LabelAr)
	m.Description = types.StringValue(f.Description)
	m.Type = types.StringValue(f.Type)
	m.Options = stringList(f.Options)
	m.AppliesTo = stringSet(f.AppliesTo)
	m.Required = types.BoolValue(f.Required)
	m.Sensitive = types.BoolValue(f.Sensitive)
}

func (r *customFieldResource) save(ctx context.Context, id any, m *customFieldModel) (customFieldAPI, error) {
	input := map[string]any{
		"key": m.Key.ValueString(), "labelEn": m.LabelEn.ValueString(), "labelAr": m.LabelAr.ValueString(), "description": m.Description.ValueString(),
		"type": m.Type.ValueString(), "options": stringsOfList(ctx, m.Options), "appliesTo": stringsOfSet(ctx, m.AppliesTo),
		"required": m.Required.ValueBool(), "sensitive": m.Sensitive.ValueBool(),
	}
	var out struct {
		F customFieldAPI `json:"upsertCustomFieldDefinition"`
	}
	err := r.api.Do(ctx, "mutation($id: UUID, $input: CustomFieldDefinitionInput!) { upsertCustomFieldDefinition(id: $id, input: $input) { "+customFieldFields+" } }",
		map[string]any{"id": id, "input": input}, &out)
	return out.F, err
}

func stringsOfList(ctx context.Context, l types.List) []string {
	out := []string{}
	if l.IsNull() || l.IsUnknown() {
		return out
	}
	_ = l.ElementsAs(ctx, &out, false)
	return out
}

func (r *customFieldResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan customFieldModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	f, err := r.save(ctx, nil, &plan)
	if err != nil {
		apiError(&resp.Diagnostics, "saving the custom field", err)
		return
	}
	plan.fill(f)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *customFieldResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state customFieldModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var out struct {
		Fields []customFieldAPI `json:"customFieldDefinitions"`
	}
	if err := r.api.Do(ctx, "{ customFieldDefinitions { "+customFieldFields+" } }", nil, &out); err != nil {
		apiError(&resp.Diagnostics, "reading custom fields", err)
		return
	}
	for _, f := range out.Fields {
		if f.ID == state.ID.ValueString() {
			state.fill(f)
			resp.Diagnostics.Append(resp.State.Set(ctx, state)...)
			return
		}
	}
	resp.State.RemoveResource(ctx)
}

func (r *customFieldResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan, state customFieldModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	f, err := r.save(ctx, state.ID.ValueString(), &plan)
	if err != nil {
		apiError(&resp.Diagnostics, "saving the custom field", err)
		return
	}
	plan.fill(f)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *customFieldResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state customFieldModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	err := r.api.Do(ctx, "mutation($id: UUID!) { deleteCustomFieldDefinition(id: $id) }", map[string]any{"id": state.ID.ValueString()}, nil)
	if err != nil && !isGone(err) {
		apiError(&resp.Diagnostics, "deleting the custom field", err)
	}
}
