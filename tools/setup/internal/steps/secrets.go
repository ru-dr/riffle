package steps

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"strings"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
)

// Secrets fills the Secret Manager secrets Terraform lists in secrets_to_fill_by_hand: the App's client
// secret and private key, and the LLM key (or "unused"). Values go through stdin, never a command line.
func Secrets(ctx context.Context, c *core.Ctx) error {
	env := c.A.Get("ENVIRONMENT")
	var ids []string
	if c.DryRun {
		c.UI.Command("terraform -chdir=" + tfDir("platform") + " output -json   # secrets_to_fill_by_hand")
		for _, k := range []string{"github-app-client-secret", "github-app-private-key", "llm-api-key"} {
			ids = append(ids, "riffle-"+env+"-"+k)
		}
	} else {
		out, err := c.TFOutputs(ctx, "platform")
		if err != nil {
			return err
		}
		list, ok := out["secrets_to_fill_by_hand"].([]any)
		if !ok {
			return fmt.Errorf("terraform output secrets_to_fill_by_hand is missing or not a list")
		}
		for _, v := range list {
			s, ok := v.(string)
			if !ok {
				return fmt.Errorf("terraform output secrets_to_fill_by_hand holds a non-string: %v", v)
			}
			ids = append(ids, s)
		}
	}
	for _, id := range ids {
		var value []byte
		switch strings.TrimPrefix(id, "riffle-"+env+"-") {
		case "github-app-private-key":
			if !c.DryRun {
				b, err := os.ReadFile(c.A.Get("GITHUB_APP_PRIVATE_KEY_FILE"))
				if err != nil {
					return fmt.Errorf("reading the App's private key: %w", err)
				}
				value = b
			}
		case "github-app-client-secret":
			value = []byte(c.A.Get("GITHUB_CLIENT_SECRET"))
		case "llm-api-key":
			v := c.A.Get("LLM_API_KEY")
			if v == "" {
				v = "unused"
			}
			value = []byte(v)
		default:
			return fmt.Errorf("Terraform lists a hand-filled secret this setup does not know: %s. Add it with: gcloud secrets versions add %s --data-file=<file>", id, id)
		}
		if err := putSecret(ctx, c, id, value); err != nil {
			return err
		}
	}
	return nil
}

// putSecret adds a version to a secret unless its latest version already holds the value.
func putSecret(ctx context.Context, c *core.Ctx, id string, value []byte) error {
	project := c.A.Get("GCP_PROJECT")
	if !c.DryRun {
		cur, err := c.R.Read(ctx, "gcloud", "secrets", "versions", "access", "latest", "--secret", id, "--project", project)
		if err == nil && cur == strings.TrimSpace(string(value)) {
			c.UI.OK(id + " already holds this value")
			return nil
		}
	}
	if err := c.R.RunStdin(ctx, bytes.NewReader(value), "gcloud", "secrets", "versions", "add", id, "--project", project, "--data-file=-"); err != nil {
		return fmt.Errorf("adding a version to %s: %w", id, err)
	}
	return nil
}
