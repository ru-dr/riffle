package steps

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
)

// Test seams: how often the first-model step looks at a Job, and how long it waits for each.
var (
	firstModelPoll   = 30 * time.Second
	clusterWaitLimit = 20 * time.Minute
	trainWaitLimit   = 5 * time.Hour // the Job's own limit is 4 h of running, plus time queued in Kueue
	promoteWaitLimit = 40 * time.Minute
)

const (
	mlNamespace      = "riffle-ml"
	trainJobPrefix   = "global-training-setup-"
	promoteJobPrefix = "promote-models-setup-"
)

// championRE is promote.py's line for a new global champion: "promote riffle-outcome-setup-g v3: ...".
var championRE = regexp.MustCompile(`(?m)^promote (riffle-outcome-setup-g) v([0-9]+)\b`)

// FirstModel trains and promotes the first global model from DATASET_FILE, so PRs are ranked from the start:
// it uploads the file as the data release, runs a Job from the global-training CronJob, then one from
// promote-models (rather than waiting for 06:00 UTC). FIRST_MODEL_JOB holds the Job in flight, so a rerun
// resumes it instead of training again. Without a dataset it only says that PRs stay unranked.
func FirstModel(ctx context.Context, c *core.Ctx) error {
	file := c.A.Get("DATASET_FILE")
	if file == "" {
		c.UI.Info("No dataset file (DATASET_FILE): there is no model yet, so every PR is shown unranked until one is registered.")
		c.UI.Info("To train one later: set DATASET_FILE in .riffle/setup.env and run ./setup.sh cloud --from manifests")
		return nil
	}
	stamp := time.Now().UTC().Format("200601021504")
	job := c.A.Get("FIRST_MODEL_JOB")
	if job == "" {
		ok, err := c.UI.Confirm(fmt.Sprintf("Train the first global model from %s? It is uploaded as the data release, then trained "+
			"on Spot capacity (8 CPU, 32 GiB, about an hour) and promoted.", filepath.Base(file)))
		if err != nil {
			return err
		}
		if !ok {
			c.UI.Warn("not trained; every PR is shown unranked until a model is registered. Later: ./setup.sh cloud --from first-model")
			return nil
		}
		bucket, err := c.TFString(ctx, "platform", "buckets.snapshots")
		if err != nil {
			return err
		}
		// The Job downloads one Parquet file; a release zip is unpacked first. Both are checked for the columns
		// training reads, so a wrong file fails here and not minutes into a Spot run.
		upload, cleanup := file, func() {}
		if !c.DryRun {
			if upload, cleanup, err = datasetParquet(file, c.Dir); err != nil {
				return err
			}
		}
		err = c.R.Run(ctx, "gcloud", "storage", "cp", upload, "gs://"+bucket+"/releases/dataset_merged.parquet")
		cleanup()
		if err != nil {
			return fmt.Errorf("uploading the data release: %w", err)
		}
		if err := waitCronJob(ctx, c, "global-training"); err != nil {
			return err
		}
		// The training run registers its models in MLflow at the end; registration does not fail the Job.
		if err := c.R.Run(ctx, "kubectl", "-n", mlNamespace, "rollout", "status", "deployment/mlflow", "--timeout="+clusterWaitLimit.String()); err != nil {
			return fmt.Errorf("MLflow is not ready: %w", err)
		}
		job = trainJobPrefix + stamp
		if err := c.R.Run(ctx, "kubectl", "-n", mlNamespace, "create", "job", job, "--from=cronjob/global-training"); err != nil {
			return err
		}
		c.A.Set("FIRST_MODEL_JOB", job)
		if err := storeAnswers(c); err != nil {
			return err
		}
	}
	if strings.HasPrefix(job, trainJobPrefix) {
		if !c.DryRun && !c.Yes {
			wait, err := c.UI.Confirm("Wait here for the training (about an hour; Kueue may queue it behind other training)?")
			if err != nil {
				return err
			}
			if !wait {
				return errors.New("not waiting; the Job keeps running. Run ./setup.sh cloud again, setup resumes here")
			}
		}
		res, err := waitJob(ctx, c, job, trainWaitLimit)
		if err != nil {
			return err
		}
		switch res {
		case "Failed":
			c.A.Set("FIRST_MODEL_JOB", "")
			if err := storeAnswers(c); err != nil {
				return err
			}
			return fmt.Errorf("the training Job %s failed; see kubectl -n %s logs job/%s -c train. Fix it, then ./setup.sh cloud --from first-model",
				job, mlNamespace, job)
		case "":
			return fmt.Errorf("the training Job %s is still running after %s; run ./setup.sh cloud again, setup resumes here", job, trainWaitLimit)
		}
		c.UI.OK("trained and registered: Job " + job)
		if err := waitCronJob(ctx, c, "promote-models"); err != nil {
			return err
		}
		job = promoteJobPrefix + stamp
		if err := c.R.Run(ctx, "kubectl", "-n", mlNamespace, "create", "job", job, "--from=cronjob/promote-models"); err != nil {
			return err
		}
		c.A.Set("FIRST_MODEL_JOB", job)
		if err := storeAnswers(c); err != nil {
			return err
		}
	}
	res, err := waitJob(ctx, c, job, promoteWaitLimit)
	if err != nil {
		return err
	}
	if res == "" {
		return fmt.Errorf("the promotion Job %s is still running after %s; run ./setup.sh cloud again, setup resumes here", job, promoteWaitLimit)
	}
	logs, _ := c.R.Read(ctx, "kubectl", "-n", mlNamespace, "logs", "job/"+job)
	c.A.Set("FIRST_MODEL_JOB", "")
	if err := storeAnswers(c); err != nil {
		return err
	}
	if c.DryRun {
		return nil
	}
	if m := championRE.FindStringSubmatch(logs); m != nil {
		c.UI.OK(fmt.Sprintf("%s v%s is @champion: the scorer ranks PRs with it within a minute", m[1], m[2]))
		return nil
	}
	c.UI.Warn("the promotion did not make a global model @champion, so PRs stay unranked. Its output:")
	for _, l := range strings.Split(logs, "\n") {
		if strings.Contains(l, "setup-g") || strings.HasPrefix(l, "{") {
			c.UI.Info("    " + l)
		}
	}
	c.UI.Info("Training logs: kubectl -n " + mlNamespace + " logs job/" + strings.Replace(job, promoteJobPrefix, trainJobPrefix, 1) + " -c train")
	return nil
}

