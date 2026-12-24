import { readFileSync } from "node:fs";
import { join } from "node:path";
import { compileFunction, runInNewContext } from "node:vm";

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export const evaluateTestSource = (source: string, context: Record<string, unknown>): void => {
  runInNewContext(source, context); // NOSONAR(S1523): tests intentionally evaluate fixed test-owned extension sources in an isolated context.
};

export const evaluateExtensionFile = (
  root: string,
  name: string,
  context: Record<string, unknown>,
): void => {
  if (!/^[a-z0-9-]+\.js$/.test(name)) throw new Error(`test extension script名が不正です: ${name}`);
  evaluateTestSource(readFileSync(join(root, "extension", name), "utf8"), context);
};

export const loadExtensionGlobal = (
  root: string,
  name: string,
  exportName: string,
  injections: Record<string, unknown> = {},
): unknown => {
  if (!/^[a-z0-9-]+\.js$/.test(name)) throw new Error(`test extension script名が不正です: ${name}`);
  return loadHostGlobal(readFileSync(join(root, "extension", name), "utf8"), exportName, injections);
};

const loadHostValue = (
  source: string,
  exportName: string,
  returnExpression: string,
  injections: Record<string, unknown>,
): unknown => {
  if (!IDENTIFIER.test(exportName)) throw new Error(`test export名が不正です: ${exportName}`);
  const names = Object.keys(injections);
  for (const name of names) {
    if (!IDENTIFIER.test(name)) throw new Error(`test injection名が不正です: ${name}`);
  }
  const values = names.map((name) => injections[name]);
  const load = compileFunction( // NOSONAR(S1523): only fixed test-owned sources and validated identifiers are compiled.
    `${source}\nreturn ${returnExpression};`,
    names,
    { filename: "rinka-test-host-loader.js" },
  );
  return load(...values); // NOSONAR(S1523): only fixed test-owned classic scripts and validated identifiers reach this host-realm loader.
};

export const loadHostGlobal = (
  source: string,
  exportName: string,
  injections: Record<string, unknown> = {},
): unknown => loadHostValue(source, exportName, `globalThis.${exportName}`, injections);

export const loadHostFunction = (
  source: string,
  exportName: string,
  injections: Record<string, unknown> = {},
): unknown => loadHostValue(source, exportName, exportName, injections);
