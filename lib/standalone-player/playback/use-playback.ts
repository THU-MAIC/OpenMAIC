import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import type { ManifestScene } from '@/lib/export/classroom-zip-types';
import { PlaybackController, type PlaybackState } from './controller';
import { createMediaLibrary, firstLinkedImage, type MediaLibrary } from './media-library';
import { NarrationPlayer, VideoRegistry, WidgetChannel } from './media-ports';

export interface Playback {
  state: PlaybackState;
  sceneRef: RefObject<HTMLElement | null>;
  pauseForMedia(): void;
  /** A file shipped next to the page (the ZIP variant) could not be loaded. */
  linkedMediaMissing: boolean;
  media: MediaLibrary;
  videos: VideoRegistry;
  widgets: WidgetChannel;
  /** Play / continue / resume. Must be called from a user gesture (click, key press). */
  play(): void;
  pause(): void;
  toggle(): void;
  dismissDiscussion(): void;
}

/**
 * Binds the playback controller to the player: one controller and one set of
 * media ports per document, reporting the scene index the app shows.
 */
export function usePlayback(
  scenes: readonly ManifestScene[],
  index: number,
  navigate: (index: number) => void,
): Playback {
  const sceneRef = useRef<HTMLElement>(null);
  const navigateRef = useRef(navigate);
  useEffect(() => {
    navigateRef.current = navigate;
  }, [navigate]);

  const pauseSlideAudio = useCallback(() => {
    sceneRef.current?.querySelectorAll('audio').forEach((audio) => {
      if (!audio.paused) audio.pause();
    });
  }, []);

  const { controller, media, narration, videos, widgets, pauseForMedia } = useMemo(() => {
    const media = createMediaLibrary(document, { linkedImage: firstLinkedImage(scenes) });
    const narration = new NarrationPlayer(media);
    const videos = new VideoRegistry();
    const widgets = new WidgetChannel();
    const controller = new PlaybackController({
      scenes,
      navigate: (next) => navigateRef.current(next),
      ports: {
        playAudio: (ref, control, onProgress) => {
          widgets.pauseMedia();
          return narration.play(ref, control, onProgress);
        },
        playVideo: (elementId, control) => videos.play(elementId, control),
        sendWidgetMessage: (type, payload) => widgets.send(type, payload),
      },
    });
    const pauseForMedia = () => controller.pause();
    widgets.onMediaPlay = pauseForMedia;
    return { controller, media, narration, videos, widgets, pauseForMedia };
  }, [scenes]);

  useEffect(() => {
    videos.setUserHooks({
      onUserPause: pauseForMedia,
      onUserPlay: () => {
        pauseSlideAudio();
        controller.play();
      },
    });
    return () => videos.setUserHooks(null);
  }, [controller, pauseForMedia, pauseSlideAudio, videos]);

  useEffect(
    () => () => {
      widgets.attach(null);
      controller.dispose();
      narration.stop();
      media.dispose();
    },
    [controller, media, narration, widgets],
  );

  // Effects run after the commit, so the new scene's video elements and
  // iframe are registered before its actions start.
  useEffect(() => {
    controller.sceneShown(index);
  }, [controller, index]);

  const state = useSyncExternalStore(controller.subscribe, controller.getState);
  const linkedMediaMissing = useSyncExternalStore(media.subscribe, media.linkedMediaMissing);
  useEffect(() => media.probeLinkedMedia(), [media]);

  const pauseManualMedia = useCallback(() => {
    pauseSlideAudio();
    videos.pauseManual();
    widgets.pauseMedia();
  }, [pauseSlideAudio, videos, widgets]);

  const play = useCallback(() => {
    narration.prime();
    pauseManualMedia();
    controller.play();
  }, [controller, narration, pauseManualMedia]);
  const toggle = useCallback(() => {
    narration.prime();
    pauseManualMedia();
    controller.toggle();
  }, [controller, narration, pauseManualMedia]);
  const pause = useCallback(() => {
    pauseManualMedia();
    controller.pause();
  }, [controller, pauseManualMedia]);
  const dismissDiscussion = useCallback(() => controller.dismissDiscussion(), [controller]);

  return {
    state,
    sceneRef,
    pauseForMedia,
    linkedMediaMissing,
    media,
    videos,
    widgets,
    play,
    pause,
    toggle,
    dismissDiscussion,
  };
}