// waitCronJob waits until Argo CD has created the CronJob (it syncs the pushed manifests in the background).
func waitCronJob(ctx context.Context, c *core.Ctx, name string) error {
	args := []string{"-n", mlNamespace, "get", "cronjob", name, "-o", "name"}
	if c.DryRun {
		c.UI.Command("kubectl " + strings.Join(args, " ") + "   # until Argo CD has created it")
		return nil
	}
	deadline := time.Now().Add(clusterWaitLimit)
	for {
		if _, err := c.R.Read(ctx, "kubectl", args...); err == nil {
			return nil
		}
		if !time.Now().Before(deadline) {
			return fmt.Errorf("the CronJob %s/%s does not exist after %s; check Argo CD, then ./setup.sh cloud --from first-model", mlNamespace, name, clusterWaitLimit)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(firstModelPoll):
		}
	}
}

const jobStateJSONPath = `{.spec.suspend}|{.status.active}|{range .status.conditions[*]}{.type}={.status},{end}`

// jobResult reads the jobStateJSONPath line: "Complete", "Failed", or "" while it runs, and what it is doing.
func jobResult(s string) (result, doing string) {
	f := strings.SplitN(s, "|", 3)
	for len(f) < 3 {
		f = append(f, "")
	}
	for _, cond := range strings.Split(f[2], ",") {
		switch cond {
		case "Complete=True":
			return "Complete", "complete"
		case "Failed=True":
			return "Failed", "failed"
		}
	}
	if f[0] == "true" {
		return "", "waiting for Kueue to admit it"
	}
	if f[1] != "" && f[1] != "0" {
		return "", "running"
	}
	return "", "starting"
}

// waitJob polls a Job until it completes or fails, for at most limit; "" means it is still running.
func waitJob(ctx context.Context, c *core.Ctx, name string, limit time.Duration) (string, error) {
	args := []string{"-n", mlNamespace, "get", "job", name, "-o", "jsonpath=" + jobStateJSONPath}
	if c.DryRun {
		c.UI.Command("kubectl " + strings.Join(args[:5], " ") + "   # until Complete or Failed")
		return "Complete", nil
	}
	deadline, last := time.Now().Add(limit), ""
	for {
		s, err := c.R.Read(ctx, "kubectl", args...)
		if err != nil {
			return "", fmt.Errorf("reading the Job %s: %w", name, err)
		}
		res, doing := jobResult(s)
		if res != "" {
			return res, nil
		}
		if doing != last {
			fmt.Fprintf(c.UI.Log(), "  %s %s: %s\n", time.Now().Format("15:04"), name, doing)
			last = doing
		}
		if !time.Now().Before(deadline) {
			return "", nil
		}
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-time.After(firstModelPoll):
		}
	}
}
