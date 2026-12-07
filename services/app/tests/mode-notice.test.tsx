// The queue's and PR page's notice of the account's mode: nothing when active, a clear line in shadow and off.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MODE_NOTICE, ModeNotice, ModeTag } from "../components/ui";
import { UNRANKED_LABEL } from "../lib/ranking";

describe("the mode notice", () => {
  test("active shows nothing", () => {
    expect(renderToStaticMarkup(<ModeNotice mode="active" settingsHref="/app/i/1/settings" />)).toBe("");
    expect(renderToStaticMarkup(<ModeTag mode="active" />)).toBe("");
  });

  test("shadow says nothing is posted to GitHub, and links to Settings", () => {
    const html = renderToStaticMarkup(<ModeNotice mode="shadow" settingsHref="/app/i/1/settings#general" />);
    expect(html).toContain("Shadow mode: nothing is posted to GitHub");
    expect(html).toContain('href="/app/i/1/settings#general"');
    expect(renderToStaticMarkup(<ModeTag mode="shadow" />)).toContain(MODE_NOTICE.shadow.tag);
  });

  test("off says Riffle is off for this account", () => {
    expect(renderToStaticMarkup(<ModeNotice mode="off" />)).toContain("Riffle is off for this account");
    expect(renderToStaticMarkup(<ModeTag mode="off" />)).toContain("Riffle is off");
    expect(UNRANKED_LABEL.mode_off).toBe("Riffle is off for this account");
  });
});
