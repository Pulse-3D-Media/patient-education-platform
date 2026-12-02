import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The staff screens' motion never reaches a patient's phone ("Motion" in CLAUDE.md).
 *
 * This follows every import, through any chain, from the patient's pages and the calm error pages,
 * and fails, naming the chain, if one of them reaches components/ui/motion.ts or useModalFocus.ts.
 * Like lib/server-boundary.test.ts it reads the source; the built-file comparison in the pull request is the real proof.
 */

const MOTION = ["components/ui/motion.ts", "components/ui/useModalFocus.ts"];

/** Every .ts and .tsx file under a folder, tests left out. */
function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name).replace(/\\/g, "/");
    if (statSync(path).isDirectory()) found.push(...sourceFiles(path));
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) found.push(path);
  }
  return found;
}

/** What a file imports that carries a value at run time ("import type" lines vanish when built), including import("..."). */
function importsOf(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/^\s*(?:import|export)\s+(?!type\b)[^;]*?from\s+["']([^"']+)["']/gm)) found.push(match[1]);
  for (const match of text.matchAll(/^\s*import\s+["']([^"']+)["']/gm)) found.push(match[1]);
  for (const match of text.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g)) found.push(match[1]);
  return found;
}

/** The repository file an import points at, or null for a package. */
function resolve(from: string, specifier: string): string | null {
  let base: string;
  if (specifier.startsWith("@/")) base = specifier.slice(2);
  else if (specifier.startsWith(".")) base = normalize(join(dirname(from), specifier)).replace(/\\/g, "/");
  else return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** The chain of files from `start` to a motion file, or null when there is none. */
function chainToMotion(start: string): string[] | null {
  const cameFrom = new Map<string, string | null>([[start, null]]);
  const queue = [start];
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (MOTION.includes(file)) {
      const chain = [file];
      for (let step = cameFrom.get(file); step; step = cameFrom.get(step)) chain.unshift(step);
      return chain;
    }
    if (!/\.tsx?$/.test(file)) continue;
    for (const specifier of importsOf(readFileSync(file, "utf8"))) {
      const target = resolve(file, specifier);
      if (target && !cameFrom.has(target)) {
        cameFrom.set(target, file);
        queue.push(target);
      }
    }
  }
  return null;
}

const PATIENT_FILES = [
  ...sourceFiles("app/watch"),
  ...sourceFiles("app/q"),
  "app/layout.tsx",
  "app/error.tsx",
  "app/global-error.tsx",
  "app/not-found.tsx",
  "components/ui/CalmError.tsx",
  "components/ui/CalmFrame.tsx",
];

describe("the patient's pages and the motion code", () => {
  it("the follower does find motion from a staff shell (so a pass below means something)", () => {
    expect(chainToMotion("components/ui/AppShell.tsx")).not.toBeNull();
  });

  it.each(PATIENT_FILES)("%s never reaches motion.ts or useModalFocus.ts", (file) => {
    expect(chainToMotion(file)).toBeNull();
  });
});
