import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import flowcms from "./eslint-rules/plugin.mjs";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Plain browser scripts served as-is to customer sites (ES5 on purpose),
    // not app source: the TypeScript rules do not apply to them.
    "public/**",
  ]),
  {
    // Dates follow the workspace time zone (see eslint-rules/no-zoneless-date.mjs).
    files: ["**/*.{ts,tsx}"],
    ignores: ["**/*.test.tsx", "eslint-rules/**"],
    plugins: { flowcms },
    rules: { "flowcms/no-zoneless-date": "error" },
  },
  {
    rules: {
      // eslint-plugin-react-hooks v7 promotes this to "error" in its recommended
      // preset (which eslint-config-next pulls in). Our synchronous setState in an
      // effect is intentional in a few hooks (hydration-safe init, reset-before-
      // fetch), so keep it visible as a warning rather than a hard failure.
      "react-hooks/set-state-in-effect": "warn",
    },
  },
]);

export default eslintConfig;
