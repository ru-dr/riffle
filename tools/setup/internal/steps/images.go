package steps

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
)

var imageTagRE = regexp.MustCompile(`^sha-[0-9a-f]{12}$`)

// imagesPoll is how long Images waits between looks for the new run (a variable so tests can shorten it).
var imagesPoll = 3 * time.Second

// Images runs the images workflow on the fork's ARGO_REVISION, waits for it and records IMAGE_TAG.
// An IMAGE_TAG already in the answers (with no run in flight) means the images are built: nothing to do.
func Images(ctx context.Context, c *core.Ctx) error {
	repo, rev := c.A.Get("GITHUB_REPO"), c.A.Get("ARGO_REVISION")
	if imageTagRE.MatchString(c.A.Get("IMAGE_TAG")) && c.A.Get("IMAGES_RUN_ID") == "" {
		c.UI.OK("using IMAGE_TAG=" + c.A.Get("IMAGE_TAG") + " from the answers; no build")
		return nil
	}
	if !c.DryRun && !ghReady(ctx, c) {
		c.UI.Info("Run the images workflow: https://github.com/" + repo + "/actions/workflows/images.yml (Run workflow, branch " + rev + ").")
		c.UI.Info("Its summary gives the tag, sha-<12 characters>.")
		c.A.Set("IMAGE_TAG", "")
		err := c.UI.Ask("Service images", []core.Field{{
			Key: "IMAGE_TAG", Title: "Image tag", Kind: core.Text,
			Validate: func(v string) error {
				if !imageTagRE.MatchString(v) {
					return errors.New("an image tag: sha-<12 hex characters>")
				}
				return nil
			},
		}})
		if err != nil {
			return err
		}
		return storeAnswers(c)
	}
	list := []string{"run", "list", "--repo", repo, "--workflow", "images.yml", "--event", "workflow_dispatch", "--branch", rev, "--limit", "1"}
	if c.A.Get("IMAGES_RUN_ID") == "" {
		ok, err := c.UI.Confirm(fmt.Sprintf("Run the images workflow on %s (%s)? It builds and pushes 10 images.", repo, rev))
		if err != nil {
			return err
		}
		if !ok {
			return errors.New("stopped; run ./setup.sh cloud again when ready")
		}
		before := "0"
		if !c.DryRun {
			if s, err := c.R.Read(ctx, "gh", append(list, "--json", "databaseId", "--jq", ".[0].databaseId // 0")...); err == nil && s != "" {
				before = s
			}
		}
		if err := c.R.Run(ctx, "gh", "workflow", "run", "images.yml", "--repo", repo, "--ref", rev); err != nil {
			return err
		}
		if c.DryRun {
			c.UI.Command("gh " + strings.Join(list, " ") + " --json databaseId,headSha")
			c.A.Set("IMAGE_TAG", "sha-<12 characters of "+rev+">")
		} else {
			run := ""
			for i := 0; i < 10; i++ {
				s, err := c.R.Read(ctx, "gh", append(list, "--json", "databaseId,headSha", "--jq", `.[0] | "\(.databaseId) \(.headSha)"`)...)
				if id, _, _ := strings.Cut(s, " "); err == nil && s != "" && id != before {
					run = s
					break
				}
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-time.After(imagesPoll):
				}
			}
			if run == "" {
				return errors.New("finding the images workflow run")
			}
			id, sha, _ := strings.Cut(run, " ")
			if len(sha) < 12 {
				return fmt.Errorf("images run %s: unexpected head SHA %q", id, sha)
			}
			c.A.Set("IMAGES_RUN_ID", id)
			c.A.Set("IMAGE_TAG", "sha-"+sha[:12])
			if err := storeAnswers(c); err != nil {
				return err
			}
			c.UI.OK(fmt.Sprintf("run %s builds tag %s: https://github.com/%s/actions/runs/%s", id, c.A.Get("IMAGE_TAG"), repo, id))
		}
	}
	runID := c.A.Get("IMAGES_RUN_ID")
	if runID == "" {
		runID = "<run id>"
	}
	status := "in_progress"
	if c.DryRun {
		c.UI.Command("gh run view " + runID + " --repo " + repo + " --json status,conclusion")
	} else {
		s, err := c.R.Read(ctx, "gh", "run", "view", runID, "--repo", repo, "--json", "status,conclusion", "--jq", `.status + " " + (.conclusion // "")`)
		if err != nil {
			return fmt.Errorf("reading the images run: %w", err)
		}
		status = s
	}
	switch {
	case status == "completed success":
	case strings.HasPrefix(status, "completed"):
		c.A.Set("IMAGES_RUN_ID", "")
		c.A.Set("IMAGE_TAG", "")
		if err := storeAnswers(c); err != nil {
			return err
		}
		return fmt.Errorf("the images workflow failed (https://github.com/%s/actions/runs/%s); fix it, then run ./setup.sh cloud to start a new build", repo, runID)
	default:
		if !c.DryRun && !c.Yes {
			wait, err := c.UI.Confirm("Wait here for the build (about 20 minutes)?")
			if err != nil {
				return err
			}
			if !wait {
				return errors.New("not waiting; run ./setup.sh cloud again once the build finishes, setup resumes here")
			}
		}
		if err := c.R.Run(ctx, "gh", "run", "watch", runID, "--repo", repo, "--exit-status", "--interval", "30"); err != nil {
			return err
		}
	}
	c.A.Set("IMAGES_RUN_ID", "")
	if err := storeAnswers(c); err != nil {
		return err
	}
	c.UI.OK("images pushed with tag " + c.A.Get("IMAGE_TAG"))
	return nil
}
