import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { DEFAULT_FOOTER, DEFAULT_PROMISE, escapeHtml, renderOnboardingHtml } from "../skill/agent-readiness/scripts/render-onboarding.ts";
import { EMOJI } from "../skill/agent-readiness/scripts/lib/util.ts";

const SCRIPT = join(import.meta.dirname, "..", "skill/agent-readiness/scripts/render-onboarding.ts");

describe("onboarding HTML renderer (scripts/render-onboarding.ts)", () => {
  test("renders all four states, You/Agent tags, chips, dashed footer, container query, and Cursor CSS tokens", () => {
    const html = renderOnboardingHtml({
      step: 2,
      rootId: "ar-step-2-preview",
      chips: ["acme-mono", "84,200 files", "recommend_scope"],
      stateOverrides: { 1: "done", 2: "now", 3: "skipped", 4: "upcoming" },
      detailOverrides: { 1: "Scoped to apps/web and services/api", 2: "Running clean replay" },
    });

    assert.match(html, /id="ar-step-2-preview"/);
    assert.match(html, /#ar-step-2-preview\s*\{/);
    assert.match(html, /container-type:\s*inline-size/);
    assert.match(html, /@container\s*\(max-width:\s*560px\)/);
    assert.match(html, /var\(--foreground/);
    assert.match(html, /var\(--card/);
    assert.match(html, /var\(--border/);
    assert.match(html, /color-scheme:\s*light dark/);
    assert.ok(html.includes(DEFAULT_PROMISE));
    assert.ok(html.includes(DEFAULT_FOOTER));
    assert.match(html, /Found in this repo:/);
    assert.match(html, />acme-mono</);
    assert.match(html, />You</);
    assert.match(html, />Agent</);
    assert.match(html, /data-state="done"[\s\S]*?>Done</);
    assert.match(html, /data-state="now"[\s\S]*?>Now</);
    assert.match(html, /data-state="skipped"[\s\S]*?>Skipped</);
    assert.match(html, /data-state="upcoming"[\s\S]*?>Upcoming</);
    assert.match(html, /border:\s*1px dashed/);
    assert.doesNotMatch(html, /[—–]|->|→|=>/);
    assert.deepEqual([...html.matchAll(new RegExp(EMOJI.source, "gu"))], []);
  });

  test("generates distinct scoped root IDs per step so multiple cards in chat never collide", () => {
    const step1 = renderOnboardingHtml({ step: 1 });
    const step3 = renderOnboardingHtml({ step: 3 });
    assert.match(step1, /id="ar-onboarding-step-1"/);
    assert.match(step3, /id="ar-onboarding-step-3"/);
    assert.notEqual(step1.match(/id="([^"]+)"/)?.[1], step3.match(/id="([^"]+)"/)?.[1]);
  });

  test("strictly escapes untrusted repo names, chips, titles, and details", () => {
    const payload = `<script>alert("x&'y")</script>`;
    assert.equal(escapeHtml(payload), "&lt;script&gt;alert(&quot;x&amp;&#39;y&quot;)&lt;/script&gt;");
    const html = renderOnboardingHtml({
      title: `Audit ${payload}`,
      chips: [payload],
      detailOverrides: { 1: payload },
    });
    assert.doesNotMatch(html, /<script>/);
    assert.ok(html.includes("&lt;script&gt;alert(&quot;x&amp;&#39;y&quot;)&lt;/script&gt;"));
  });

  test("CLI writes HTML to --out and prints the cursor-content visualization embed tag", () => {
    const dir = mkdtempSync(join(tmpdir(), "onboarding-cli-"));
    try {
      const outFile = join(dir, "visualizations", "readiness-step-1.html");
      const r = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          "--no-warnings",
          SCRIPT,
          "--step",
          "1",
          "--root-id",
          "ar-step-1",
          "--chip",
          "demo-repo",
          "--chip",
          "full_repo",
          "--out",
          outFile,
          "--src",
          "visualizations/readiness-step-1.html",
        ],
        { encoding: "utf8" },
      );
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout.trim(), '<cursor-content kind="visualization" src="visualizations/readiness-step-1.html"></cursor-content>');
      assert.equal(existsSync(outFile), true);
      const written = readFileSync(outFile, "utf8");
      assert.match(written, /id="ar-step-1"/);
      assert.match(written, />demo-repo</);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
