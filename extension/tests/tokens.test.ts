import { describe, it, expect } from 'vitest';
import {
  M3DarkScheme,
  M3ShapeTokens,
  M3ElevationTokens,
  getContrastingTextColor,
} from '../src/theme/tokens.js';

describe('Graphite Dark Design Tokens', () => {
  it('defines valid surface and tonal container colors', () => {
    expect(M3DarkScheme.surface).toBe('#141415');
    expect(M3DarkScheme.surfaceContainerLowest).toBe('#0f0f10');
    expect(M3DarkScheme.surfaceContainer).toBe('#19191b');
    expect(M3DarkScheme.surfaceContainerHigh).toBe('#232325');
    expect(M3DarkScheme.surfaceContainerHighest).toBe('#2a2a2d');
    expect(M3DarkScheme.onSurface).toBe('#ededed');
    expect(M3DarkScheme.onSurfaceVariant).toBe('#a1a1a6');
    expect(M3DarkScheme.outline).toBe('#85858b');
  });

  it('defines calibrated Signal Sky accent and neutral containers', () => {
    expect(M3DarkScheme.primary).toBe('#38bdf8');
    expect(M3DarkScheme.onPrimary).toBe('#0f0f10');
    expect(M3DarkScheme.secondaryContainer).toBe('#232325');
    expect(M3DarkScheme.tertiary).toBe('#38bdf8');
  });

  it('defines semantic status colors', () => {
    expect(M3DarkScheme.error).toBe('#e5484d');
    expect(M3DarkScheme.success).toBe('#4cc38a');
    expect(M3DarkScheme.warning).toBe('#e5a93c');
  });

  it('defines nested corner radii and shape tokens', () => {
    expect(M3ShapeTokens.xs).toBe('6px');
    expect(M3ShapeTokens.sm).toBe('8px');
    expect(M3ShapeTokens.md).toBe('12px');
    expect(M3ShapeTokens.lg).toBe('16px');
    expect(M3ShapeTokens.xl).toBe('16px');
    expect(M3ShapeTokens.full).toBe('9999px');
  });

  it('defines neutral elevation shadow levels', () => {
    expect(M3ElevationTokens.level0).toBe('none');
    expect(M3ElevationTokens.level1).toContain('rgba(0, 0, 0, 0.35)');
    expect(M3ElevationTokens.level3).toContain('rgba(0, 0, 0, 0.45)');
  });

  describe('getContrastingTextColor', () => {
    it('returns dark graphite text for yellow and bright colors', () => {
      expect(getContrastingTextColor('yellow')).toBe('#141415');
      expect(getContrastingTextColor('#ffff00')).toBe('#141415');
      expect(getContrastingTextColor('#ffd700')).toBe('#141415');
      expect(getContrastingTextColor('white')).toBe('#141415');
      expect(getContrastingTextColor('#ffffff')).toBe('#141415');
      expect(getContrastingTextColor('cyan')).toBe('#141415');
      expect(getContrastingTextColor('#38bdf8')).toBe('#141415');
    });

    it('returns white text for red, blue, magenta, and dark colors', () => {
      expect(getContrastingTextColor('red')).toBe('#ffffff');
      expect(getContrastingTextColor('#ff0000')).toBe('#ffffff');
      expect(getContrastingTextColor('blue')).toBe('#ffffff');
      expect(getContrastingTextColor('#0000ff')).toBe('#ffffff');
      expect(getContrastingTextColor('magenta')).toBe('#ffffff');
      expect(getContrastingTextColor('#ff00ff')).toBe('#ffffff');
      expect(getContrastingTextColor('black')).toBe('#ffffff');
      expect(getContrastingTextColor('#000000')).toBe('#ffffff');
    });
  });
});
