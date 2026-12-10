/**
 * Assembly-level check: the ported plugin registers exactly the four tools it
 * declares, with the permission split the port reasons about (the two billed
 * POST tools under `execute`, the free library `network` reads auto-allowed,
 * one offline `read` helper).
 */
import { describe, expect, it } from 'vitest';
import { tools as toolsKey, type PluginEntryOptions } from '@noa/core';
import { PluginHost } from '@noa/plugins';
import plugin from '../src/index.js';

describe('fish-audio plugin assembly', () => {
  it('registers four tools with the intended permission split', async () => {
    const host = new PluginHost('.');
    const row: PluginEntryOptions = {
      id: plugin.name,
      plugin,
      config: { apiKey: 'unused-in-registration' },
    };
    await host.sync([row]);

    const names = host.tools.map((t) => t.name).sort();
    expect(names).toEqual(['fish_account', 'fish_speak', 'fish_transcribe', 'fish_voices']);
    expect(await host.permissionFor('fish_speak')).toBe('execute');
    expect(await host.permissionFor('fish_transcribe')).toBe('execute');
    expect(await host.permissionFor('fish_voices')).toBe('network');
    expect(await host.permissionFor('fish_account')).toBe('read');
  });

  it('is advanced tier (off by default) and declares the tools service', () => {
    expect(plugin.manifest?.tier).toBe('advanced');
    expect(plugin.inject).toContain(toolsKey);
  });
});
