package steps

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
)

var imageTagRE = regexp.MustCompile(`^sha-[0-9a-f]{12}$`)

// runLineRE is one `gh run list` line: the run id and the 40-character head SHA.
var runLineRE = regexp.MustCompile(`^([0-9]+) ([0-9a-f]{40})$`)

// imagesPoll is how long Images waits between looks for the new run (a variable so tests can shorten it);
// imagesPolls is how many looks: GitHub can take a minute or more to list a dispatched run.
var (
	imagesPoll  = 3 * time.Second
	imagesPolls = 40
)

// imageEntryRE is one matrix entry of the images workflow, `- image: <name>`.
var imageEntryRE = regexp.MustCompile(`(?m)^\s*-\s*image:\s*([A-Za-z0-9._-]+)\s*$`)

// imageNames lists the images the images workflow builds, from its matrix.
func imageNames(root string) ([]string, error) {
	b, err := os.ReadFile(filepath.Join(root, ".github", "workflows", "images.yml"))
	if err != nil {
		return nil, err
	}
	var names []string
	for _, m := range imageEntryRE.FindAllStringSubmatch(string(b), -1) {
		names = append(names, m[1])
	}
	if len(names) == 0 {
		return nil, errors.New("no `- image:` entries in .github/workflows/images.yml")
	}
	return names, nil
}

// imagesInRegistry reports whether every image the workflow builds is in Artifact Registry with this tag.
// It is false in dry run and whenever a lookup fails, so the caller builds or reports the failure as before.
func imagesInRegistry(ctx context.Context, c *core.Ctx, tag string) bool {
	if c.DryRun || !imageTagRE.MatchString(tag) {
		return false
	}
	reg, err := c.TFString(ctx, "platform", "image_registry")
	if err != nil {
		return false
	}
	names, err := imageNames(c.Root)
	if err != nil {
		return false
	}
	for _, n := range names {
		if _, err := c.R.Read(ctx, "gcloud", "artifacts", "docker", "images", "describe", reg+"/"+n+":"+tag, "--format=value(image_summary.digest)"); err != nil {
			return false
		}
	}
	return true
}

// firstN is s cut to at most n bytes.
func firstN(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}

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
		// Tags are immutable in Artifact Registry, so a second build of the same commit cannot push: use what is there.
		if !c.DryRun {
			sha, err := c.R.Read(ctx, "gh", "api", "repos/"+repo+"/commits/"+url.PathEscape(rev), "--jq", ".sha")
			if tag := "sha-" + firstN(sha, 12); err == nil && imageTagRE.MatchString(tag) && imagesInRegistry(ctx, c, tag) {
				c.A.Set("IMAGE_TAG", tag)
				if err := storeAnswers(c); err != nil {
					return err
				}
				c.UI.OK("the images of " + rev + " are already in Artifact Registry with tag " + tag + "; no build")
				return nil
			}
		}
		if err := ensureActions(ctx, c); err != nil {
			return err
		}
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
			id, sha := "", ""
			for i := 0; i < imagesPolls && id == ""; i++ {
				// Right after the dispatch the list can still be empty; `// empty` keeps that from reading as a run.
				s, err := c.R.Read(ctx, "gh", append(list, "--json", "databaseId,headSha", "--jq", `.[0] // empty | "\(.databaseId) \(.headSha)"`)...)
				if m := runLineRE.FindStringSubmatch(s); err == nil && m != nil && m[1] != before {
					id, sha = m[1], m[2]
					break
				}
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-time.After(imagesPoll):
				}
			}
			if id == "" {
				return fmt.Errorf("the images workflow run did not show up in %s; see https://github.com/%s/actions/workflows/images.yml", time.Duration(imagesPolls)*imagesPoll, repo)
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
	case strings.HasPrefix(status, "completed") && imagesInRegistry(ctx, c, c.A.Get("IMAGE_TAG")):
		c.UI.Warn(fmt.Sprintf("images run %s ended %q, but every image with tag %s is in Artifact Registry; using them", runID, status, c.A.Get("IMAGE_TAG")))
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
			if !imagesInRegistry(ctx, c, c.A.Get("IMAGE_TAG")) {
				return err
			}
			c.UI.Warn(fmt.Sprintf("images run %s did not succeed, but every image with tag %s is in Artifact Registry; using them", runID, c.A.Get("IMAGE_TAG")))
		}
	}
	c.A.Set("IMAGES_RUN_ID", "")
	if err := storeAnswers(c); err != nil {
		return err
	}
	c.UI.OK("images pushed with tag " + c.A.Get("IMAGE_TAG"))
	return nil
}
