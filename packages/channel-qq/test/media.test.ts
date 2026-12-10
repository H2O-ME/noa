/**
 * Local media classification: which extensions ride the voice bubble and which
 * ride as a plain file.
 *
 * The distinction is not cosmetic. Fish Audio's default output is ogg (voice),
 * but mp3/wav are audio the voice API refuses — mapping them to file_type 3
 * turned a deliverable file into a failed upload, and the fallback (a text link
 * to a server-local path) is unreadable to the person on the phone.
 */
import { describe, expect, it } from 'vitest';
import { localMediaInText, mediaTypeOf } from '../src/media.js';

describe('mediaTypeOf', () => {
  it('maps images, video, voice containers and audio-as-file', () => {
    expect(mediaTypeOf('/tmp/shot.png')).toBe(1);
    expect(mediaTypeOf('/tmp/clip.MP4')).toBe(2);
    // Voice: silk is the guaranteed container; ogg/opus are accepted in practice
    // (same judgement as `noa send --voice`).
    expect(mediaTypeOf('/tmp/a.silk')).toBe(3);
    expect(mediaTypeOf('/tmp/a.ogg')).toBe(3);
    expect(mediaTypeOf('/tmp/a.opus')).toBe(3);
    // Audio the voice API will not take goes as a file.
    expect(mediaTypeOf('/tmp/a.mp3')).toBe(4);
    expect(mediaTypeOf('/tmp/a.wav')).toBe(4);
    expect(mediaTypeOf('/tmp/a.flac')).toBe(4);
    expect(mediaTypeOf('/tmp/report.pdf')).toBe(4);
  });
});

describe('localMediaInText', () => {
  it('attaches the first EXISTING media path, mp3 included as a file', () => {
    const exists = (candidate: string): boolean => candidate === '/tmp/a.mp3' || candidate === '/tmp/b.png';
    expect(localMediaInText('音频在 /tmp/a.mp3', exists)).toEqual({ fileType: 4, path: '/tmp/a.mp3' });
    expect(localMediaInText('图在 /tmp/b.png', exists)).toEqual({ fileType: 1, path: '/tmp/b.png' });
    // A path that does not exist is not attached; the next match still may be.
    expect(localMediaInText('/tmp/nope.mp3', exists)).toBeUndefined();
    expect(localMediaInText('/tmp/nope.mp3 和 /tmp/b.png', exists)).toEqual({ fileType: 1, path: '/tmp/b.png' });
  });

  it('treats a voice container as voice, not as a generic file', () => {
    const exists = (candidate: string): boolean => candidate === '/tmp/speech.ogg';
    expect(localMediaInText('语音 /tmp/speech.ogg', exists)).toEqual({ fileType: 3, path: '/tmp/speech.ogg' });
  });

  it('ignores paths with extensions that are not media', () => {
    const exists = (): boolean => true;
    expect(localMediaInText('见 /tmp/report.pdf', exists)).toBeUndefined();
  });
});
