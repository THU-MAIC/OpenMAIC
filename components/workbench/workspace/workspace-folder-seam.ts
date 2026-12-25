import { courseLibrary } from '@/lib/course-library-client';

/**
 * Folder integration for the workspace's server-backed course library (My
 * courses). A refused name throws the library's `FolderNameError`.
 */
export interface WorkspaceFolderAdapter {
  readonly create: (name: string) => Promise<void>;
  readonly rename: (folderId: string, name: string) => Promise<void>;
  readonly removeKeepingCourses: (folderId: string) => Promise<void>;
}

export const workspaceFolderAdapter: WorkspaceFolderAdapter = {
  create: async (name) => {
    await courseLibrary.createFolder(name);
  },
  rename: courseLibrary.renameFolder,
  removeKeepingCourses: courseLibrary.deleteFolder,
};

export const workspaceFoldersAvailable = (): boolean => workspaceFolderAdapter !== null;
