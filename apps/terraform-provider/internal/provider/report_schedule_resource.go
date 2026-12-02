// REQ-INT-013 (ADR-081) — openmap_report_schedule: a standard report exported on a schedule (REQ-UI-021, ADR-078):
// daily, weekly on a weekday or monthly on a day, at an hour UTC, as CSV or XLSX. Operators and above.
package provider

import (
	"context"

	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/booldefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringdefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

type reportScheduleResource struct{ base }

type reportScheduleModel struct {
	ID         types.String `tfsdk:"id"`
	ReportID   types.String `tfsdk:"report_id"`
	Days       types.Int64  `tfsdk:"days"`
	Format     types.String `tfsdk:"format"`
	Cadence    types.String `tfsdk:"cadence"`
	HourUTC    types.Int64  `tfsdk:"hour_utc"`
	DayOfWeek  types.Int64  `tfsdk:"day_of_week"`
	DayOfMonth types.Int64  `tfsdk:"day_of_month"`
	Enabled    types.Bool   `tfsdk:"enabled"`
	NextRunAt  types.String `tfsdk:"next_run_at"`
}

type reportScheduleAPI struct {
	ID         string `json:"id"`
	ReportID   string `json:"reportId"`
	Days       *int64 `json:"days"`
	Format     string `json:"format"`
	Cadence    string `json:"cadence"`
	HourUTC    int64  `json:"hourUtc"`
	DayOfWeek  *int64 `json:"dayOfWeek"`
	DayOfMonth *int64 `json:"dayOfMonth"`
	Enabled    bool   `json:"enabled"`
	NextRunAt  string `json:"nextRunAt"`
}

const reportScheduleFields = "id reportId days format cadence hourUtc dayOfWeek dayOfMonth enabled nextRunAt"

func newReportScheduleResource() resource.Resource { return &reportScheduleResource{} }

func (r *reportScheduleResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_report_schedule"
}

func (r *reportScheduleResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "A standard report exported on a schedule; each run is stored and announced to the notification channels subscribed to report exports.",
		Attributes: map[string]schema.Attribute{
			"id":           schema.StringAttribute{Computed: true, PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
			"report_id":    schema.StringAttribute{Required: true, Description: "A standard report: ci_inventory, hardware_inventory, warranty_expiring, end_of_support, stale_cis, incidents, software_installs, rack_capacity."},
			"days":         schema.Int64Attribute{Optional: true, Description: "The report's window in days, for the reports that take one."},
			"format":       schema.StringAttribute{Optional: true, Computed: true, Default: stringdefault.StaticString("csv"), Validators: []validator.String{stringvalidator.OneOf("csv", "xlsx")}},
			"cadence":      schema.StringAttribute{Required: true, Validators: []validator.String{stringvalidator.OneOf("daily", "weekly", "monthly")}},
			"hour_utc":     schema.Int64Attribute{Required: true, Description: "Hour of the day, UTC (0-23)."},
			"day_of_week":  schema.Int64Attribute{Optional: true, Description: "0 Sunday ... 6 Saturday; weekly schedules only."},
			"day_of_month": schema.Int64Attribute{Optional: true, Description: "1-28; monthly schedules only."},
			"enabled":      schema.BoolAttribute{Optional: true, Computed: true, Default: booldefault.StaticBool(true)},
			"next_run_at":  schema.StringAttribute{Computed: true, Description: "When the schedule runs next (ISO 8601)."},
		},
	}
}

func (r *reportScheduleResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	importByID(ctx, req, resp)
}

func (m *reportScheduleModel) fill(s reportScheduleAPI) {
	m.ID = types.StringValue(s.ID)
	m.ReportID = types.StringValue(s.ReportID)
	m.Days = intOrNull(s.Days)
	m.Format = types.StringValue(s.Format)
	m.Cadence = types.StringValue(s.Cadence)
	m.HourUTC = types.Int64Value(s.HourUTC)
	m.DayOfWeek = intOrNull(s.DayOfWeek)
	m.DayOfMonth = intOrNull(s.DayOfMonth)
	m.Enabled = types.BoolValue(s.Enabled)
	m.NextRunAt = types.StringValue(s.NextRunAt)
}

func (r *reportScheduleResource) save(ctx context.Context, id any, m *reportScheduleModel) (reportScheduleAPI, error) {
	var out struct {
		S reportScheduleAPI `json:"upsertReportSchedule"`
	}
	input := map[string]any{
		"reportId": m.ReportID.ValueString(), "days": optInt(m.Days), "format": m.Format.ValueString(), "cadence": m.Cadence.ValueString(),
		"hourUtc": m.HourUTC.ValueInt64(), "dayOfWeek": optInt(m.DayOfWeek), "dayOfMonth": optInt(m.DayOfMonth), "enabled": m.Enabled.ValueBool(),
	}
	err := r.api.Do(ctx, "mutation($id: UUID, $input: ReportScheduleInput!) { upsertReportSchedule(id: $id, input: $input) { "+reportScheduleFields+" } }",
		map[string]any{"id": id, "input": input}, &out)
	return out.S, err
}

func (r *reportScheduleResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan reportScheduleModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	s, err := r.save(ctx, nil, &plan)
	if err != nil {
		apiError(&resp.Diagnostics, "saving the report schedule", err)
		return
	}
	plan.fill(s)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *reportScheduleResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state reportScheduleModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var out struct {
		Schedules []reportScheduleAPI `json:"reportSchedules"`
	}
	if err := r.api.Do(ctx, "{ reportSchedules { "+reportScheduleFields+" } }", nil, &out); err != nil {
		apiError(&resp.Diagnostics, "reading report schedules", err)
		return
	}
	for _, s := range out.Schedules {
		if s.ID == state.ID.ValueString() {
			state.fill(s)
			resp.Diagnostics.Append(resp.State.Set(ctx, state)...)
			return
		}
	}
	resp.State.RemoveResource(ctx)
}

func (r *reportScheduleResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan, state reportScheduleModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	s, err := r.save(ctx, state.ID.ValueString(), &plan)
	if err != nil {
		apiError(&resp.Diagnostics, "saving the report schedule", err)
		return
	}
	plan.fill(s)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *reportScheduleResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state reportScheduleModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	err := r.api.Do(ctx, "mutation($id: UUID!) { deleteReportSchedule(id: $id) }", map[string]any{"id": state.ID.ValueString()}, nil)
	if err != nil && !isGone(err) {
		apiError(&resp.Diagnostics, "deleting the report schedule", err)
	}
}
