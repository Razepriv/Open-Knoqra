import { describe, expect, it } from 'vitest';
import { cloudOnlyPaths, pathPattern } from './cloud-routes';

describe('pathPattern', () => {
  it('matches the exact path and nothing longer or shorter', () => {
    const pattern = pathPattern('/api/v1/widgets');
    expect(pattern.test('/api/v1/widgets')).toBe(true);
    expect(pattern.test('/api/v1/widgets/x')).toBe(false);
    expect(pattern.test('/api/v1/widget')).toBe(false);
  });

  it('lets a parameter stand for one path segment', () => {
    const pattern = pathPattern('/api/v1/example/{id}/items/{itemId}');
    expect(pattern.test('/api/v1/example/e_1/items/i_2')).toBe(true);
    expect(pattern.test('/api/v1/example/e_1/items/i_2/x')).toBe(false);
    expect(pattern.test('/api/v1/example/e/1/items/i_2')).toBe(false);
  });

  it('treats dots in a template as dots', () => {
    expect(pathPattern('/a.b').test('/a.b')).toBe(true);
    expect(pathPattern('/a.b').test('/axb')).toBe(false);
  });
});

describe('cloudOnlyPaths', () => {
  it('lists only the paths the core document lacks', () => {
    const cloud = { paths: { '/api/v1/me': {}, '/api/v1/extras': {}, '/api/health': {} } };
    const core = { paths: { '/api/v1/me': {}, '/api/health': {} } };
    expect(cloudOnlyPaths(cloud, core)).toEqual(['/api/v1/extras']);
  });
});
