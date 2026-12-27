/**
 * rinka test/run-tests.ts: 既存29件(host部分はGoへ移行)の実行entrypoint。
 * 共有contextと登録moduleへ分離し、このファイルから従来どおり全件を実行する。
 * 実行: node --experimental-strip-types --no-warnings test/run-tests.ts
 */

import { registerLegacyMacroTests } from "./legacy-macro-tests.ts";
import { registerLegacyDocsTests } from "./legacy-docs-tests.ts";
import { registerLegacyExtensionTests } from "./legacy-extension-tests.ts";

registerLegacyMacroTests();
registerLegacyDocsTests();
registerLegacyExtensionTests();
