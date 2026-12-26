import { JobFailure } from '@/lib/server/render-queue/job-errors';

/** Why a file cannot become a course: the `errorCode` of its import. */
export type ImportFailureCode =
  /** Not a readable ZIP archive, or one with entries a course package never has. */
  | 'IMPORT_INVALID_PACKAGE'
  /** The archive holds no course, or a damaged one. */
  | 'IMPORT_INVALID_COURSE'
  /** Written by a newer version, which uses something this one does not know. */
  | 'IMPORT_UNSUPPORTED_VERSION'
  /** One file, or everything together, is larger than an import may be. */
  | 'IMPORT_TOO_LARGE'
  /** Not a PowerPoint file that can be read, or one without slides. */
  | 'IMPORT_INVALID_PPTX'
  /** The PowerPoint file has too many slides, or takes too long or too much memory to read. */
  | 'IMPORT_PPTX_TOO_LARGE'
  | 'ASSET_QUOTA_EXCEEDED';

export class ImportFailure extends JobFailure {
  constructor(code: ImportFailureCode, message: string) {
    super(code, message);
    this.name = 'ImportFailure';
  }
}

/** The stored package could not be read, which says nothing about the package. */
export class PackageUnavailableError extends Error {
  constructor(cause: unknown) {
    super('The stored package could not be read', { cause });
    this.name = 'PackageUnavailableError';
  }
}
