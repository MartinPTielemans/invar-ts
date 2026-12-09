import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const SRC = path.join(ROOT, "src");

function listTsFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
  }
  return out.sort();
}

function extractImports(source: string): string[] {
  const imports: string[] = [];
  const re = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    imports.push(m[1]);
  }
  const dyn = /import\(\s*["']([^"']+)["']\s*\)/g;
  while ((m = dyn.exec(source)) !== null) {
    imports.push(m[1]);
  }
  return imports;
}

test("import wall: src/ir/ has zero external or cross-layer imports", () => {
  const files = listTsFiles(path.join(SRC, "ir"));
  assert.ok(files.length > 0, "src/ir/ should contain IR files");
  for (const file of files) {
    const imports = extractImports(fs.readFileSync(file, "utf8"));
    for (const spec of imports) {
      assert.ok(
        spec.startsWith("./"),
        `src/ir/ file ${path.relative(ROOT, file)} has forbidden import "${spec}" (only "./*" allowed)`,
      );
    }
  }
});

test("import wall: pure IR layers never import typescript, adapters, or extract", () => {
  const pureDirs = ["analysis", "rules", "prove", "report", "runtime"];
  const forbiddenPackages = new Set([
    "typescript",
    "drizzle-orm",
    "@prisma/client",
    "prisma",
    "convex",
    "kysely",
    "knex",
    "@supabase/supabase-js",
  ]);
  for (const dir of pureDirs) {
    const files = listTsFiles(path.join(SRC, dir));
    for (const file of files) {
      const imports = extractImports(fs.readFileSync(file, "utf8"));
      for (const spec of imports) {
        const pkg = spec.startsWith("@")
          ? spec.split("/").slice(0, 2).join("/")
          : spec.split("/")[0];
        assert.ok(
          !forbiddenPackages.has(pkg),
          `${path.relative(ROOT, file)} must not import "${spec}"`,
        );
        const resolved = spec.startsWith(".")
          ? path.relative(SRC, path.resolve(path.dirname(file), spec))
          : "";
        assert.ok(
          !resolved.startsWith("adapters") && !resolved.startsWith("extract"),
          `${path.relative(ROOT, file)} must not import "${spec}" (resolved: ${resolved})`,
        );
      }
    }
  }
});

test("import wall: src/adapters/ has zero runtime ORM dependencies", () => {
  const files = listTsFiles(path.join(SRC, "adapters"));
  const forbiddenPackages = new Set([
    "drizzle-orm",
    "@prisma/client",
    "prisma",
    "convex",
    "kysely",
    "knex",
    "@supabase/supabase-js",
  ]);
  for (const file of files) {
    const imports = extractImports(fs.readFileSync(file, "utf8"));
    for (const spec of imports) {
      const pkg = spec.startsWith("@")
        ? spec.split("/").slice(0, 2).join("/")
        : spec.split("/")[0];
      assert.ok(
        !forbiddenPackages.has(pkg),
        `adapter ${path.relative(ROOT, file)} must not depend on runtime ORM package "${spec}"`,
      );
    }
  }
});
