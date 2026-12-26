/** Why a package cannot become a course: the `errorCode` of its import. */
export type ImportFailureCode =
  /** Not a readable ZIP archive, or one with entries a course package never has. */
  | 'IMPORT_INVALID_PACKAGE'
  /** The archive holds no course, or a damaged one. */
  | 'IMPORT_INVALID_COURSE'
  /** Written by a newer version, which uses something this one does not know. */
  | 'IMPORT_UNSUPPORTED_VERSION'
  /** One file, or everything together, is larger than an import may be. */
  | 'IMPORT_TOO_LARGE'
  | 'ASSET_QUOTA_EXCEEDED';

/** The same package would fail the same way again, so it is not tried again. */
export class ImportFailure extends Error {
  constructor(
    readonly code: ImportFailureCode,
    message: string,
  ) {
    super(message);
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
