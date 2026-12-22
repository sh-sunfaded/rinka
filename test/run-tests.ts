/**
 * rinka test/run-tests.ts: 既存110件の実行entrypoint。
 * 共有contextと登録moduleへ分離し、このファイルから従来どおり全件を実行する。
 * 実行: node --experimental-strip-types --no-warnings test/run-tests.ts
 */

import { registerLegacyCoreTests } from "./legacy-core-tests.ts";
import { registerLegacyProtocolTests } from "./legacy-protocol-tests.ts";
import { registerLegacyMacroTests } from "./legacy-macro-tests.ts";
import { registerLegacyDocsTests } from "./legacy-docs-tests.ts";
import { registerLegacyExtensionTests } from "./legacy-extension-tests.ts";

registerLegacyCoreTests();
registerLegacyProtocolTests();
registerLegacyMacroTests();
registerLegacyDocsTests();
registerLegacyExtensionTests();
