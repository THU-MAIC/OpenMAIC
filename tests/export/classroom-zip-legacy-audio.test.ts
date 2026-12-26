import { afterEach, describe, expect, it, vi } from 'vitest';

// Drives the legacy-URL export path end to end through the real helpers:
// URL collection, proxy fetching, zip-path assignment, and the manifest
// mapping -- everything except the hook plumbing and the final zip write.
const fetchMediaUrlMock = vi.fn();

import { actionsToManifest } from '@openmaic/exporter/zip';
import {
  collectLegacyAudioForExport as collectLegacyAudio,
  legacyAudioMediaIndexEntry,
} from '@/lib/export/archive-media-files';
import type { Scene } from '@/lib/types/stage';

const collectLegacyAudioForExport = (scenes: Scene[], audioIdToPath: Map<string, string>) =>
  collectLegacyAudio(scenes, audioIdToPath, async (url) => {
    const response: Response = await fetchMediaUrlMock(url, 15_000);
    if (!response.ok) return null;
    const blob = await response.blob();
    return {
      bytes: blob.size,
      mime: blob.type,
      read: async () => new Uint8Array(await blob.arrayBuffer()),
    };
  });

function sceneWithSpeech(actions: unknown[]): Scene {
  return {
    id: 'scene-1',
    stageId: 'stage-1',
    title: 'Scene',
    order: 0,
    type: 'slide',
    content: { type: 'slide', canvas: { elements: [] } },
    actions,
  } as unknown as Scene;
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('legacy audio URL export', () => {
  it('fetches dangling narration through the proxy helper and maps it into the manifest', async () => {
    const url = 'https://server.example.com/audio/narration.mp3';
    fetchMediaUrlMock.mockResolvedValue(
      new Response(new Blob(['narration-bytes'], { type: 'audio/mpeg' }), { status: 200 }),
    );
    const action = { id: 'a1', type: 'speech', text: 'Hi', audioId: 'tts_dangling', audioUrl: url };
    const scenes = [sceneWithSpeech([action])];

    const { audioUrlToPath, files, fullyRescuedAudioIds } = await collectLegacyAudioForExport(
      scenes,
      new Map(),
    );

    expect(fetchMediaUrlMock).toHaveBeenCalledWith(url, 15_000);
    expect(files).toHaveLength(1);
    expect(files[0]?.zipPath).toBe('audio/legacy-1.mpeg');
    expect(new TextDecoder().decode(await files[0]?.file.read())).toBe('narration-bytes');
    // The legacy URL itself is the natural source ref and travels with the
    // fetched asset into the serialized media index.
    expect(files[0]?.sourceRef).toBe(url);
    expect(fullyRescuedAudioIds).toEqual(new Set(['tts_dangling']));
    expect(legacyAudioMediaIndexEntry(files[0]!)).toMatchObject({
      type: 'audio',
      sourceRef: url,
      format: 'mpeg',
      mimeType: 'audio/mpeg',
    });

    const manifest = actionsToManifest(
      scenes[0].actions as never,
      new Map(),
      new Map(),
      audioUrlToPath,
    );
    expect(manifest[0]).toMatchObject({ audioRef: 'audio/legacy-1.mpeg' });
    expect(manifest[0]).not.toHaveProperty('audioUrl');
    expect(manifest[0]).not.toHaveProperty('audioId');
  });

  it('skips the fetch when the stamped id already has bytes in the archive', async () => {
    const url = 'https://server.example.com/audio/covered.mp3';
    const action = { id: 'a1', type: 'speech', text: 'Hi', audioId: 'ast_have', audioUrl: url };
    const scenes = [sceneWithSpeech([action])];

    const { files, fullyRescuedAudioIds } = await collectLegacyAudioForExport(
      scenes,
      new Map([['ast_have', 'audio/ast_have.mp3']]),
    );

    expect(fetchMediaUrlMock).not.toHaveBeenCalled();
    expect(files).toHaveLength(0);
    expect(fullyRescuedAudioIds).toEqual(new Set());
  });

  it('exports no audio entry for a URL that will not fetch, without leaking the field', async () => {
    const url = 'https://server.example.com/audio/gone.mp3';
    fetchMediaUrlMock.mockResolvedValue(new Response(null, { status: 404 }));
    const action = { id: 'a1', type: 'speech', text: 'Hi', audioUrl: url };
    const scenes = [sceneWithSpeech([action])];

    const { audioUrlToPath, files, fullyRescuedAudioIds } = await collectLegacyAudioForExport(
      scenes,
      new Map(),
    );
    const manifest = actionsToManifest(
      scenes[0].actions as never,
      new Map(),
      new Map(),
      audioUrlToPath,
    );

    expect(files).toHaveLength(0);
    expect(fullyRescuedAudioIds).toEqual(new Set());
    expect(manifest[0]).not.toHaveProperty('audioRef');
    expect(manifest[0]).not.toHaveProperty('audioUrl');
  });

  it('does not mark a shared id fully rescued when another owner has no usable URL', async () => {
    const url = 'https://server.example.com/audio/partial.mp3';
    const audioId = 'ast_shared';
    fetchMediaUrlMock.mockResolvedValue(
      new Response(new Blob(['partial-bytes'], { type: 'audio/mpeg' }), { status: 200 }),
    );
    const scenes = [
      sceneWithSpeech([
        { id: 'a1', type: 'speech', text: 'First', audioId, audioUrl: url },
        { id: 'a2', type: 'speech', text: 'Second', audioId },
      ]),
    ];

    const { files, fullyRescuedAudioIds } = await collectLegacyAudioForExport(scenes, new Map());

    expect(files).toHaveLength(1);
    expect(fullyRescuedAudioIds).toEqual(new Set());
  });

  it('does not mark narration fully rescued when a slide-audio element shares its id', async () => {
    const url = 'https://server.example.com/audio/shared-with-element.mp3';
    const audioId = 'ast_shared_with_element';
    fetchMediaUrlMock.mockResolvedValue(
      new Response(new Blob(['speech-bytes'], { type: 'audio/mpeg' }), { status: 200 }),
    );
    const scene = sceneWithSpeech([
      { id: 'a1', type: 'speech', text: 'First', audioId, audioUrl: url },
    ]);
    (scene.content as { canvas: { elements: unknown[] } }).canvas.elements.push({
      id: 'audio-element',
      type: 'audio',
      src: audioId,
    });

    const { files, fullyRescuedAudioIds } = await collectLegacyAudioForExport([scene], new Map());

    expect(files).toHaveLength(1);
    expect(fullyRescuedAudioIds).toEqual(new Set());
  });

  it.each(['audio//../../evil', 'audio/png/../x', ''])(
    'uses the canonical fallback for malformed legacy narration MIME %s',
    async (mimeType) => {
      const url = 'https://server.example.com/audio/imported';
      fetchMediaUrlMock.mockResolvedValue(
        new Response(new Blob(['narration-bytes'], { type: mimeType }), { status: 200 }),
      );

      const { files } = await collectLegacyAudioForExport(
        [sceneWithSpeech([{ id: 'a1', type: 'speech', text: 'Hi', audioUrl: url }])],
        new Map(),
      );

      expect(files[0]?.zipPath).toBe('audio/legacy-1.mp3');
      expect(files[0]?.format).toBe('mp3');
    },
  );
});
