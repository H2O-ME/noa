/**
 * `noa send`: the standalone sender's pure helpers and its run with a fake API.
 *
 * The two behaviours worth pinning: voice is refused BEFORE any network call
 * (mp3/wav never upload), and success is the platform-returned message id —
 * printed, never assumed.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  mediaFileType,
  parseSendArgs,
  resolveSendCredentials,
  runSend,
  voiceRejection,
  type SendRequest,
} from '../src/send.js';
import type { Config } from '../src/config.js';

const baseConfig = {
  plugins: {
    entries: [
      { id: '@noa/channel-qq', enabled: true, config: { appId: 'cfg-app', clientSecret: 'cfg-secret' } },
    ],
  },
} as unknown as Config;

describe('parseSendArgs', () => {
  it('parses the text form', () => {
    const out = parseSendArgs(['--type', 'c2c', '--target', 'U1', '--content', '你好']);
    expect('error' in out).toBe(false);
    if (!('error' in out)) {
      expect(out).toMatchObject({ type: 'c2c', target: 'U1', content: '你好', markdown: false });
    }
  });

  it('parses markdown and media', () => {
    const out = parseSendArgs(['--type', 'group', '--target', 'G1', '--format', 'markdown', '--image', 'shot.png']);
    expect('error' in out).toBe(false);
    if (!('error' in out)) {
      expect(out.markdown).toBe(true);
      expect(out.media).toEqual({ path: 'shot.png', kind: 'image' });
    }
  });

  it('rejects missing target and unknown flags', () => {
    expect('error' in parseSendArgs(['--type', 'c2c', '--content', 'x'])).toBe(true);
    expect('error' in parseSendArgs(['--type', 'c2c', '--target', 'U1', '--bogus'])).toBe(true);
  });
});

describe('mediaFileType + voiceRejection', () => {
  it('maps extensions the Hermes way', () => {
    expect(mediaFileType('a.png')).toBe(1);
    expect(mediaFileType('a.mp4')).toBe(2);
    expect(mediaFileType('a.silk')).toBe(3);
    expect(mediaFileType('a.zip')).toBe(4);
    expect(mediaFileType('a.mp3', 'image')).toBe(1);
  });

  it('accepts silk/ogg/opus and refuses mp3/wav honestly', () => {
    expect(voiceRejection('a.silk')).toBeUndefined();
    expect(voiceRejection('a.ogg')).toBeUndefined();
    expect(voiceRejection('a.mp3')).toContain('只接受 silk');
    expect(voiceRejection('a.wav')).toContain('只接受 silk');
  });
});

describe('resolveSendCredentials', () => {
  it('flags win over the config row', () => {
    const req = { appId: 'flag-app', secret: 'flag-secret' } as SendRequest;
    expect(resolveSendCredentials(req, baseConfig)).toEqual({
      appId: 'flag-app',
      clientSecret: 'flag-secret',
    });
  });

  it('reads the config row and names what is missing', () => {
    expect(resolveSendCredentials({} as SendRequest, baseConfig)).toEqual({
      appId: 'cfg-app',
      clientSecret: 'cfg-secret',
    });
    const bare = { plugins: { entries: [] } } as unknown as Config;
    expect('error' in resolveSendCredentials({} as SendRequest, bare)).toBe(true);
  });
});

describe('runSend', () => {
  function fakeApi() {
    const calls: string[] = [];
    return {
      calls,
      sendText: async (_kind: string, _target: string, content: string) => {
        calls.push(`text:${content}`);
        return [{ id: 'MSG-1', seq: 1 }];
      },
      sendMarkdown: async (_kind: string, _target: string, markdown: string) => {
        calls.push(`md:${markdown}`);
        return [{ id: 'MSG-2', seq: 1 }];
      },
      uploadLocal: async () => {
        calls.push('upload');
        return 'FILE_INFO';
      },
      sendMedia: async () => {
        calls.push('media');
        return [{ id: 'MSG-3', seq: 2 }];
      },
    };
  }

  it('sends text and prints the platform id', async () => {
    const api = fakeApi();
    const lines: string[] = [];
    const code = await runSend({
      argv: ['--type', 'c2c', '--target', 'U1', '--content', '你好'],
      config: baseConfig,
      makeApi: () => api as never,
      log: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    expect(lines).toEqual(['sent MSG-1']);
  });

  it('refuses mp3 voice before any network call', async () => {
    const api = fakeApi();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const code = await runSend({
      argv: ['--type', 'c2c', '--target', 'U1', '--voice', 'song.mp3'],
      config: baseConfig,
      makeApi: () => api as never,
    });
    err.mockRestore();
    expect(code).toBe(2);
    expect(api.calls).toEqual([]);
  });

  it('sends caption first, then the media bubble', async () => {
    const api = fakeApi();
    const lines: string[] = [];
    const code = await runSend({
      argv: ['--type', 'c2c', '--target', 'U1', '--content', '看图', '--image', 'shot.png'],
      config: baseConfig,
      makeApi: () => api as never,
      log: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    expect(api.calls).toEqual(['text:看图', 'upload', 'media']);
    expect(lines).toEqual(['sent MSG-1', 'sent MSG-3']);
  });
});
