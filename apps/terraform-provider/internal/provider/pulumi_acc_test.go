// T-680 REQ-INT-013 (ADR-081) — the provider from Pulumi, against the real stack (TF_ACC=1; OPENMAP_PULUMI names the
// pulumi binary; npm on PATH): in a project outside the repository, `pulumi package add terraform-provider` generates
// the SDK from a fresh build of this provider; `pulumi up` creates a saved DOQL query and a report schedule, which the
// API then lists; `pulumi destroy` removes both.
package provider

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/openmap/openmap/apps/terraform-provider/internal/client"
)

const pulumiProgram = `const openmap = require('@pulumi/openmap');
const query = new openmap.DoqlQuery('layers', { name: process.env.ACC_NAME, sql: 'SELECT layer, count() AS n FROM cis GROUP BY layer' });
const schedule = new openmap.ReportSchedule('weekly', { reportId: 'stale_cis', days: 7, cadence: 'weekly', hourUtc: 5, dayOfWeek: 1 });
exports.queryId = query.id;
exports.nextRun = schedule.nextRunAt;
`

func run(t *testing.T, dir string, env []string, name string, args ...string) string {
	t.Helper()
	cmd := exec.Command(name, args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), env...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("%s %s: %v\n%s", filepath.Base(name), strings.Join(args, " "), err, out)
	}
	return string(out)
}

func TestAccPulumi(t *testing.T) {
	if os.Getenv("TF_ACC") == "" {
		t.Skip("acceptance tests run with TF_ACC=1")
	}
	preCheck(t)
	pulumi := os.Getenv("OPENMAP_PULUMI")
	if pulumi == "" {
		t.Fatal("OPENMAP_PULUMI must name the pulumi binary")
	}
	dir := t.TempDir()
	binary := "terraform-provider-openmap"
	if runtime.GOOS == "windows" {
		binary += ".exe"
	}
	run(t, ".", nil, "go", "build", "-o", filepath.Join(dir, binary), "../..")
	name := fmt.Sprintf("Pulumi acceptance %d", time.Now().UnixNano())
	env := []string{
		"PATH=" + dir + string(os.PathListSeparator) + os.Getenv("PATH"),
		"PULUMI_HOME=" + filepath.Join(dir, ".pulumi"),
		"PULUMI_SKIP_UPDATE_CHECK=1",
		"PULUMI_CONFIG_PASSPHRASE=acceptance",
		"ACC_NAME=" + name,
	}
	files := map[string]string{
		"Pulumi.yaml":  "name: openmap-acceptance\nruntime: nodejs\n",
		"package.json": `{ "name": "openmap-acceptance", "private": true, "main": "index.js", "dependencies": { "@pulumi/pulumi": "^3.0.0" } }`,
		"index.js":     pulumiProgram,
	}
	for f, body := range files {
		if err := os.WriteFile(filepath.Join(dir, f), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(filepath.Join(dir, "state"), 0o700); err != nil {
		t.Fatal(err)
	}
	run(t, dir, env, pulumi, "login", "file://"+filepath.ToSlash(filepath.Join(dir, "state")))
	run(t, dir, env, pulumi, "stack", "init", "acc")
	run(t, dir, env, pulumi, "package", "add", "terraform-provider", "./terraform-provider-openmap")
	run(t, dir, env, pulumi, "up", "--yes", "--non-interactive", "--stack", "acc")
	destroyed := false
	defer func() {
		if !destroyed {
			cleanup := exec.Command(pulumi, "destroy", "--yes", "--non-interactive", "--stack", "acc")
			cleanup.Dir = dir
			cleanup.Env = append(os.Environ(), env...)
			_ = cleanup.Run()
		}
	}()

	api, err := client.New(client.Config{
		Endpoint: os.Getenv("OPENMAP_ENDPOINT"), TokenURL: os.Getenv("OPENMAP_TOKEN_URL"),
		ClientID: os.Getenv("OPENMAP_CLIENT_ID"), ClientSecret: os.Getenv("OPENMAP_CLIENT_SECRET"), Timeout: requestTimeout,
	})
	if err != nil {
		t.Fatal(err)
	}
	var listed struct {
		Queries []struct{ Name string } `json:"doqlQueries"`
	}
	if err := api.Do(context.Background(), "{ doqlQueries { name } }", nil, &listed); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, q := range listed.Queries {
		found = found || q.Name == name
	}
	if !found {
		t.Fatalf("the query Pulumi created is not listed: %+v", listed.Queries)
	}

	run(t, dir, env, pulumi, "destroy", "--yes", "--non-interactive", "--stack", "acc")
	destroyed = true
	if err := api.Do(context.Background(), "{ doqlQueries { name } }", nil, &listed); err != nil {
		t.Fatal(err)
	}
	for _, q := range listed.Queries {
		if q.Name == name {
			t.Fatal("the query is still there after pulumi destroy")
		}
	}
}
