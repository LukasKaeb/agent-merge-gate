import assert from "node:assert/strict";
import { test } from "node:test";

import { globMatch } from "../src/glob.mjs";

test("** matches any depth, also zero segments", () => {
  assert.ok(globMatch("src/a/b/c.ts", "src/**"));
  assert.ok(globMatch("x.test.ts", "**/*.test.*"));
  assert.ok(globMatch("a/b/x.test.ts", "**/*.test.*"));
});

test("* stays inside one segment", () => {
  assert.ok(globMatch("src/session.ts", "src/session*"));
  assert.ok(!globMatch("src/a/session.ts", "src/session*"));
});

test("dot files cannot slip past a glob", () => {
  assert.ok(globMatch("src/auth/.hidden.ts", "src/auth/**"));
  assert.ok(globMatch(".github/workflows/ci.yml", ".github/**"));
});

test("regex characters are literal", () => {
  assert.ok(globMatch("app/(group)/page.tsx", "app/(group)/**"));
  assert.ok(!globMatch("appXgroup/page.tsx", "app.group/**"));
});
