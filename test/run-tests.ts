/**
 * Consolidated Node test entrypoint for extension, documentation, and distribution checks.
 * Go host tests run separately from tools/test.sh.
 */

import { registerLegacyDocsTests } from "./legacy-docs-tests.ts";
import { registerLegacyExtensionTests } from "./legacy-extension-tests.ts";
import "./distribution-tests.ts";

registerLegacyDocsTests();
registerLegacyExtensionTests();
