module.exports = {
  preset: "ts-jest",
  testEnvironment: "node",
  setupFiles:["<rootDir>/test/isolated-billing.cjs"],
  rootDir: ".",
  testMatch: ["<rootDir>/test/**/*.spec.ts"],
  moduleFileExtensions: ["ts", "js", "json"],
  testTimeout: 20000,
};
