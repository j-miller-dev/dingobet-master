import js from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";

export default tseslint.config(
  { ignores: ["dist/**", "prisma/generated/**", "node_modules/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      // `_job` / `_next` style placeholders are fine; unused caught errors are NOT
      // (log them instead of swallowing them).
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
      // `declare global { namespace Express { ... } }` is the standard way to extend Request.
      "@typescript-eslint/no-namespace": ["error", { allowDeclarations: true }],
    },
  },
  {
    files: ["src/**/*.ts"],
    languageOptions: { globals: globals.node },
  },
);
