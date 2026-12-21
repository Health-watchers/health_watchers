import type { Config } from 'jest';

const sharedTransform: Config['transform'] = {
  '^.+\\.tsx?$': [
    'ts-jest',
    {
      useESM: true,
    },
  ],
};

const sharedModuleNameMapper: Config['moduleNameMapper'] = {
  '^(\\.{1,2}/.*)\\.js$': '$1',
};

const config: Config = {
  projects: [
    {
      displayName: 'unit',
      preset: 'ts-jest/presets/default-esm',
      testEnvironment: 'node',
      extensionsToTreatAsEsm: ['.ts'],
      moduleNameMapper: sharedModuleNameMapper,
      transform: sharedTransform,
      testMatch: ['**/__tests__/**/*.test.ts'],
      testPathIgnorePatterns: ['/node_modules/', '/__tests__/testnet/'],
      testTimeout: 5000,
    },
    {
      displayName: 'testnet',
      preset: 'ts-jest/presets/default-esm',
      testEnvironment: 'node',
      extensionsToTreatAsEsm: ['.ts'],
      moduleNameMapper: sharedModuleNameMapper,
      transform: sharedTransform,
      testMatch: ['**/__tests__/testnet/**/*.testnet.test.ts'],
      testTimeout: 60000,
    },
  ],
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.d.ts',
    '!src/__tests__/**',
    '!src/**/*.test.ts',
    '!src/**/*.spec.ts',
  ],
  coverageReporters: ['text', 'lcov', 'json', 'html'],
  coverageDirectory: 'coverage',
  coverageThreshold: {
    // Global floor: ratchet upward as coverage improves.
    global: {
      branches: 80,
      functions: 80,
      lines: 80,
      statements: 80,
    },
    // Higher floor for critical financial/signing modules.
    // Start at current coverage and ratchet upward toward 90%+ as tests are added.
    './src/cold-wallet.ts': {
      branches: 90,
      functions: 90,
      lines: 90,
      statements: 90,
    },
    './src/payment-state-machine.ts': {
      branches: 90,
      functions: 90,
      lines: 90,
      statements: 90,
    },
    './src/payment-reconciliation.ts': {
      branches: 90,
      functions: 90,
      lines: 90,
      statements: 90,
    },
    './src/mainnet-safety.ts': {
      branches: 90,
      functions: 90,
      lines: 90,
      statements: 90,
    },
  },
};

export default config;
