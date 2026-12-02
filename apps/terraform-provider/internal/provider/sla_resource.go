// REQ-INT-013 (ADR-081) — openmap_sla: a service level agreement (REQ-BSM-008, ADR-024): an availability target over a
// window and the burn rate that raises an alert; and openmap_sla_assignment, which holds one business service to an
// SLA. Operators and above.
package provider

import (
	"context"

	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringdefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

type slaResource struct{ base }

type slaModel struct {
	ID                        types.String  `tfsdk:"id"`
	Name                      types.String  `tfsdk:"name"`
	Description               types.String  `tfsdk:"description"`
	AvailabilityTargetPercent types.Float64 `tfsdk:"availability_target_percent"`
	Window                    types.String  `tfsdk:"window"`
	BurnRateAlert             types.Float64 `tfsdk:"burn_rate_alert"`
}

type slaAPI struct {
	ID                        string  `json:"id"`
	Name                      string  `json:"name"`
	Description               string  `json:"description"`
	AvailabilityTargetPercent float64 `json:"availabilityTargetPercent"`
	Window                    string  `json:"window"`
	BurnRateAlert             float64 `json:"burnRateAlert"`
	Services                  []struct {
		ID string `json:"id"`
	} `json:"services"`
}

const slaFields = "id name description availabilityTargetPercent window burnRateAlert services { id }"

func newSlaResource() resource.Resource { return &slaResource{} }

func (r *slaResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_sla"
}

func (r *slaResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "A service level agreement business services are held to.",
		Attributes: map[string]schema.Attribute{
			"id":                          schema.StringAttribute{Computed: true, PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
			"name":                        schema.StringAttribute{Required: true},
			"description":                 schema.StringAttribute{Optional: true, Computed: true, Default: stringdefault.StaticString("")},
			"availability_target_percent": schema.Float64Attribute{Required: true, Description: "For example 99.9."},
			"window":                      schema.StringAttribute{Required: true, Validators: []validator.String{stringvalidator.OneOf("calendar_month", "calendar_quarter", "calendar_year", "rolling_30d")}},
			"burn_rate_alert":             schema.Float64Attribute{Optional: true, Computed: true, Description: "Error-budget burn rate that raises an at-risk alert; the platform default when unset."},
		},
	}
}

func (r *slaResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	importByID(ctx, req, resp)
}

func (m *slaModel) fill(s slaAPI) {
	m.ID = types.StringValue(s.ID)
	m.Name = types.StringValue(s.Name)
	m.Description = types.StringValue(s.Description)
	m.AvailabilityTargetPercent = types.Float64Value(s.AvailabilityTargetPercent)
	m.Window = types.StringValue(s.Window)
	m.BurnRateAlert = types.Float64Value(s.BurnRateAlert)
}

func (r *slaResource) save(ctx context.Context, id any, m *slaModel) (slaAPI, error) {
	var out struct {
		S slaAPI `json:"upsertSla"`
	}
	input := map[string]any{
		"name": m.Name.ValueString(), "description": m.Description.ValueString(), "availabilityTargetPercent": m.AvailabilityTargetPercent.ValueFloat64(),
		"window": m.Window.ValueString(), "burnRateAlert": optFloat(m.BurnRateAlert),
	}
	err := r.api.Do(ctx, "mutation($id: UUID, $input: SlaInput!) { upsertSla(id: $id, input: $input) { "+slaFields+" } }", map[string]any{"id": id, "input": input}, &out)
	return out.S, err
}

// slas reads every SLA of the tenant.
func slas(ctx context.Context, b *base) ([]slaAPI, error) {
	var out struct {
		Slas []slaAPI `json:"slas"`
	}
	err := b.api.Do(ctx, "{ slas { "+slaFields+" } }", nil, &out)
	return out.Slas, err
}

func (r *slaResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan slaModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	s, err := r.save(ctx, nil, &plan)
	if err != nil {
		apiError(&resp.Diagnostics, "saving the SLA", err)
		return
	}
	plan.fill(s)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *slaResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state slaModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	all, err := slas(ctx, &r.base)
	if err != nil {
		apiError(&resp.Diagnostics, "reading SLAs", err)
		return
	}
	for _, s := range all {
		if s.ID == state.ID.ValueString() {
			state.fill(s)
			resp.Diagnostics.Append(resp.State.Set(ctx, state)...)
			return
		}
	}
	resp.State.RemoveResource(ctx)
}

func (r *slaResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan, state slaModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	s, err := r.save(ctx, state.ID.ValueString(), &plan)
	if err != nil {
		apiError(&resp.Diagnostics, "saving the SLA", err)
		return
	}
	plan.fill(s)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *slaResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state slaModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	err := r.api.Do(ctx, "mutation($id: UUID!) { deleteSla(id: $id) }", map[string]any{"id": state.ID.ValueString()}, nil)
	if err != nil && !isGone(err) {
		apiError(&resp.Diagnostics, "deleting the SLA", err)
	}
}

// openmap_sla_assignment ------------------------------------------------------------------------------------------

type slaAssignmentResource struct{ base }

type slaAssignmentModel struct {
	ID        types.String `tfsdk:"id"`
	ServiceID types.String `tfsdk:"service_id"`
	SlaID     types.String `tfsdk:"sla_id"`
}

func newSlaAssignmentResource() resource.Resource { return &slaAssignmentResource{} }

func (r *slaAssignmentResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_sla_assignment"
}

func (r *slaAssignmentResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Holds one business service to an SLA. Destroying it clears the service's assignment.",
		Attributes: map[string]schema.Attribute{
			"id":         schema.StringAttribute{Computed: true, Description: "The business service's id.", PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
			"service_id": schema.StringAttribute{Required: true, Description: "A business service CI.", PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()}},
			"sla_id":     schema.StringAttribute{Required: true},
		},
	}
}

func (r *slaAssignmentResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	importByID(ctx, req, resp)
}

func (r *slaAssignmentResource) assign(ctx context.Context, serviceID string, slaID any) error {
	return r.api.Do(ctx, "mutation($s: UUID!, $sla: UUID) { assignSla(serviceId: $s, slaId: $sla) { service { id } } }", map[string]any{"s": serviceID, "sla": slaID}, nil)
}

func (r *slaAssignmentResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan slaAssignmentModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if err := r.assign(ctx, plan.ServiceID.ValueString(), plan.SlaID.ValueString()); err != nil {
		apiError(&resp.Diagnostics, "assigning the SLA", err)
		return
	}
	plan.ID = plan.ServiceID
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *slaAssignmentResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state slaAssignmentModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	all, err := slas(ctx, &r.base)
	if err != nil {
		apiError(&resp.Diagnostics, "reading SLAs", err)
		return
	}
	service := state.ID.ValueString()
	for _, s := range all {
		for _, svc := range s.Services {
			if svc.ID == service {
				state.ServiceID = types.StringValue(service)
				state.SlaID = types.StringValue(s.ID)
				resp.Diagnostics.Append(resp.State.Set(ctx, state)...)
				return
			}
		}
	}
	resp.State.RemoveResource(ctx)
}

func (r *slaAssignmentResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan slaAssignmentModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if err := r.assign(ctx, plan.ServiceID.ValueString(), plan.SlaID.ValueString()); err != nil {
		apiError(&resp.Diagnostics, "assigning the SLA", err)
		return
	}
	plan.ID = plan.ServiceID
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *slaAssignmentResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state slaAssignmentModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if err := r.assign(ctx, state.ServiceID.ValueString(), nil); err != nil && !isGone(err) {
		apiError(&resp.Diagnostics, "clearing the SLA assignment", err)
	}
}
