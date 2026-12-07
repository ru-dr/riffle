package steps

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
)

// TestMain lets the test binary stand in for terraform: copied as terraform(.exe) onto PATH with
// RIFFLE_FAKE_TF set, it records its arguments and answers like Terraform would.
func TestMain(m *testing.M) {
	if dir := os.Getenv("RIFFLE_FAKE_TF"); dir != "" {
		os.Exit(fakeTerraform(dir, os.Args[1:]))
	}
	os.Exit(m.Run())
}

// fakeTerraform appends its arguments to <dir>/calls. `show` prints a plan with one change; `apply` fails the
// first time with RIFFLE_FAKE_TF_ERROR on its output, then succeeds.
func fakeTerraform(dir string, args []string) int {
	f, err := os.OpenFile(filepath.Join(dir, "calls"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return 3
	}
	fmt.Fprintln(f, strings.Join(args, " "))
	f.Close()
	sub := ""
	for _, a := range args {
		if !strings.HasPrefix(a, "-") {
			sub = a
			break
		}
	}
	switch sub {
	case "show":
		fmt.Println(`{"resource_changes":[{"address":"google_service_account.a","change":{"actions":["create"]}}]}`)
	case "apply":
		marker := filepath.Join(dir, "applied-once")
		if _, err := os.Stat(marker); err != nil {
			os.WriteFile(marker, nil, 0o600)
			fmt.Println(os.Getenv("RIFFLE_FAKE_TF_ERROR"))
			return 1
		}
	}
	return 0
}

// fakeTF puts the fake terraform alone on PATH and returns the file its calls go to.
func fakeTF(t *testing.T, applyError string) string {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	bin, state := t.TempDir(), t.TempDir()
	name := "terraform"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	b, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(bin, name), b, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)
	t.Setenv("RIFFLE_FAKE_TF", state)
	t.Setenv("RIFFLE_FAKE_TF_ERROR", applyError)
	return filepath.Join(state, "calls")
}

func readCalls(t *testing.T, path string) []string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return strings.Split(strings.TrimSpace(string(b)), "\n")
}

func TestTFApplyRetriesRateLimit(t *testing.T) {
	calls := fakeTF(t, "Error: creating service account: googleapi: Error 429: Too many requests, rateLimitExceeded")
	defer func(w time.Duration) { tfRetryWait = w }(tfRetryWait)
	tfRetryWait = time.Millisecond
	c, ui := ctxB(t, false, nil)
	if err := tfApply(context.Background(), c, "platform"); err != nil {
		t.Fatal(err)
	}
	d := "-chdir=infra/terraform/envs/platform "
	want := []string{d + "init -input=false -backend-config=backend.hcl", d + "plan -input=false -out=tfplan", d + "show -json tfplan",
		d + "apply -input=false -parallelism=4 tfplan", d + "plan -input=false -out=tfplan", d + "apply -input=false -parallelism=4 tfplan"}
	if got := readCalls(t, calls); strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("terraform calls:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	if len(ui.asked) != 1 {
		t.Errorf("asked %q; a retry must not ask again", ui.asked)
	}
	if len(ui.warns) != 1 || !strings.Contains(ui.warns[0], "rate limit (429)") {
		t.Errorf("warns %q", ui.warns)
	}
}

func TestTFApplyOtherErrorNotRetried(t *testing.T) {
	calls := fakeTF(t, "Error: Invalid value for variable")
	c, _ := ctxB(t, false, nil)
	if err := tfApply(context.Background(), c, "platform"); err == nil {
		t.Fatal("want the apply's error")
	}
	if got := readCalls(t, calls); len(got) != 4 {
		t.Fatalf("terraform calls %q; want one apply", got)
	}
}

