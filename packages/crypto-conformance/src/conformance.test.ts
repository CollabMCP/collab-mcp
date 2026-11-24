// Runs the shared suite (suite.ts) against the package (@collab-mcp/crypto,
// Rust compiled to WebAssembly) and against the TypeScript reference
// implementation kept in ./reference.

import { rust, typescript } from "./api.ts";
import { defineConformanceSuite } from "./suite.ts";

defineConformanceSuite(typescript);
defineConformanceSuite(rust);
