package steps

import (
	"context"
	"os"
	"path/filepath"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
)

// Platform applies envs/platform (about 25 minutes) and shows the load balancer IP.
func Platform(ctx context.Context, c *core.Ctx) error {
	if err := tfApply(ctx, c, "platform"); err != nil {
		return err
	}
	delete(c.TF, "platform") // outputs changed; read them again
	ip, err := c.TFString(ctx, "platform", "ingress_ip")
	if err != nil {
		return err
	}
	c.UI.OK("load balancer IP " + ip)
	saveOutputs(ctx, c, "platform")
	return nil
}

// saveOutputs keeps `terraform output -json` in .riffle/<root>-outputs.json for `status`. Best effort.
func saveOutputs(ctx context.Context, c *core.Ctx, root string) {
	if c.DryRun {
		return
	}
	s, err := c.R.Read(ctx, "terraform", "-chdir="+tfDir(root), "output", "-json")
	if err != nil {
		c.UI.Warn("could not save terraform outputs for status: " + err.Error())
		return
	}
	_ = os.WriteFile(filepath.Join(c.Dir, root+"-outputs.json"), []byte(s), 0o600)
}
