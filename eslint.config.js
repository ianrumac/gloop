import parser from "@typescript-eslint/parser";

export default [
  {
    files: ["{bin,components,src}/**/*.{ts,tsx}", "packages/*/{src,test}/**/*.ts"],
    languageOptions: { parser },
    rules: {
      "no-async-promise-executor": "error",
      "no-constant-binary-expression": "error",
      "no-dupe-else-if": "error",
      "no-duplicate-case": "error",
      "no-fallthrough": "error",
      "no-unreachable": "error",
      "no-unsafe-finally": "error",
      "use-isnan": "error",
      "valid-typeof": "error",
    },
  },
];
