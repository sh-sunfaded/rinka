/**
 * Node test entrypoint for retained extension and documentation checks.
 * Go host and distribution suites run separately in CI.
 */

import "./feature-tests.ts";
import { registerLegacyDocsTests } from "./legacy-docs-tests.ts";
import { registerLegacyExtensionTests } from "./legacy-extension-tests.ts";

registerLegacyDocsTests();
registerLegacyExtensionTests();
