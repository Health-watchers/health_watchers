describe('webConfig API URL single source of truth (#1807)', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.resetModules();
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('throws a clear error in production when NEXT_PUBLIC_API_URL is missing', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.NEXT_PUBLIC_API_URL;

    expect(() => {
      jest.isolateModules(() => {
        require('../config');
      });
    }).toThrow(/NEXT_PUBLIC_API_URL is required in production builds/);
  });

  it('normalizes trailing slashes and exposes v1 and v2 base URLs', () => {
    process.env.NODE_ENV = 'production';
    process.env.NEXT_PUBLIC_API_URL = 'https://api.healthwatchers.com/';

    let webConfig: typeof import('../config').webConfig | undefined;
    jest.isolateModules(() => {
      ({ webConfig } = require('../config') as typeof import('../config'));
    });

    expect(webConfig?.api.url).toBe('https://api.healthwatchers.com');
    expect(webConfig?.api.v1BaseUrl).toBe('https://api.healthwatchers.com/api/v1');
    expect(webConfig?.api.v2BaseUrl).toBe('https://api.healthwatchers.com/api/v2');
  });

  it('handles an already-versioned NEXT_PUBLIC_API_URL without duplicating /api/v1', () => {
    process.env.NODE_ENV = 'production';
    process.env.NEXT_PUBLIC_API_URL = 'https://api.healthwatchers.com/api/v1/';

    let webConfig: typeof import('../config').webConfig | undefined;
    jest.isolateModules(() => {
      ({ webConfig } = require('../config') as typeof import('../config'));
    });

    expect(webConfig?.api.v1BaseUrl).toBe('https://api.healthwatchers.com/api/v1');
    expect(webConfig?.api.v2BaseUrl).toBe('https://api.healthwatchers.com/api/v2');
  });
});