func TestRateLimited(t *testing.T) {
	for _, s := range []string{
		"googleapi: Error 429: Too many requests, rateLimitExceeded",
		"Error 429: Quota exceeded for quota metric 'Service Account Creation requests' and limit 'per minute'",
		"status RESOURCE_EXHAUSTED ... RATE_LIMIT_EXCEEDED",
	} {
		if !rateLimited(s) {
			t.Errorf("not seen as a rate limit: %s", s)
		}
	}
	for _, s := range []string{"Error 403: Permission denied", "Quota 'CPUS' exceeded. Limit: 24.0 in region us-central1", ""} {
		if rateLimited(s) {
			t.Errorf("seen as a rate limit: %s", s)
		}
	}
}

func TestSecretsSentryLeftOffAndUnknownWarns(t *testing.T) {
	t.Setenv("PATH", t.TempDir()) // no gcloud: the unknown secret reads as having no value
	c, ui := ctxB(t, false, nil)
	c.TF["platform"] = map[string]any{"secrets_to_fill_by_hand": []any{"riffle-prod-sentry-dsn", "riffle-prod-something-else"}}
	if err := Secrets(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	if len(ui.cmds) != 0 {
		t.Errorf("added a version: %q", ui.cmds)
	}
	if len(ui.oks) != 1 || !strings.Contains(ui.oks[0], "riffle-prod-sentry-dsn left without a value") {
		t.Errorf("oks %q", ui.oks)
	}
	if len(ui.warns) != 1 || !strings.Contains(ui.warns[0], "does not know: riffle-prod-something-else") {
		t.Errorf("warns %q", ui.warns)
	}
}

func TestSecretsSentryDSNGiven(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	c, ui := ctxB(t, false, core.Answers{"SENTRY_DSN": "https://k@o1.ingest.sentry.io/1"})
	c.R.DryRun = true // the runner only shows the add
	c.TF["platform"] = map[string]any{"secrets_to_fill_by_hand": []any{"riffle-prod-sentry-dsn"}}
	if err := Secrets(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	wantCmds(t, ui.cmds, "gcloud secrets versions add riffle-prod-sentry-dsn --project acme-riffle --data-file=-  < (hidden)")
}

func TestRunLine(t *testing.T) {
	sha := strings.Repeat("ab", 20)
	if m := runLineRE.FindStringSubmatch("12345 " + sha); m == nil || m[1] != "12345" || m[2] != sha {
		t.Fatalf("got %q", m)
	}
	for _, s := range []string{"null null", "", "12345 null", "null " + sha} {
		if runLineRE.MatchString(s) {
			t.Errorf("%q read as a run", s)
		}
	}
}

func TestImageNamesFromWorkflow(t *testing.T) {
	names, err := imageNames(filepath.Join("..", "..", "..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	if len(names) != 10 || names[0] != "outcome-training" || names[len(names)-1] != "app" {
		t.Fatalf("names %q", names)
	}
	if _, err := imageNames(t.TempDir()); err == nil {
		t.Fatal("want an error without the workflow")
	}
}

func TestCommitIdentity(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	root := t.TempDir()
	if out, err := exec.Command("git", "-C", root, "init", "-q").CombinedOutput(); err != nil {
		t.Fatalf("%v %s", err, out)
	}
	// No global or system config: a fresh machine.
	t.Setenv("GIT_CONFIG_GLOBAL", filepath.Join(root, "no-global"))
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	c, u := cCtx(t, root, true)
	got := strings.Join(commitIdentity(context.Background(), c, "acme/riffle"), " ")
	if got != "-c user.name=acme -c user.email=acme@users.noreply.github.com" {
		t.Fatalf("got %q", got)
	}
	if !strings.Contains(u.all(), "git has no user.name or user.email") {
		t.Fatal(u.all())
	}
	for _, kv := range [][]string{{"user.name", "Ada"}, {"user.email", "ada@example.com"}} {
		if out, err := exec.Command("git", "-C", root, "config", kv[0], kv[1]).CombinedOutput(); err != nil {
			t.Fatalf("%v %s", err, out)
		}
	}
	if got := commitIdentity(context.Background(), c, "acme/riffle"); got != nil {
		t.Fatalf("configured identity overridden: %q", got)
	}
}

// fakeParquet writes a file shaped like Parquet: magic, a footer with each name as a Thrift string
// (length byte, then the name), the footer's length and the magic again.
func fakeParquet(t *testing.T, path string, cols ...string) {
	t.Helper()
	var footer []byte
	for _, c := range cols {
		footer = append(append(append(footer, 0x18), byte(len(c))), c...)
	}
	b := append([]byte("PAR1data"), footer...)
	b = binary.LittleEndian.AppendUint32(b, uint32(len(footer)))
	if err := os.WriteFile(path, append(b, "PAR1"...), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestVDataset(t *testing.T) {
	dir := t.TempDir()
	good, noLabel, csv := filepath.Join(dir, "dataset_merged.parquet"), filepath.Join(dir, "raw.parquet"), filepath.Join(dir, "d.csv")
	fakeParquet(t, good, append([]string{"LA", "NF"}, datasetColumns...)...)
	// repo_revert_base_rate holds "repo" but is not the repo column; no outcome label at all.
	fakeParquet(t, noLabel, "repo_revert_base_rate", "pr_number", "head_sha", "created_at", "closed_at", "author_email")
	os.WriteFile(csv, []byte("a,b\n"), 0o600)
	if err := VDataset(good); err != nil {
		t.Fatal(err)
	}
	if err := VDataset(noLabel); err == nil || !strings.Contains(err.Error(), "lacks columns training needs: repo, outcome_3class") {
		t.Fatalf("err = %v", err)
	}
	for _, p := range []string{csv, filepath.Join(dir, "missing.parquet")} {
		if VDataset(p) == nil {
			t.Errorf("%s accepted", p)
		}
	}
	if optional(VDataset)("") != nil {
		t.Error("an empty DATASET_FILE must pass")
	}
}

func writeZip(t *testing.T, path string, members map[string]string) {
	t.Helper()
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	w := zip.NewWriter(f)
	for name, src := range members {
		b, _ := os.ReadFile(src)
		m, _ := w.Create(name)
		m.Write(b)
	}
	w.Close()
	f.Close()
}

func TestDatasetFromZip(t *testing.T) {
	dir, out := t.TempDir(), t.TempDir()
	ds, snaps := filepath.Join(dir, "ds.parquet"), filepath.Join(dir, "snaps.parquet")
	fakeParquet(t, ds, datasetColumns...)
	fakeParquet(t, snaps, "repo")
	rel := filepath.Join(dir, "riffle_mined_v0.1.zip")
	writeZip(t, rel, map[string]string{"riffle_mined/dataset_merged_snapshots.parquet": snaps, "riffle_mined/dataset_merged.parquet": ds})
	if err := VDataset(rel); err != nil {
		t.Fatal(err)
	}
	p, cleanup, err := datasetParquet(rel, out)
	if err != nil {
		t.Fatal(err)
	}
	if want, _ := os.ReadFile(ds); func() bool { got, _ := os.ReadFile(p); return !bytes.Equal(got, want) }() {
		t.Fatal("unpacked the wrong member")
	}
	cleanup()
	if _, err := os.Stat(p); err == nil {
		t.Fatal("cleanup left the unpacked file")
	}
	// A zip whose only dataset lacks the label is refused when unpacked, naming the zip.
	bad := filepath.Join(dir, "bad.zip")
	writeZip(t, bad, map[string]string{"dataset_merged.parquet": snaps})
	if _, _, err := datasetParquet(bad, out); err == nil || !strings.Contains(err.Error(), "bad.zip (dataset_merged.parquet) lacks columns") {
		t.Fatalf("err = %v", err)
	}
	empty := filepath.Join(dir, "empty.zip")
	writeZip(t, empty, map[string]string{"README.md": snaps})
	if VDataset(empty) == nil {
		t.Fatal("a zip without a dataset accepted")
	}
}

func TestJobResult(t *testing.T) {
	for _, tc := range []struct{ in, res, doing string }{
		{"true||Suspended=True,", "", "waiting for Kueue to admit it"},
		{"false|||", "", "starting"},
		{"false|1|", "", "running"},
		{"false||SuccessCriteriaMet=True,Complete=True,", "Complete", "complete"},
		{"false||FailureTarget=True,Failed=True,", "Failed", "failed"},
		{"", "", "starting"},
	} {
		if res, doing := jobResult(tc.in); res != tc.res || doing != tc.doing {
			t.Errorf("%q: got %q %q", tc.in, res, doing)
		}
	}
}

func TestChampionLine(t *testing.T) {
	logs := "promote riffle-outcome-acme-api v2: skill 0.31 vs nothing (first version)\n" +
		"promote riffle-outcome-setup-g v1: skill 0.2800 vs nothing (first version)\n{\"applied\": true}"
	if m := championRE.FindStringSubmatch(logs); m == nil || m[2] != "1" {
		t.Fatalf("got %q", m)
	}
	if championRE.MatchString("reject riffle-outcome-setup-g v1: skill 0.1 is below ...") {
		t.Fatal("a rejection read as a champion")
	}
}

func TestUnsuspendGlobalTraining(t *testing.T) {
	c, _ := cCtx(t, "", false)
	p := filepath.Join(c.Root, globalTrainingYAML)
	os.MkdirAll(filepath.Dir(p), 0o755)
	in := "spec:\r\n  schedule: \"0 2 * * 0\"\r\n  suspend: true\r\n  jobTemplate:\r\n    spec:\r\n      suspend: true\r\n"
	os.WriteFile(p, []byte(in), 0o644)
	if err := unsuspendGlobalTraining(c); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(p)
	want := strings.Replace(in, "  suspend: true\r\n  jobTemplate", "  suspend: false\r\n  jobTemplate", 1)
	if string(b) != want {
		t.Fatalf("got %q", b)
	}
	if err := unsuspendGlobalTraining(c); err != nil { // already on
		t.Fatal(err)
	}
}

func TestFirstModelWithoutDataset(t *testing.T) {
	c, ui := ctxB(t, false, nil)
	if err := FirstModel(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	if len(ui.cmds) != 0 || len(ui.asked) != 0 || !strings.Contains(strings.Join(ui.infos, "\n"), "shown unranked") {
		t.Fatalf("cmds %q asked %q infos %q", ui.cmds, ui.asked, ui.infos)
	}
}

func TestFirstModelDryRun(t *testing.T) {
	c, ui := ctxB(t, true, core.Answers{"DATASET_FILE": "/data/dataset_merged.parquet"})
	if err := FirstModel(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	stamp := strings.TrimPrefix(strings.Fields(ui.cmds[4])[5], trainJobPrefix)
	wantCmds(t, ui.cmds,
		"gcloud storage cp /data/dataset_merged.parquet 'gs://<buckets.snapshots>/releases/dataset_merged.parquet'",
		"kubectl -n riffle-ml get cronjob global-training -o name   # until Argo CD has created it",
		"kubectl -n riffle-ml rollout status deployment/mlflow --timeout=20m0s",
		"kubectl -n riffle-ml create job global-training-setup-"+stamp+" --from=cronjob/global-training",
		"kubectl -n riffle-ml get job global-training-setup-"+stamp+"   # until Complete or Failed",
		"kubectl -n riffle-ml get cronjob promote-models -o name   # until Argo CD has created it",
		"kubectl -n riffle-ml create job promote-models-setup-"+stamp+" --from=cronjob/promote-models",
		"kubectl -n riffle-ml get job promote-models-setup-"+stamp+"   # until Complete or Failed")
	if len(ui.asked) != 1 || !strings.Contains(ui.asked[0], "Train the first global model from dataset_merged.parquet?") {
		t.Errorf("asked %q", ui.asked)
	}
}

func TestManifestsUnsuspendsWithDataset(t *testing.T) {
	c, u := cCtx(t, "", true)
	c.A.Set("DATASET_FILE", "/data/d.parquet")
	if err := Manifests(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(u.commands(), "set suspend: false in "+globalTrainingYAML) {
		t.Fatal(u.commands())
	}
}
