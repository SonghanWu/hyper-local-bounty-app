/**
 * Click-through tests: the real app on two simulated phones, talking to a real
 * local backend. See flows/README.md. Run with `npm run test:flows`.
 */
const preset = require('jest-expo/jest-preset');
/** FLOW_NET=phone: with the network code that is in the app on a phone, see flows/support/native-network.ts */
const asOnAPhone = process.env.FLOW_NET === 'phone';

module.exports = {
  preset: 'jest-expo',
  testMatch: ['<rootDir>/flows/**/*.flow.ts?(x)'],
  globalSetup: '<rootDir>/flows/support/start-backend.js',
  globalTeardown: '<rootDir>/flows/support/stop-backend.js',
  setupFiles: [
    'react-native-gesture-handler/jestSetup',
    '<rootDir>/flows/support/device.tsx',
  ],
  transform: {
    ...preset.transform,
    // Load imports up front: a phone's modules must all come from its own copy
    '\\.[jt]sx?$': [
      'babel-jest',
      {
        caller: { name: 'metro', bundler: 'metro', platform: 'ios' },
        configFile: false,
        presets: [['babel-preset-expo', { lazyImports: false }]],
        plugins: ['react-native-reanimated/plugin'],
      },
    ],
  },
  // The app's React Native builds of these expect a phone's network stack
  moduleNameMapper: {
    '^axios$':
      asOnAPhone
        ? '<rootDir>/node_modules/axios/dist/browser/axios.cjs'
        : '<rootDir>/node_modules/axios/dist/node/axios.cjs',
    '^socket.io-client$': '<rootDir>/node_modules/socket.io-client/build/cjs/index.js',
    ...(asOnAPhone && { '^(\\./|\\.\\./|\\./transports/)(globals|websocket|polling-xhr)\\.node\\.js$': '<rootDir>/flows/support/engine/$2.js' }),
    '^engine.io-client$': '<rootDir>/node_modules/engine.io-client/build/cjs/index.js',
  },
  testTimeout: 120000,
  // Every simulated phone loads its own copy of the app, and not all of that is
  // freed. A worker that has grown starts afresh: well before 2 GB, which is all
  // that Node allows itself on the CI machines.
  workerIdleMemoryLimit: '1GB',
};
