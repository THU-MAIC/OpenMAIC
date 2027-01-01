'use client';

/**
 * What the page shows of the course exports, for every export menu there is:
 * the workspace has one in the split header and another in the full-screen
 * header, and a menu goes away when it closes. Written by
 * `lib/export/export-course.ts`.
 */
import { create } from 'zustand';

import type {
  ExportFormat,
  ExportSnapshot,
  StartExportBody,
} from '@/runtime/contract/generated/sdk';

export type VideoOptions = Required<
  Pick<StartExportBody, 'resolution' | 'fps' | 'quality' | 'burnInSubtitles'>
>;

/** An export of the video dialog, under way. */
export interface VideoInProgress {
  /** Null until the server has it. */
  readonly job: ExportSnapshot | null;
  readonly etaMs: number | null;
}

interface CourseExports {
  /** Whether a file other than a video is being made. */
  busy: boolean;
  /** Includes requests awaiting admission, before a job ID exists. */
  videoByCourse: ReadonlyMap<string, VideoInProgress>;
  /** Whether the server can make videos. */
  videoAvailable: boolean;
  /** The finished videos the server still has, newest first. */
  videos: readonly ExportSnapshot[];
  videoOptions: VideoOptions;
}

export const useCourseExports = create<CourseExports>(() => ({
  busy: false,
  videoByCourse: new Map(),
  videoAvailable: false,
  videos: [],
  videoOptions: { resolution: '1080p', fps: 30, quality: 'standard', burnInSubtitles: false },
}));

/** Whether an export belongs to the video dialog. */
export const isVideoFormat = (format: ExportFormat): boolean =>
  format === 'video' || format === 'video-project';

export const setVideoOptions = (patch: Partial<VideoOptions>): void =>
  useCourseExports.setState(({ videoOptions }) => ({
    videoOptions: { ...videoOptions, ...patch },
  }));
